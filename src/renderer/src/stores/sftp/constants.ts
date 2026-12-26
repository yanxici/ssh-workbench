/**
 * 「打开中」占位的慢速阈值（ms）。
 *
 * 180ms 内的读盘属于正常往返，此时闪一下遮罩反而是噪声；超过它才说明链路慢，
 * 用户需要看到明确的进行中信号和取消入口。
 */
export const OPEN_EDITOR_SLOW_MS = 180
export const MAX_EDITOR_TABS = 5
export const LARGE_LOG_LIMIT = 32 * 1024 * 1024
export const LARGE_LOG_WINDOW = 1024 * 1024
export const LARGE_LOG_BUFFER_MAX = 8 * 1024 * 1024

export interface EditorTabMeta {
  sessionId: string
  path: string
}

export interface EditorConflict extends EditorTabMeta {
  rev: number
  editSeq: number
  close: boolean
  open?: EditorTabMeta
  /** 冲突原因：缺省为远端被外部修改；'decode-errors' 表示打开时含无法解码的乱码字节 */
  reason?: 'remote-changed' | 'decode-errors'
}

/** 一次「选本地 → 上传」的结果：入队数 + 实际落点 */
export interface UploadResult {
  count: number
  /** 远端目标目录 */
  target: string
}

export function upsertEditorTab(list: EditorTabMeta[], tab: EditorTabMeta): EditorTabMeta[] {
  const without = list.filter((x) => !(x.sessionId === tab.sessionId && x.path === tab.path))
  // 淘汰逻辑已前移到 openEditor；这里只负责追加（调用方已确保不超上限）
  return [...without, tab]
}

/**
 * 行级忙碌键：`sessionId + path`。
 *
 * 多台主机可能同时打开同名路径（/var/log/old），只存 path 会让 A 机的删除
 * 把 B 机同名行也锁住。文件操作永远属于某个具体会话，键也必须带上会话。
 */
export function busyPathKey(sessionId: string, path: string): string {
  return `${sessionId}:${path}`
}

/**
 * 工作区文件标签键：编辑器/大日志共用的稳定标识符。
 *
 * 用 \0 分隔避免冒号/斜杠冲突（sessionId 可能含冒号，path 必定含斜杠）；
 * 文件路径不会包含 \0，且这个字符在 Object key 和 Map 中都安全。
 */
export function fileTabKey(sessionId: string, path: string): string {
  return `${sessionId}\0${path}`
}
