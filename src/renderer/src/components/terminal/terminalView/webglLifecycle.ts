import type { MutableRef } from './types'

export type TerminalRenderer = 'dom' | 'webgl' | 'auto'

/**
 * 决定是否应该释放 WebGL（后台标签、renderer 切为 dom）
 */
export function shouldDisposeWebGL(
  visible: boolean,
  renderer: TerminalRenderer,
  hasWebGL: boolean
): boolean {
  if (!hasWebGL) return false
  return !visible || renderer === 'dom'
}

/**
 * 决定是否应该挂载 WebGL（前台可见、非 dom 渲染器、字体检查通过）
 */
export function shouldMountWebGL(
  visible: boolean,
  renderer: TerminalRenderer,
  hasWebGL: boolean,
  fontCheckPassed: boolean
): boolean {
  if (!visible || renderer === 'dom') return false
  if (hasWebGL) return false
  return fontCheckPassed
}

/**
 * 安全释放 WebGL 实例，捕获已释放异常
 */
export function disposeWebGLSafely(
  webglRef: MutableRef<{ dispose(): void } | null>
): void {
  if (!webglRef.current) return
  try {
    webglRef.current.dispose()
  } catch {
    /* 已释放 */
  }
  webglRef.current = null
}

/**
 * 异步加载并挂载 WebGL addon，返回 cleanup 函数。
 *
 * 防护机制：
 * - cancelled flag 阻止 cleanup 后继续挂载
 * - isStillValid() 检查 term 未变且 webglRef 仍为空（防并发加载覆盖）
 * - onContextLoss 触发时安全 dispose 并清空引用
 */
export function loadAndMountWebGL<
  T extends { dispose(): void; onContextLoss(cb: () => void): void }
>(
  term: { loadAddon(addon: NoInfer<T>): void },
  webglRef: MutableRef<{ dispose(): void } | null>,
  options: {
    loader: () => Promise<{ WebglAddon: new () => T }>
    isStillValid: () => boolean
    onLoaded?: () => void
  }
): () => void {
  let cancelled = false

  void options
    .loader()
    .then(({ WebglAddon }) => {
      if (cancelled || !options.isStillValid()) return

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

        if (options.onLoaded && !cancelled) {
          options.onLoaded()
        }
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
}
