/*
 * 常挂编辑器实例的实时草稿登记表。
 *
 * 为什么需要它：主区对已打开标签常挂、只切 hidden，草稿只活在 CodeMirror 的 Text 里，
 * 只在实例卸载那一刻才回写 store（逐键 sliceDoc 会拖垮 20MB 文件的输入延迟）。
 * 关窗「保存全部」要拿到每个脏标签此刻的文本，就只能直接问实例要。
 * rev 必须匹配：重新载入后旧实例的读取口不能冒充新文档。
 */

export interface EditorDraftHandle {
  rev: number
  /** 读取实例当前文本；view 尚未就绪时返回 null，调用方回退到 store 里的 content */
  read: () => string | null
  /** 外部写入成功后对齐实例保存点；实例文本已不同于 content 时保持脏 */
  markSaved: (content: string) => void
}

const handles = new Map<string, EditorDraftHandle>()

export function registerEditorDraft(key: string, handle: EditorDraftHandle): () => void {
  handles.set(key, handle)
  return () => {
    // 同 key 新实例可能先挂载后旧实例才卸载，只摘掉自己那一份
    if (handles.get(key) === handle) handles.delete(key)
  }
}

export function readEditorDraft(key: string, rev: number): string | null {
  const handle = handles.get(key)
  return handle && handle.rev === rev ? handle.read() : null
}

export function markEditorDraftSaved(key: string, rev: number, content: string): void {
  const handle = handles.get(key)
  if (handle && handle.rev === rev) handle.markSaved(content)
}
