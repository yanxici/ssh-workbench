import type { ZmodemConfirmEvent, ZmodemStateEvent } from '@shared/types'

/**
 * 主进程 ZMODEM 状态的渲染层镜像。
 *
 * 协议已在 Rust 主进程里跑，渲染层不再持有任何字节或状态机；这里只缓存
 * 最近一次状态快照并转发给订阅者，供进度条与传输面板显示。
 */

type StateListener = (state: ZmodemStateEvent | null) => void
type ConfirmListener = (event: ZmodemConfirmEvent | null) => void

const bySession = new Map<string, ZmodemStateEvent>()
const byTransfer = new Map<string, ZmodemStateEvent>()
const stateListeners = new Map<string, Set<StateListener>>()

const confirmQueue: ZmodemConfirmEvent[] = []
const confirmListeners = new Set<ConfirmListener>()

export function applyZmodemState(state: ZmodemStateEvent): void {
  bySession.set(state.sessionId, state)
  if (state.transferId) byTransfer.set(state.transferId, state)
  const listeners = stateListeners.get(state.sessionId)
  if (!listeners) return
  for (const listener of listeners) listener(state)
}

export function getZmodemState(sessionId: string): ZmodemStateEvent | null {
  return bySession.get(sessionId) ?? null
}

export function getZmodemRecordProgress(
  sessionId: string,
  transferId: string
): ZmodemStateEvent | null {
  const transfer = byTransfer.get(transferId)
  if (transfer && transfer.sessionId === sessionId) return transfer
  return bySession.get(sessionId) ?? null
}

export function watchZmodem(
  sessionId: string,
  listener: StateListener
): () => void {
  let set = stateListeners.get(sessionId)
  if (!set) {
    set = new Set()
    stateListeners.set(sessionId, set)
  }
  set.add(listener)
  return () => {
    set?.delete(listener)
    if (set && set.size === 0) stateListeners.delete(sessionId)
  }
}

export function forgetZmodemState(sessionId: string): void {
  bySession.delete(sessionId)
  for (const [transferId, state] of byTransfer) {
    if (state.sessionId === sessionId) byTransfer.delete(transferId)
  }
  let confirmChanged = false
  for (let i = confirmQueue.length - 1; i >= 0; i -= 1) {
    if (confirmQueue[i].sessionId === sessionId) {
      confirmQueue.splice(i, 1)
      confirmChanged = true
    }
  }
  if (confirmChanged) notifyConfirm()
  const listeners = stateListeners.get(sessionId)
  if (!listeners) return
  for (const listener of listeners) listener(null)
  stateListeners.delete(sessionId)
}

export function pushZmodemConfirm(event: ZmodemConfirmEvent): void {
  if (confirmQueue.some((item) => item.requestId === event.requestId)) return
  confirmQueue.push(event)
  notifyConfirm()
}

export function peekZmodemConfirm(): ZmodemConfirmEvent | null {
  return confirmQueue[0] ?? null
}

export function clearZmodemConfirm(requestId: string): void {
  const index = confirmQueue.findIndex((item) => item.requestId === requestId)
  if (index >= 0) confirmQueue.splice(index, 1)
  notifyConfirm()
}

export function watchZmodemConfirm(listener: ConfirmListener): () => void {
  confirmListeners.add(listener)
  listener(peekZmodemConfirm())
  return () => confirmListeners.delete(listener)
}

function notifyConfirm(): void {
  const next = peekZmodemConfirm()
  for (const listener of confirmListeners) listener(next)
}

/** 仅测试用：清空全部缓存与订阅 */
export function resetZmodemState(): void {
  bySession.clear()
  byTransfer.clear()
  stateListeners.clear()
  confirmQueue.length = 0
  confirmListeners.clear()
}
