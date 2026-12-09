import { useEffect, useRef } from 'react'
import type { Terminal } from '@xterm/xterm'
import type { SessionUi } from '@/stores/sessionStore'
import { terminalRegistry } from '@/stores/sessionStore'
import { resolveDark, useSettingsStore } from '@/stores/settingsStore'
import { useSplitStore } from '@/stores/splitStore'
import { getXtermTheme } from '@/theme/colorThemes'
import { isCanvasFontApplied } from '@/lib/canvasFont'
import { hasOpenOverlay } from '@/lib/overlayKeys'
import { fitAndSyncSize } from './fitSync'
import type { MutableRef } from './types'

interface TerminalSettingsOptions {
  sessionId: string
  active: boolean
  sessionStatus: SessionUi['status']
  termRef: MutableRef<Terminal | null>
  webglRef: MutableRef<{ dispose(): void } | null>
  tempFontSizeRef: MutableRef<number | null>
}

/**
 * 设置与布局联动：WebGL 按需加载/释放、字体主题实时生效、
 * 分隔条松手 / 连接就绪 / 标签切换后的补 fit。必须在 useTerminalInstance 之后调用，
 * 这样同一轮提交里 effect 执行时 xterm 已经建好并注册。
 */
export function useTerminalSettings({
  sessionId,
  active,
  sessionStatus,
  termRef,
  webglRef,
  tempFontSizeRef
}: TerminalSettingsOptions): void {
  const lastGlobalFontSizeRef = useRef<number>(
    useSettingsStore.getState().settings.terminal.fontSize
  )

  /* ---------- 设置变化：字体 / 主题实时生效 ---------- */
  const terminalPrefs = useSettingsStore((s) => s.settings.terminal)
  const terminalRenderer = useSettingsStore(
    (s) => s.settings.experimental?.terminalRenderer ?? 'dom'
  )
  const themeMode = useSettingsStore((s) => s.settings.theme)
  const colorTheme = useSettingsStore((s) => s.settings.colorTheme)

  /* ---------- WebGL 按需动态加载 + 后台标签上下文释放 ---------- */
  useEffect(() => {
    const term = termRef.current
    if (!term) return
    if (!active || terminalRenderer === 'dom') {
      if (webglRef.current) {
        try {
          webglRef.current.dispose()
        } catch {
          /* 已释放 */
        }
        webglRef.current = null
      }
      return
    }
    if (webglRef.current) return
    if (!isCanvasFontApplied(terminalPrefs.fontFamily, terminalPrefs.fontSize)) {
      console.info('[terminal] canvas font not applied, falling back to DOM renderer')
      return
    }
    let cancelled = false
    void import('@xterm/addon-webgl')
      .then(({ WebglAddon }) => {
        if (cancelled || termRef.current !== term) return
        try {
          const webgl = new WebglAddon()
          webgl.onContextLoss(() => {
            try {
              webgl.dispose()
            } catch {
              /* 已释放 */
            }
            if (webglRef.current === webgl) webglRef.current = null
          })
          term.loadAddon(webgl)
          webglRef.current = webgl
          requestAnimationFrame(() => {
            if (!cancelled && termRef.current === term) fitAndSyncSize(sessionId)
          })
        } catch {
          /* 无 WebGL2 / 驱动限制：静默回落 DOM */
        }
      })
      .catch(() => {
        /* ignore */
      })
    return () => {
      cancelled = true
    }
  }, [
    active,
    sessionId,
    terminalRenderer,
    terminalPrefs.fontFamily,
    terminalPrefs.fontSize,
    termRef,
    webglRef
  ])
  useEffect(() => {
    const entry = terminalRegistry.get(sessionId)
    if (!entry) return
    if (terminalPrefs.fontSize !== lastGlobalFontSizeRef.current) {
      lastGlobalFontSizeRef.current = terminalPrefs.fontSize
      tempFontSizeRef.current = null
    }
    entry.term.options.fontFamily = terminalPrefs.fontFamily
    entry.term.options.fontSize = tempFontSizeRef.current ?? terminalPrefs.fontSize
    entry.term.options.lineHeight = terminalPrefs.lineHeight
    entry.term.options.cursorStyle = terminalPrefs.cursorStyle
    entry.term.options.cursorBlink = terminalPrefs.cursorBlink
    entry.term.options.scrollback = terminalPrefs.scrollback
    entry.term.options.theme = getXtermTheme(colorTheme, resolveDark(themeMode))
    // 不带 cancel 的 rAF 在设置连续变更（拖字号滑块）时会积压一堆待执行回调
    const raf = requestAnimationFrame(() => fitAndSyncSize(sessionId))
    return () => cancelAnimationFrame(raf)
  }, [sessionId, terminalPrefs, themeMode, colorTheme, tempFontSizeRef])

  /* ---------- 分隔条松手后统一补一次 fit ---------- */
  const refitTick = useSplitStore((s) => s.refitTick)
  useEffect(() => {
    if (refitTick === 0) return
    const raf = requestAnimationFrame(() => fitAndSyncSize(sessionId))
    return () => cancelAnimationFrame(raf)
  }, [refitTick, sessionId])

  /* ---------- 连接/重连就绪后补一次 fit + 同步尺寸 ---------- */
  useEffect(() => {
    if (sessionStatus !== 'connected') return
    const raf = requestAnimationFrame(() => fitAndSyncSize(sessionId))
    return () => cancelAnimationFrame(raf)
  }, [sessionStatus, sessionId])

  /* ---------- 标签切换后重新 fit ---------- */
  useEffect(() => {
    if (!active) return
    const raf = requestAnimationFrame(() => {
      const entry = terminalRegistry.get(sessionId)
      if (!entry) return
      fitAndSyncSize(sessionId)
      if (!hasOpenOverlay()) entry.term.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [active, sessionId])
}
