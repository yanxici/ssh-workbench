import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import { describe, expect, test } from 'vitest'
import { COLOR_THEMES, getColorTheme, getThemeVariant, getXtermTheme } from '@/theme/colorThemes'

/*
 * 迁移自 scripts/verify-theme.cjs：colorThemes.ts 的完整性与合法性，
 * 以及设置面板 / store / 终端 / 数据模型 / CSS 变量表的接线护栏。
 */

const ROOT = resolve(__dirname, '..', '..')
const SRC_EXTS = new Set(['.ts', '.tsx'])

function walk(dir: string, out: Map<string, string>): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walk(full, out)
    else if (entry.isFile() && SRC_EXTS.has(extname(entry.name))) out.set(full.toLowerCase(), full)
  }
}

/**
 * 与 scripts/lib/read-module.cjs 同语义：types.ts / TerminalView.tsx 都已拆出同名子目录，
 * 只读壳文件会让源码护栏假红。
 */
function readModuleSource(rel: string): string {
  const files = new Map<string, string>()
  const primary = join(ROOT, rel)
  if (existsSync(primary) && statSync(primary).isFile()) files.set(primary.toLowerCase(), primary)
  const base = basename(rel, extname(rel))
  const names = new Set([base, base[0].toLowerCase() + base.slice(1)])
  if (base.endsWith('Store') && base.length > 5) {
    const stripped = base.slice(0, -5)
    names.add(stripped[0].toLowerCase() + stripped.slice(1))
  }
  for (const name of names) walk(join(ROOT, dirname(rel), name), files)
  if (files.size === 0) throw new Error(`readModuleSource: missing module ${rel}`)
  return [...files.values()]
    .map((abs) => relative(ROOT, abs).replace(/\\/g, '/'))
    .sort()
    .map((r) => readFileSync(join(ROOT, r), 'utf8'))
    .join('\n')
}

// 与 styles/index.css 的 :root / .light 及 colorThemes.ts ThemeVars 一一对应，缺一不可
const REQUIRED_VARS = [
  'chrome',
  'app',
  'panel',
  'raised',
  'hover',
  'edge',
  'edge-soft',
  'ink',
  'ink-2',
  'ink-3',
  'brand',
  'on-brand',
  'select',
  'accent',
  'on-accent',
  'success',
  'warning',
  'danger',
  'glass',
  'glass-2',
  'glass-edge',
  'glass-hi'
] as const

const TERMINAL_KEYS = [
  'background',
  'foreground',
  'cursor',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white'
] as const

const MODES = ['dark', 'light'] as const

function luma601(rgb: string): number {
  const [r, g, b] = rgb.split(' ').map(Number)
  return 0.299 * r + 0.587 * g + 0.114 * b
}

function relLuma(v: string): number {
  const [r, g, b] = v.split(' ').map((n) => {
    const c = Number(n) / 255
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrast(a: string, b: string): number {
  const l1 = relLuma(a)
  const l2 = relLuma(b)
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1]
  return (hi + 0.05) / (lo + 0.05)
}

function blendRgb(fg: string, bg: string, alpha: number): string {
  const f = fg.split(' ').map(Number)
  const b = bg.split(' ').map(Number)
  return f.map((v, i) => Math.round(v * alpha + b[i] * (1 - alpha))).join(' ')
}

function hexToRgbStr(hex: string): string {
  const n = parseInt(hex.replace('#', ''), 16)
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`
}

const ids = COLOR_THEMES.map((t) => t.id)

describe('1. 主题清单', () => {
  test('主题数量为 4', () => {
    expect(COLOR_THEMES).toHaveLength(4)
  })

  test('主题 id 无重复', () => {
    expect(new Set(ids).size).toBe(ids.length)
  })

  test('包含 vscode 默认主题', () => {
    expect(ids).toContain('vscode')
  })
})

describe('2. 结构完整性', () => {
  for (const t of COLOR_THEMES) {
    test(`${t.id}: 有名称、swatch 为 3 色`, () => {
      expect(typeof t.name).toBe('string')
      expect(t.name.length).toBeGreaterThan(0)
      expect(Array.isArray(t.swatch)).toBe(true)
      expect(t.swatch).toHaveLength(3)
    })

    for (const mode of MODES) {
      test(`${t.id}.${mode}: 变量齐全、R G B 三通道且在 0-255、无多余变量`, () => {
        const v = t[mode]
        expect(v).toBeTruthy()
        for (const key of REQUIRED_VARS) {
          const val = v.vars[key]
          expect(typeof val, `${key} 存在`).toBe('string')
          expect(val.length, `${key} 非空`).toBeGreaterThan(0)
          expect(val, `${key} 为 R G B 三通道`).toMatch(/^\d{1,3} \d{1,3} \d{1,3}$/)
          for (const ch of val.split(' ').map(Number)) {
            expect(ch, `${key} 通道下限`).toBeGreaterThanOrEqual(0)
            expect(ch, `${key} 通道上限`).toBeLessThanOrEqual(255)
          }
        }
        expect(Object.keys(v.vars)).toHaveLength(REQUIRED_VARS.length)
      })

      test(`${t.id}.${mode}: 终端色齐全且背景与前景不同`, () => {
        const term = t[mode].terminal
        for (const key of TERMINAL_KEYS) {
          expect(typeof term[key], `终端色 ${key} 存在`).toBe('string')
        }
        expect(term.background).not.toBe(term.foreground)
      })
    }
  }
})

describe('3. 暗色主题之间必须真正有差异', () => {
  test('各主题暗色背景互不相同', () => {
    expect(new Set(COLOR_THEMES.map((t) => t.dark.vars.app)).size).toBe(COLOR_THEMES.length)
  })

  test('各主题暗色强调色互不相同', () => {
    expect(new Set(COLOR_THEMES.map((t) => t.dark.vars.accent)).size).toBe(COLOR_THEMES.length)
  })

  test('各主题终端背景互不相同', () => {
    expect(new Set(COLOR_THEMES.map((t) => t.dark.terminal.background)).size).toBe(COLOR_THEMES.length)
  })
})

describe('4. 回退行为', () => {
  test.each(['not-a-theme', undefined, '', 'workbench', 'nord', 'gruvbox'])(
    '未知/退役 id %s 回落到 vscode',
    (id) => {
      expect(getColorTheme(id).id).toBe('vscode')
    }
  )

  test('已知 id 正常返回', () => {
    expect(getColorTheme('dracula').id).toBe('dracula')
  })

  test('getThemeVariant 命中明暗变体', () => {
    expect(getThemeVariant('solarized', true).vars.app).toBe('0 43 54')
    expect(getThemeVariant('solarized', false).vars.app).toBe('253 246 227')
  })

  test('未知 id 的 variant 也回落', () => {
    expect(getThemeVariant('zzz', true).vars.app).toBe(COLOR_THEMES[0].dark.vars.app)
  })

  test('getXtermTheme 返回终端调色板', () => {
    expect(getXtermTheme('mono', true).background).toBe('#050505')
    expect(getXtermTheme('mono', false).background).toBe('#FFFFFF')
  })
})

describe('5-6. 明暗两套必须不同且亮度正确', () => {
  for (const t of COLOR_THEMES) {
    test(`${t.id}: 液态玻璃三档底色上正文对比度均 >= 4.5:1`, () => {
      for (const mode of MODES) {
        const v = t[mode].vars
        for (const [key, wash] of [
          ['glass', 0.55],
          ['glass', 0.72],
          ['glass-2', 0.72],
          ['glass', 0.88]
        ] as const) {
          const surface = blendRgb(v[key], v.app, wash)
          expect(contrast(v.ink, surface), `${t.id}.${mode} ink on ${key}/${wash}`).toBeGreaterThanOrEqual(4.5)
          expect(contrast(v['ink-2'], surface), `${t.id}.${mode} ink-2 on ${key}/${wash}`).toBeGreaterThanOrEqual(4.5)
        }
      }
    })

    test(`${t.id}: 明暗背景 / 前景 / 终端背景不同`, () => {
      expect(t.dark.vars.app).not.toBe(t.light.vars.app)
      expect(t.dark.vars.ink).not.toBe(t.light.vars.ink)
      expect(t.dark.terminal.background).not.toBe(t.light.terminal.background)
    })

    test(`${t.id}: 亮色背景亮度 > 128，暗色背景亮度 < 128`, () => {
      expect(luma601(t.light.vars.app)).toBeGreaterThan(128)
      expect(luma601(t.dark.vars.app)).toBeLessThan(128)
    })
  }
})

describe('7-8. 对比度', () => {
  for (const t of COLOR_THEMES) {
    for (const mode of MODES) {
      test(`${t.id}.${mode}: 正文 >= 7、次要文字 >= 3.5、终端前景 >= 7`, () => {
        const v = t[mode]
        expect(contrast(v.vars.ink, v.vars.panel), 'ink/panel').toBeGreaterThanOrEqual(7)
        expect(contrast(v.vars['ink-2'], v.vars.panel), 'ink-2/panel').toBeGreaterThanOrEqual(3.5)
        expect(contrast(v.vars.ink, v.vars.app), 'ink/app').toBeGreaterThanOrEqual(7)
        const fg = String(v.terminal.foreground)
        const bg = String(v.terminal.background)
        expect(contrast(hexToRgbStr(fg), hexToRgbStr(bg)), `${fg} on ${bg}`).toBeGreaterThanOrEqual(7)
      })
    }
  }
})

describe('9. 随机压测', () => {
  test('随机 2000 次查询无异常/无缺变量', () => {
    const pool: Array<string | undefined | null> = [
      ...ids,
      'not-a-theme',
      '',
      undefined,
      null,
      'DRACULA',
      '  ',
      '0'
    ]
    let rndFail = 0
    for (let i = 0; i < 2000; i++) {
      // 运行时真的要传 null（老配置脏值），只在类型层收窄，不能用 ?? 把它洗掉
      const id = pool[Math.floor(Math.random() * pool.length)] as string | undefined
      const dark = Math.random() < 0.5
      try {
        const v = getThemeVariant(id, dark)
        if (Object.keys(v.vars).length !== REQUIRED_VARS.length) rndFail++
        if (!v.terminal.background) rndFail++
        if (!getXtermTheme(id, dark).foreground) rndFail++
      } catch {
        rndFail++
      }
    }
    expect(rndFail).toBe(0)
  })
})

describe('10. 源码接线：设置面板与终端确实用了新主题', () => {
  test('外观设置渲染 ColorThemeGallery 并提交 colorTheme', () => {
    const src = readModuleSource('src/renderer/src/components/settings/AppearanceSection.tsx')
    expect(src).toContain('<ColorThemeGallery')
    expect(src).toContain('update({ colorTheme: v })')
  })

  test('settingsStore 写入 CSS 变量并在 load / update 时应用主题', () => {
    const src = readModuleSource('src/renderer/src/stores/settingsStore.ts')
    expect(src).toContain('setProperty(`--c-${key}`')
    expect(src).toContain('applyTheme(settings.theme, settings.colorTheme)')
    expect(src).toContain('applyTheme(next.theme, next.colorTheme)')
  })

  test('TerminalView 用 getXtermTheme 并订阅 colorTheme，不再引用已删除模块', () => {
    const src = readModuleSource('src/renderer/src/components/terminal/TerminalView.tsx')
    expect(src).toContain('getXtermTheme(settings.colorTheme')
    expect(src).toContain('settings.colorTheme)')
    expect(src).not.toContain('terminalThemes')
  })

  test('旧的 terminalThemes.ts 已删除', () => {
    expect(existsSync(join(ROOT, 'src/renderer/src/theme/terminalThemes.ts'))).toBe(false)
  })
})

describe('11. 数据模型', () => {
  test('types 定义 ColorThemeId 且 AppSettings 含 colorTheme', () => {
    const src = readModuleSource('src/shared/types.ts')
    expect(src).toContain('export type ColorThemeId')
    expect(src).toContain('colorTheme?: ColorThemeId')
  })

  test('主进程 DEFAULT_SETTINGS 含 colorTheme', () => {
    expect(readModuleSource('src/main/store/repo/settings.ts')).toContain("colorTheme: 'vscode'")
  })
})

describe('12. CSS 变量表与主题定义对得上', () => {
  const stylesDir = join(ROOT, 'src/renderer/src/styles')
  const entry = readFileSync(join(stylesDir, 'index.css'), 'utf8')
  const cssSrc = [
    entry,
    ...[...entry.matchAll(/@import\s+['"](\.\/[^'"]+\.css)['"]/g)]
      .map((m) => join(stylesDir, m[1]))
      .filter((p) => existsSync(p))
      .map((p) => readFileSync(p, 'utf8'))
  ].join('\n')
  test.each(REQUIRED_VARS.map((k) => [k]))('styles 模块声明了 --c-%s', (key) => {
    expect(cssSrc).toContain(`--c-${key}:`)
  })
})
