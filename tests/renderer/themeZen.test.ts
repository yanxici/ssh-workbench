import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ACTIVE_COLOR_THEMES, normalizeColorTheme } from '@shared/themeCompat'
import { COLOR_THEMES, getColorTheme, getThemeVariant } from '@/theme/colorThemes'
import { enterZen, exitZen } from '@/lib/zenState'
import { useLayoutStore } from '@/stores/layoutStore'

/*
 * 迁移自 scripts/verify-p2-theme-zen.cjs：
 *   1. 主题兼容层 normalizeColorTheme；
 *   2. 设置迁移（临时 userData 真读一次 settings.json，断言迁移后的对象）；
 *   3. 4 套配色的可辨性与 WCAG 4.5:1；
 *   4. Zen 专注模式纯状态机 + 真 layoutStore 联动。
 */

const env = vi.hoisted(() => ({ userData: '' }))

// app.getPath 读可变引用：每个迁移场景一份 settings.json，路径必须在 import 那一刻才确定
vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData,
    getVersion: () => '0.0.0-test',
    getName: () => 'ssh-workbench-test',
    isPackaged: false
  }
}))

const THEME_ORDER = ['vscode', 'mono', 'solarized', 'dracula']
const MODES = ['dark', 'light'] as const

/** 相对亮度（WCAG 2.1 定义） */
function luminance(rgb: string): number {
  const ch = rgb
    .trim()
    .split(/\s+/)
    .map((v) => Number(v) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)))
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]
}

/** 对比度，保留两位小数（与旧脚本判据一致） */
function contrast(a: string, b: string): number {
  const la = luminance(a)
  const lb = luminance(b)
  const hi = Math.max(la, lb)
  const lo = Math.min(la, lb)
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100
}

describe('1. compat: normalizeColorTheme 是老 ID 的唯一出口', () => {
  test('ACTIVE_COLOR_THEMES 恰好是 4 套且顺序稳定', () => {
    expect([...ACTIVE_COLOR_THEMES]).toEqual(THEME_ORDER)
  })

  test.each(THEME_ORDER)('合法 ID 原样保留：%s', (id) => {
    expect(normalizeColorTheme(id)).toBe(id)
  })

  test.each(['nord', 'workbench', 'onedark', 'gruvbox', 'no-such-theme', '', undefined, null])(
    '退役/未知 ID 回落 vscode：%s',
    (id) => {
      expect(normalizeColorTheme(id)).toBe('vscode')
    }
  )
})

describe('2. migration: v3 只迁配色，不动用户的 dark/light 与自定义值', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'p2-settings-'))
    mkdirSync(join(dir, 'data'), { recursive: true })
    env.userData = dir
  })

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
    dir = ''
    env.userData = ''
  })

  /** 丢掉模块缓存重新加载：每个场景都要一份干净的 JsonStore 内存缓存 */
  async function settingsAfter(stored: Record<string, unknown> | null) {
    if (stored !== null) {
      writeFileSync(join(dir, 'data', 'settings.json'), JSON.stringify(stored, null, 2), 'utf8')
    }
    vi.resetModules()
    const mod = await import('../../src/main/store/repo/settings')
    const value = await mod.getSettings()
    return { value, mod }
  }

  test('v2 -> v3：nord 迁到 vscode，dark 偏好与自定义字号保留', async () => {
    const { value } = await settingsAfter({
      uiShellVersion: 2,
      theme: 'dark',
      colorTheme: 'nord',
      terminal: { fontSize: 15 }
    })
    expect(value.uiShellVersion).toBe(3)
    expect(value.colorTheme).toBe('vscode')
    expect(value.theme).toBe('dark')
    expect(value.terminal.fontSize).toBe(15)
  })

  test('仍在的配色 mono 不改写，跟随系统的 theme 保留', async () => {
    const { value } = await settingsAfter({ uiShellVersion: 2, theme: 'system', colorTheme: 'mono' })
    expect(value.colorTheme).toBe('mono')
    expect(value.theme).toBe('system')
  })

  test('已是 v3 时配色、字号/行高、侧栏宽度都不被动', async () => {
    const { value } = await settingsAfter({
      uiShellVersion: 3,
      theme: 'dark',
      colorTheme: 'dracula',
      terminal: { fontSize: 11, lineHeight: 1.5 },
      layout: { sidebar: 333 }
    })
    expect(value.colorTheme).toBe('dracula')
    expect(value.terminal.fontSize).toBe(11)
    expect(value.terminal.lineHeight).toBe(1.5)
    expect(value.layout?.sidebar).toBe(333)
  })

  test('手改配置文件写回来的退役 ID 也兜底成 vscode', async () => {
    const { value } = await settingsAfter({ uiShellVersion: 3, theme: 'light', colorTheme: 'onedark' })
    expect(value.colorTheme).toBe('vscode')
  })

  test('首装默认配色是 vscode，默认设置对象本身也是 vscode', async () => {
    const { value, mod } = await settingsAfter(null)
    expect(value.colorTheme).toBe('vscode')
    expect(mod.DEFAULT_SETTINGS.colorTheme).toBe('vscode')
  })
})

describe('3. palette: 4 套主题彼此可辨，8 组变体全部满足 WCAG 4.5:1', () => {
  test('COLOR_THEMES 恰好 4 套，ID 顺序稳定且与共享层一致', () => {
    expect(COLOR_THEMES.map((t) => t.id)).toEqual(THEME_ORDER)
  })

  test('每套都有英文风格标签 tagline（不新增中文硬编码）', () => {
    for (const t of COLOR_THEMES) {
      expect(typeof t.tagline).toBe('string')
      expect(t.tagline.length).toBeGreaterThan(0)
      expect(t.tagline).not.toMatch(/\p{Script=Han}/u)
    }
  })

  test('每套 swatch 为 3 个十六进制色', () => {
    for (const t of COLOR_THEMES) {
      expect(t.swatch).toHaveLength(3)
      for (const c of t.swatch) expect(c).toMatch(/^#[0-9a-fA-F]{6}$/)
    }
  })

  test('4 套暗色 brand 互不相同，且已移除旧硬编码亮绿 39 201 63', () => {
    const darkBrands = COLOR_THEMES.map((t) => t.dark.vars.brand)
    expect(new Set(darkBrands).size).toBe(4)
    expect(darkBrands).not.toContain('39 201 63')
  })

  test('各主题暗色画布与终端底色互不相同', () => {
    expect(new Set(COLOR_THEMES.map((t) => t.dark.vars.app)).size).toBe(4)
    expect(new Set(COLOR_THEMES.map((t) => t.dark.terminal.background)).size).toBe(4)
  })

  for (const t of COLOR_THEMES) {
    for (const mode of MODES) {
      test(`${t.id}/${mode}: chrome 存在，ink / on-brand / on-accent 对比度 >= 4.5:1`, () => {
        const v = t[mode].vars
        expect(typeof v.chrome).toBe('string')
        expect(v.chrome.trim().length).toBeGreaterThan(0)
        expect(contrast(v.ink, v.app), 'ink/app').toBeGreaterThanOrEqual(4.5)
        expect(contrast(v.ink, v.panel), 'ink/panel').toBeGreaterThanOrEqual(4.5)
        expect(contrast(v['on-brand'], v.brand), 'on-brand/brand').toBeGreaterThanOrEqual(4.5)
        expect(contrast(v['on-accent'], v.accent), 'on-accent/accent').toBeGreaterThanOrEqual(4.5)
      })
    }

    test(`${t.id}: 亮色外框与画布有层次差异`, () => {
      const v = t.light.vars
      expect(v.chrome).not.toBe(v.app)
      expect(v.raised !== v.app || v.edge !== v.app).toBe(true)
    })
  }

  test('退役 ID 在取色时回落 vscode', () => {
    for (const id of ['nord', 'onedark', 'workbench', 'nope']) {
      expect(getColorTheme(id).id).toBe('vscode')
    }
  })

  test('getThemeVariant 未知 ID 取默认画布', () => {
    expect(getThemeVariant('nope', true).vars.app).toBe(COLOR_THEMES[0].dark.vars.app)
  })
})

describe('4. zen: 纯状态机', () => {
  test('enterZen 收起双栏、置 zenMode 并快照开启前状态；exitZen 精准恢复并清快照', () => {
    const on = enterZen({ sidebarVisible: true, commandRailVisible: true })
    expect(on.sidebarVisible).toBe(false)
    expect(on.commandRailVisible).toBe(false)
    expect(on.zenMode).toBe(true)
    expect(on.zenSnapshot).toEqual({ sidebarVisible: true, commandRailVisible: true })

    const off = exitZen(on.zenSnapshot)
    expect(off).toEqual({
      sidebarVisible: true,
      commandRailVisible: true,
      zenMode: false,
      zenSnapshot: null
    })
  })

  test('原本命令栏收起时，退出 Zen 不擅自展开它', () => {
    const off = exitZen(enterZen({ sidebarVisible: true, commandRailVisible: false }).zenSnapshot)
    expect(off.sidebarVisible).toBe(true)
    expect(off.commandRailVisible).toBe(false)
  })
})

/*
 * 走 layoutStore 的真实 action，而不是只测纯函数：
 * 「写了 reconcile 却忘了在 store 里调用」这张假绿跑不掉。
 */
describe('4. zen: 真 layoutStore 联动', () => {
  const state = () => useLayoutStore.getState()

  beforeEach(() => {
    useLayoutStore.setState({
      activityView: 'connections',
      sidebarVisible: true,
      commandRailVisible: true,
      zenMode: false,
      zenSnapshot: null
    })
  })

  test('toggleZenMode 开启后双栏收起', () => {
    state().toggleZenMode()
    expect(state().zenMode).toBe(true)
    expect(state().sidebarVisible).toBe(false)
    expect(state().commandRailVisible).toBe(false)
  })

  test('Zen 中手动展开侧栏 → 自动退出并清快照', () => {
    state().toggleZenMode()
    state().setSidebarVisible(true)
    expect(state().zenMode).toBe(false)
    expect(state().zenSnapshot).toBeNull()
    expect(state().sidebarVisible).toBe(true)
  })

  test('Zen 中手动展开命令栏 → 自动退出并清快照', () => {
    state().toggleZenMode()
    state().setCommandRailVisible(true)
    expect(state().zenMode).toBe(false)
    expect(state().zenSnapshot).toBeNull()
    expect(state().commandRailVisible).toBe(true)
  })

  test('Zen 中经由活动栏（同一条目）展开侧栏 → 自动退出并清快照', () => {
    state().toggleZenMode()
    state().toggleActivityView('connections')
    expect(state().zenMode).toBe(false)
    expect(state().zenSnapshot).toBeNull()
    expect(state().sidebarVisible).toBe(true)
  })

  test('Zen 中经由活动栏（切到别的条目）展开侧栏 → 自动退出并清快照', () => {
    state().toggleZenMode()
    state().toggleActivityView('files')
    expect(state().zenMode).toBe(false)
    expect(state().zenSnapshot).toBeNull()
    expect(state().sidebarVisible).toBe(true)
    expect(state().activityView).toBe('files')
  })

  test('Zen 中 setActivityView 展开侧栏 → 自动退出并清快照', () => {
    state().toggleZenMode()
    state().setActivityView('history')
    expect(state().zenMode).toBe(false)
    expect(state().zenSnapshot).toBeNull()
    expect(state().sidebarVisible).toBe(true)
  })

  test('再按一次 toggle 退出并还原双栏', () => {
    state().toggleZenMode()
    state().toggleZenMode()
    expect(state().zenMode).toBe(false)
    expect(state().sidebarVisible).toBe(true)
    expect(state().commandRailVisible).toBe(true)
  })

  test('原本命令栏收起时退出 Zen 仍是收起', () => {
    useLayoutStore.setState({ commandRailVisible: false })
    state().toggleZenMode()
    state().toggleZenMode()
    expect(state().sidebarVisible).toBe(true)
    expect(state().commandRailVisible).toBe(false)
  })
})
