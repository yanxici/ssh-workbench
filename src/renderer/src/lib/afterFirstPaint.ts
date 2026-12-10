/**
 * 在首帧绘制之后执行一次回调，用于推迟非首屏关键的启动工作。
 *
 * 为什么是 rAF + setTimeout(0) 而不是单独 rAF：
 *   rAF 回调跑在「本帧绘制之前」，直接在里面发 IPC 仍然会和首帧抢主线程；
 *   在 rAF 里再排一个宏任务，回调就落在首帧提交之后。
 *
 * 为什么还要兜底定时器：
 *   窗口以隐藏 / 最小化状态启动时 Chromium 会暂停 rAF，只靠 rAF 的话
 *   更新状态对齐这类工作可能一直不跑。兜底时间到了无论如何执行一次，
 *   run 自带幂等守卫，两条路径谁先到谁执行。
 *
 * 返回取消函数，供 effect cleanup 调用。
 */
export function afterFirstPaint(cb: () => void, fallbackMs = 300): () => void {
  let done = false
  let rafId: number | undefined
  let tick: ReturnType<typeof setTimeout> | undefined

  const stop = (): void => {
    done = true
    clearTimeout(fallback)
    if (tick !== undefined) clearTimeout(tick)
    if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
    }
  }

  const run = (): void => {
    if (done) return
    stop()
    cb()
  }

  const fallback = setTimeout(run, fallbackMs)
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      rafId = undefined
      tick = setTimeout(run, 0)
    })
  }

  return stop
}
