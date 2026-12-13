import type { EditorTabMeta } from '@/stores/sftpStore'
import type { SftpState } from '@/stores/sftp/types'
import { fileTabKey } from '@/stores/sftp/constants'
import type { WinCloseReplyInput } from '@shared/types'

/**
 * 关窗协商核心逻辑：检查全部脏文档、执行批量保存并返回是否应放行关闭。
 *
 * 必须传入 getState 而不是预先拍好的 state 快照：批量保存结束后要重新读
 * 最新 store，确认保存期间没有新输入且全部文档都已干净。
 */
export type CloseGuardSnapshot = Pick<SftpState, 'editorTabs' | 'editorsByKey' | 'saveAllEditors'>

export interface CloseGuardResult {
  hasDirty: boolean
  dirtyTabs: EditorTabMeta[]
}

/** 收集所有有未保存修改的编辑器标签（先按标签栏顺序，再兜底 editorsByKey 中其余脏项） */
export function checkDirtyDocuments(state: Pick<SftpState, 'editorTabs' | 'editorsByKey'>): CloseGuardResult {
  const dirtyTabs: EditorTabMeta[] = []
  const seen = new Set<string>()
  for (const tab of state.editorTabs) {
    const key = fileTabKey(tab.sessionId, tab.path)
    if (seen.has(key)) continue
    seen.add(key)
    if (state.editorsByKey[key]?.dirty === true) dirtyTabs.push(tab)
  }
  for (const [key, doc] of Object.entries(state.editorsByKey)) {
    if (seen.has(key) || !doc.dirty) continue
    seen.add(key)
    dirtyTabs.push({ sessionId: doc.sessionId, path: doc.path })
  }
  return {
    hasDirty: dirtyTabs.length > 0,
    dirtyTabs
  }
}

/** 执行批量保存，并在保存后重新读取最新状态确认无残留脏文档 */
export async function saveAllAndCheckClean(getState: () => CloseGuardSnapshot): Promise<boolean> {
  const ok = await getState().saveAllEditors()
  if (!ok) return false
  return !checkDirtyDocuments(getState()).hasDirty
}

/** 处理主进程发来的关窗请求：干净直接放行，有脏文档立即回复 pending 并触发弹窗 */
export function handleWinCloseRequest(
  token: string,
  getState: () => CloseGuardSnapshot,
  replyClose: (input: WinCloseReplyInput) => Promise<void> | void,
  onPrompt: (token: string) => void
): void {
  const { hasDirty } = checkDirtyDocuments(getState())
  if (!hasDirty) {
    void replyClose({ token, action: 'allow' })
    return
  }
  void replyClose({ token, action: 'pending' })
  onPrompt(token)
}
