import { create } from 'zustand'
import type { AppSettings, ThemeMode } from '@shared/types'
import { call } from '@/lib/ipc'
import { getThemeVariant, type ThemeVars } from '@/theme/colorThemes'
import { applyHighlightPrefs, repaintViewport } from '@/lib/highlightRuntime'
import { ensureLangLoaded, isLangLoaded, setActiveLang } from '@/i18n/core'
/** 只取注册表，不取 hook：这里不在 React 渲染里，不能用 store hook */
import { terminalRegistry } from './sessionStore'

/** 与主进程 DEFAULT_SETTINGS 对齐的兜底值（加载完成前使用） */
const FALLBACK: AppSettings = {
  theme: 'light',
  colorTheme: 'vscode',
  terminal: {
    fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
    fontSize: 13.5,
    lineHeight: 1.35,
    cursorStyle: 'block',
    cursorBlink: true,
    scrollback: 3000
  },
  commandPanelPosition: 'right',
  uiDensity: 'compact',
  latencyProbe: true,
  /* 空串 = 用系统「下载」文件夹（主进程 SFTP_DOWNLOADS_DIR 负责回退） */
  downloadDir: '',
  autoLog: true,
  logPlainText: true,
  logTimestamp: true,
  dangerPatterns: ['rm -rf', 'mkfs', 'dd if=', 'shutdown', 'reboot', 'poweroff'],
  strictHostKey: true,
  /* 与主进程 DEFAULT_SETTINGS 对齐：缺省全部关闭（旧视觉），终端用 DOM 渲染器 */
  experimental: { tokens: {}, terminalRenderer: 'dom', motion: true },
  connectionGroupCollapsed: {}
}

/*
 * 改完高亮规则后把已存在的终端重染一遍。
 *
 * 只重编译规则的话，新输出会用新规则，但屏幕上已经滚出来的内容要等下一次
 * 刷新才变色 —— 用户改完设置回头看终端「一点反应都没有」，以为没生效。
 * repaintViewport 只处理可视屏（最多几百行），终端数量级本来就是个位数。
 *
 * 注意：这里只读 terminalRegistry，不订阅 store，所以在 store 的 load/update
 * 里直接调用不会形成渲染环。隐藏标签的 term 尺寸是旧的，重染位置按 marker
 * 锚定，切回来仍然正确。
 */
function repaintAllTerminals(): void {
  for (const [sessionId, entry] of terminalRegistry) repaintViewport(sessionId, entry.term)
}

/** 按主题模式解析当前是否为暗色 */
export function resolveDark(mode: ThemeMode): boolean {
  if (mode === 'system') {
    return window.matchMedia('(prefers-color-scheme: dark)').matches
  }
  return mode === 'dark'
}

/**
 * 把配色主题写进 CSS 变量。
 * 直接覆盖 html 上的内联变量，优先级高于 index.css 里的 :root / .light 兜底值，
 * 这样切换主题无需重新加载样式表，也不会闪烁。
 */
function applyThemeVars(vars: ThemeVars): void {
  const root = document.documentElement
  // Object.entries 的 value 是 any（ThemeVars 的值类型较宽），显式标注成 string
  for (const [key, value] of Object.entries(vars) as Array<[string, string]>) {
    root.style.setProperty(`--c-${key}`, value)
  }
}

function applyTheme(mode: ThemeMode, colorTheme: string | undefined): void {
  const dark = resolveDark(mode)
  /*
   * 两个类都要切：颜色本身由内联变量覆盖，但 `--shadow-pop` 这类「非颜色主题项」
   * 只在 index.css 的 .light / .dark 分支里，不挂 .dark 就会在暗色下拿到浅色投影
   * （结果是黑底上的浮层几乎没有边界）。classList.toggle 的第二个参数是 force，
   * 两个都写才不会出现「既没有 .light 也没有 .dark」的空档。
   */
  document.documentElement.classList.toggle('light', !dark)
  document.documentElement.classList.toggle('dark', dark)
  applyThemeVars(getThemeVariant(colorTheme, dark).vars)
}

/**
 * 动效总开关 → html 上的 .motion-off。
 *
 * 系统级 prefers-reduced-motion 也在这里折算，而不是另写一段 CSS 媒体查询：
 * 关闭规则只有 index.css 里那一份 .motion-off 块，不会出现
 * 「CSS 按系统偏好关了、JS 还在补帧」的两套规则漂移。
 *
 * 缺省视为开：只有明确关闭（设置里关，或系统要求减少动态效果）才挂类。
 */
function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

function applyMotion(enabled: boolean | undefined): void {
  const off = enabled === false || prefersReducedMotion()
  document.documentElement.classList.toggle('motion-off', off)
}

/**
 * 液态玻璃总开关 → html 上的 .glass-on，终端浮框开关 → .glass-term-frame，
 * 软件渲染模式（无 GPU）→ .glass-no-blur 自动停用 CPU 高斯模糊避免卡顿。
 * 玻璃是高风险视觉改动，必须能一键回到旧观感；关掉即撤掉类退回实色外壳。
 */
function applyGlass(
  enabled: boolean | undefined,
  terminalFrame: boolean | undefined,
  softwareRender: boolean | undefined
): void {
  const on = enabled === true
  document.documentElement.classList.toggle('glass-on', on)
  document.documentElement.classList.toggle('glass-term-frame', on && terminalFrame !== false)
  document.documentElement.classList.toggle('glass-no-blur', on && softwareRender === true)
}

let mediaBound = false
let langSwitchSeq = 0

async function commitLanguage(lang: AppSettings['language'], seq: number): Promise<boolean> {
  const target = lang ?? 'zh-CN'
  if (!isLangLoaded(target)) {
    try {
      await ensureLangLoaded(target)
    } catch (err) {
      console.warn('[i18n] load locale bundle failed, falling back to zh-CN:', err)
      if (seq !== langSwitchSeq) return false
      setActiveLang('zh-CN')
      return true
    }
  }
  if (seq !== langSwitchSeq) return false
  setActiveLang(target)
  return true
}

interface SettingsState {
  loaded: boolean
  settings: AppSettings
  load: () => Promise<void>
  update: (patch: Partial<AppSettings>) => Promise<void>
}

export const useSettingsStore = create<SettingsState>()((set) => ({
  loaded: false,
  settings: FALLBACK,

  load: async () => {
    const seq = ++langSwitchSeq
    const s = await call(window.api.settings.get(), { silent: true })
    const settings = s ?? FALLBACK
    const fresh = await commitLanguage(settings.language, seq)
    if (!fresh) return
    set({ settings, loaded: true })
    applyTheme(settings.theme, settings.colorTheme)
    applyMotion(settings.experimental?.motion)
    applyGlass(
      settings.experimental?.glass,
      settings.experimental?.glassTerminalFrame,
      settings.experimental?.softwareRender
    )
    /*
     * 高亮规则在这里落地，而不是等到终端创建时再读：
     * 设置是全局的，规则变化必须对**已存在的**终端也立刻生效 ——
     * 把规则挂在 store 的加载/更新两处，是唯一能覆盖「先开终端、后改规则」的顺序。
     */
    applyHighlightPrefs(settings.outputHighlight)
    repaintAllTerminals()

    // 「跟随系统」时响应系统主题变化（只绑定一次）
    if (!mediaBound) {
      mediaBound = true
      window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
        const current = useSettingsStore.getState().settings
        if (current.theme === 'system') applyTheme('system', current.colorTheme)
      })
      /*
       * 系统「减少动态效果」在运行中被切换时，也必须立刻跟上：
       * 只在 load 时读一次的话，用户改完系统设置得重启应用才生效。
       */
      window.matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => {
        applyMotion(useSettingsStore.getState().settings.experimental?.motion)
      })
    }
  },

  update: async (patch) => {
    const seq = patch.language !== undefined ? ++langSwitchSeq : langSwitchSeq
    const next = await call(window.api.settings.set(patch))
    if (!next) return
    const langChanged = patch.language !== undefined
    if (langChanged || !isLangLoaded(next.language ?? 'zh-CN')) {
      const fresh = await commitLanguage(next.language, seq)
      if (!fresh) return
    } else if (seq === langSwitchSeq) {
      setActiveLang(next.language ?? 'zh-CN')
    }
    set({ settings: next })
    applyTheme(next.theme, next.colorTheme)
    applyMotion(next.experimental?.motion)
    applyGlass(
      next.experimental?.glass,
      next.experimental?.glassTerminalFrame,
      next.experimental?.softwareRender
    )
    const needsRepaint =
      patch.outputHighlight !== undefined ||
      patch.theme !== undefined ||
      patch.colorTheme !== undefined
    if (needsRepaint) {
      applyHighlightPrefs(next.outputHighlight)
      repaintAllTerminals()
    }
  }
}))

/** 派生：当前是否暗色（组件内使用） */
export function useIsDark(): boolean {
  return useSettingsStore((s) => resolveDark(s.settings.theme))
}
