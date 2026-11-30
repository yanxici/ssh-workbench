/**
 * 会话生命周期订阅 —— 只做「会话关闭」这一件事的发布/订阅。
 *
 * 为什么需要它：sessionStore.close() 原本直接 import 了 tunnel / trzsz /
 * sftp / batch 四个 store 做跨 store 清理，形成三条真实运行时环
 * （session↔batch、session↔tunnel、session→sftp→firmware→session）。
 * 环本身靠函数体内 getState() 侥幸能跑，但模块求值顺序、HMR、单测
 * 都会变得不可推理。
 *
 * 这里刻意不 import 任何 store（也不能 import），让「谁关心会话关闭」
 * 由各 store 自己注册。单个回调抛错只影响它自己：一个 store 的清理 bug
 * 不能让其它 store 的清理和会话关闭本身半途而废。
 */

export type SessionClosedListener = (sessionId: string) => void

const listeners = new Set<SessionClosedListener>()

/** 注册一个会话关闭回调，返回取消订阅函数。 */
export function onSessionClosed(listener: SessionClosedListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 会话关闭后广播。每个回调独立 try/catch，互不牵连。 */
export function emitSessionClosed(sessionId: string): void {
  // 快照遍历：回调里若同步注册/注销，不影响本次派发的集合
  for (const listener of [...listeners]) {
    try {
      listener(sessionId)
    } catch (err) {
      console.error('[sessionLifecycle] cleanup failed', sessionId, err)
    }
  }
}

/** 仅测试用：清空订阅，避免用例之间串味。 */
export function resetSessionClosedListeners(): void {
  listeners.clear()
}
