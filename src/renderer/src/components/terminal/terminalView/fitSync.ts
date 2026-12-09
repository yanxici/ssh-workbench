import { terminalRegistry, useSessionStore } from '@/stores/sessionStore'

/**
 * 重新 fit 一屏，并把新尺寸告诉远端 PTY。
 *
 * 只调 fit.fit() 是不够的：fit 改的是本地 cols/rows，远端还按旧尺寸排版，
 * vim / htop / tmux 会画出半屏错位。而 resize IPC 原本只挂在 ResizeObserver
 * 上 —— 改字号、拖分隔条松手这两种场景容器像素经常一点没变，
 * ResizeObserver 根本不会再触发，于是本地重排了、远端没跟上。
 * 所有「补一次 fit」的地方都必须走这里。
 */
export function fitAndSyncSize(sessionId: string): void {
  const entry = terminalRegistry.get(sessionId)
  if (!entry) return
  /*
   * 隐藏的标签必须直接跳过，**不能**指望 fit.fit() 抛异常。
   *
   * 后台标签是靠 style.display = 'none' 藏起来的，而它的父元素是
   * w-full h-full（width/height: 100%）。addon-fit 的 proposeDimensions()
   * 此时读 getComputedStyle 得到的是 "100%"，parseInt 出来是 100 —— 既不是
   * NaN 也不抛错，于是它「算出」一个约 10×5 的尺寸，下面的 resize IPC 就
   * 把某个后台标签的远端 PTY 缩成 10 列。用户在 A 标签拖一下分隔条或改个
   * 字号，B 标签里跑着的 vim/htop 就被压花，切回去一片错乱。
   * 判据与 doFit 一致：拿真实像素，为 0 就是没显示。
   */
  const parent = entry.term.element?.parentElement
  if (!parent || parent.clientWidth === 0 || parent.clientHeight === 0) return
  try {
    entry.fit.fit()
  } catch {
    /* 极端时序下（容器正在被移除）fit 仍可能抛，忽略即可 */
    return
  }
  if (entry.term.cols > 0 && entry.term.rows > 0) {
    useSessionStore.getState().setSize(sessionId, entry.term.cols, entry.term.rows)
    void window.api.session.resize(sessionId, entry.term.cols, entry.term.rows)
  }
}
