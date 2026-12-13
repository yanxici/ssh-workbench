import { useEffect, type Dispatch, type RefObject, type SetStateAction } from 'react'
import type { Text } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { fileTabKey } from '@/stores/sftpStore'
import { registerEditorDraft } from '@/stores/sftp/draftRegistry'

/**
 * 把常挂实例的实时文档登记给 store 侧的草稿表。
 * 后台标签的未保存内容只在 CodeMirror 里，关窗「保存全部」靠这里取到最新文本；
 * 只登记读取口，不逐键序列化。
 */
export function useDraftRegistration({
  sessionId,
  path,
  revision,
  viewRef,
  savedDocRef,
  dirtyRef,
  setDirty
}: {
  sessionId: string
  path: string
  revision: number
  viewRef: RefObject<EditorView | null>
  savedDocRef: RefObject<Text | null>
  dirtyRef: RefObject<boolean>
  setDirty: Dispatch<SetStateAction<boolean>>
}): void {
  useEffect(() => {
    return registerEditorDraft(fileTabKey(sessionId, path), {
      rev: revision,
      read: () => viewRef.current?.state.sliceDoc() ?? null,
      markSaved: (content) => {
        const view = viewRef.current
        if (!view) return
        // 无论写入期间是否有新输入，远端落盘基准都已是 content；不更新 savedDocRef 会让撤销回旧文本被误判为已保存
        savedDocRef.current = view.state.toText(content)
        // 写入期间又有输入：实例文本已不同于落盘内容，保持脏，绝不吞掉新输入
        if (view.state.sliceDoc() !== content) return
        dirtyRef.current = false
        setDirty(false)
      }
    })
  }, [sessionId, path, revision, viewRef, savedDocRef, dirtyRef, setDirty])
}
