import type { RemoteTextReadMode, TextEncoding } from '@shared/types'
import type { EditorTabMeta, EditorConflict } from '@/stores/sftpStore'
import type { I18nKey } from '@/i18n'

export interface EditorMatch {
  start: number
  end: number
}

export interface SearchWorkerResponse {
  id: number
  version: number
  positions: Int32Array
  truncated: boolean
}

/*
 * 结构化 ref 类型：React 18 的 MutableRefObject 与 React 19 的 RefObject 都满足，
 * 子 hook 之间传 ref 时不绑定任一版本的 @types/react。
 */
export interface MutRef<T> {
  current: T
}

export type SetState<T> = (value: T | ((prev: T) => T)) => void

export interface CursorPos {
  line: number
  col: number
}

export interface ContextMenuPos {
  x: number
  y: number
}

/** RemoteEditor 对外 props（sessionId 用于切标签时把草稿写回对应的 editorsByKey 条目） */
export interface RemoteEditorProps {
  sessionId: string
  revision: number
  path: string
  content: string
  encoding?: TextEncoding
  /** 打开或流式解码过程中出现无法识别的乱码字节 */
  decodeErrors?: boolean
  active: boolean
  /** 切回带未保存草稿的标签时为 true */
  initialDirty?: boolean
  readMs?: number
  readMode?: RemoteTextReadMode
  fallbackReason?: string
  size: number
  received: number
  loading: boolean
  streamId: string | null
  closeRequest: number
  pendingOpen: EditorTabMeta | null
  onClose: () => void
  onReload: () => void
  conflict: EditorConflict | null
  onResolveConflict: (mode: 'reload' | 'cancel', expected: EditorConflict) => void
  onDirtyChange: (dirty: boolean) => void
  onConfirmPendingOpen: (expected: EditorTabMeta) => void
  onCancelPendingOpen: () => void
}

export type Translate = (key: I18nKey, vars?: Record<string, string | number>) => string
