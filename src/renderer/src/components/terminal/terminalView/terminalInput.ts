import type { Terminal } from '@xterm/xterm'
import { terminalRegistry, useSessionStore } from '@/stores/sessionStore'
import { clearTerminalInputBuffer, feedTerminalInput } from '@/stores/cwdStore'
import { useSplitStore } from '@/stores/splitStore'
import { paneOwnerOf } from '@/lib/paneRegistry'
import { shouldRecordTerminalInput } from '@/lib/pasteGuard'
import { resolveSyncTargets } from '@/lib/tabUnread'
import type { MutableRef } from './types'

/**
 * 读取 xterm 正常缓冲区中光标所在的逻辑行（自动合并自动换行）。
 *
 * 只在回车瞬间调用：Tab 补全与方向键历史会让 InputTracker 标成不可信，
 * 但此时远端 shell 已经把补全后的完整命令回显到屏幕上；只读 normal 缓冲，
 * 避免在 vim / less / htop 的备用屏里误读正文。
 */
export function readActiveNormalLine(term: Terminal): string | null {
  const buf = term.buffer.active
  if (buf.type !== 'normal') return null
  const cursorRow = buf.baseY + buf.cursorY
  if (cursorRow < 0 || cursorRow >= buf.length) return null
  let start = cursorRow
  while (start > 0 && cursorRow - start < 16 && buf.getLine(start)?.isWrapped === true) {
    start--
  }
  let end = cursorRow
  while (end + 1 < buf.length && end - start < 16 && buf.getLine(end + 1)?.isWrapped === true) {
    end++
  }
  let out = ''
  for (let y = start; y <= end; y++) {
    const line = buf.getLine(y)
    if (!line) break
    out += line.translateToString(y === end)
  }
  return out
}

/**
 * 判断终端当前是否处于敏感提示行（密码/口令/密钥短语/令牌）或备用屏（全屏程序）。
 * 命中时输入与粘贴均应清空行缓冲并阻断写入命令历史。
 */
export function isTerminalSensitiveContext(term: Terminal): boolean {
  const altScreen = term.buffer.active.type !== 'normal'
  if (altScreen) return true
  return !shouldRecordTerminalInput(false, readActiveNormalLine(term))
}

/**
 * 同步输入：把「一次按键该发给谁」算出来并投递。
 *
 * 三个必守的边界（都是设计文档 Review Focus #5 点名的地方）：
 *   1. 只在**当前标签**内部广播 —— 目标集合来自这棵 pane 树的叶子，不是全部会话；
 *   2. 只发给 connected 的窗格；自己永远在集合里（哪怕自己正断着，也不影响别人）；
 *   3. 单目标时老老实实走 session.write，不为了「统一」多开一条广播路径 ——
 *      广播在单目标下语义相同，但多一次 IPC 参数编解码，而这是每一次按键。
 *
 * 用 getState() 现取而不是闭包捕获：这个函数会被注册进 init effect
 * （依赖只有 sessionId），捕获到的 syncByTab / trees 会一直是首次渲染那份，
 * 用户开了同步开关却要重开标签才生效 —— 那种 bug 在真机上极难复现。
 */
export function sendTerminalInput(
  sessionId: string,
  data: string,
  sourceSensitive = false
): void {
  // 源终端正处于密码/口令提示行或备用屏时严禁向同标签其他分屏广播，防止口令外泄
  if (sourceSensitive) {
    void window.api.session.write(sessionId, data)
    return
  }
  const split = useSplitStore.getState()
  const owner = paneOwnerOf(sessionId)
  const targets = resolveSyncTargets(
    split.trees[owner],
    split.syncByTab[owner] === true,
    useSessionStore.getState().sessions,
    sessionId
  ).filter((id) => id === sessionId || split.syncMutedIds[id] !== true)
  if (targets.length > 1) {
    const hasEnter = /[\r\n]/.test(data)
    for (const targetId of targets) {
      if (targetId === sessionId) continue
      const peerTerm = terminalRegistry.get(targetId)?.term
      if (peerTerm && isTerminalSensitiveContext(peerTerm)) {
        clearTerminalInputBuffer(targetId)
        continue
      }
      const peerLine = peerTerm && hasEnter ? readActiveNormalLine(peerTerm) : null
      feedTerminalInput(targetId, data, peerLine)
    }
    void window.api.session.broadcast(targets, data)
    return
  }
  void window.api.session.write(sessionId, data)
}

/**
 * 终端 onData 统一入口：处理断线回车重连、一次性敏感粘贴抑制、敏感上下文检测与广播隔离。
 */
export function handleTerminalData({
  sessionId,
  term,
  data,
  suppressInputRecordRef
}: {
  sessionId: string
  term: Terminal
  data: string
  suppressInputRecordRef?: MutableRef<boolean>
}): void {
  const st = useSessionStore.getState().sessions.find((x) => x.id === sessionId)?.status
  if (st === 'disconnected' || st === 'error') {
    // 断开状态下按回车直接重连
    if (data === '\r') useSessionStore.getState().reconnect(sessionId)
    return
  }
  const suppressed = Boolean(suppressInputRecordRef?.current)
  if (suppressed && suppressInputRecordRef) suppressInputRecordRef.current = false
  const sourceSensitive = suppressed || isTerminalSensitiveContext(term)
  if (sourceSensitive) {
    clearTerminalInputBuffer(sessionId)
  } else {
    const activeLine = /[\r\n]/.test(data) ? readActiveNormalLine(term) : null
    feedTerminalInput(sessionId, data, activeLine)
  }
  sendTerminalInput(sessionId, data, sourceSensitive)
}

/**
 * 粘贴确认弹窗提交后写入终端：若弹窗打开时或提交时任一时刻处于敏感上下文，
 * 启用一次性抑制位并在 paste 完成后再次清空行缓冲，防止弹窗期间提示符切换导致口令入缓冲或广播。
 */
export function confirmTerminalPaste({
  sessionId,
  finalText,
  sensitiveContext,
  suppressInputRecordRef
}: {
  sessionId: string
  finalText: string
  sensitiveContext: boolean
  suppressInputRecordRef: MutableRef<boolean>
}): void {
  const entry = terminalRegistry.get(sessionId)
  const isSensitive = sensitiveContext || Boolean(entry && isTerminalSensitiveContext(entry.term))
  if (isSensitive) {
    suppressInputRecordRef.current = true
    clearTerminalInputBuffer(sessionId)
  }
  try {
    entry?.term.paste(finalText)
  } finally {
    if (isSensitive) {
      suppressInputRecordRef.current = false
      clearTerminalInputBuffer(sessionId)
    }
  }
  entry?.term.focus()
}
