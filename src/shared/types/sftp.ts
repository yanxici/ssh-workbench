import type { TextEncoding } from './common'

/* ------------------------------------------------------------------ *
 *  SFTP / 本地文件管理
 * ------------------------------------------------------------------ */

/**
 * 文件通道后端模式。
 *
 * - 'sftp'：正常的 ssh2 SFTP 子系统通道；
 * - 'shell'：远端根本没有 sftp 子系统（老式 dropbear / 精简 BusyBox），
 *   退化成 "在 shell 里跑 ls/cat/cp" 的纯命令通道。
 *
 * 只在「确认子系统不存在」时才会变成 shell，网络抖动、认证失败、单目录权限
 * 错误都不降级 —— 否则一台正常服务器会莫名其妙掉进慢速通道。
 */
export type SftpBackendMode = 'sftp' | 'shell'

/** 会话的文件通道模式发生变化（主进程 → 渲染层单向广播） */
export interface SftpModeEvent {
  sessionId: string
  mode: SftpBackendMode
}

/** 远端文件条目（SFTP readdir 结果） */
export interface RemoteFile {
  name: string
  path: string
  type: 'file' | 'directory' | 'symlink'
  size: number
  mode: number
  /** 权限字符串，如 -rwxr-xr-x */
  modeStr: string
  uid: number
  gid: number
  mtime: number
  isLink: boolean
}

/** 传输任务（渲染层维护的任务视图） */
export interface TransferTask {
  id: string
  sessionId: string
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
  transferred: number
  total: number
  status: 'pending' | 'running' | 'paused' | 'done' | 'error' | 'canceled'
  error?: string
  speedBps?: number
  /** 进度单位：字节（单文件）或文件个数（目录递归传输）；缺省按 bytes 处理 */
  unit?: 'bytes' | 'files'
  /** 非失败类说明（跳过链接、空目录等），与 error 区分显示 */
  note?: string
  startedAt: number
  finishedAt?: number
}

/** 待上传文件夹的扫描结果（选完目录后给用户一个「多少文件、多大」的预览） */
export interface UploadScanItem {
  localPath: string
  name: string
  isDir: boolean
  /** 该条目（目录则递归）包含的文件数 */
  files: number
  bytes: number
  /** files/bytes 只是下限（目录过大，扫描提前收手） */
  truncated?: boolean
}

export interface UploadScanResult {
  totalFiles: number
  totalBytes: number
  items: UploadScanItem[]
}

export interface LocalFile {
  name: string
  path: string
  isDir: boolean
  size: number
  mtime: number
}

/** 读取远程文本的结果：内容 + 探测出的编码 */
export interface RemoteText {
  content: string
  encoding: TextEncoding
  /** 实际读取到的原始字节数；编码可能让字符数不同，冲突检测要用它对齐远端大小 */
  bytes?: number
  /** 解码过程中存在无法识别的乱码字节（lossy decode） */
  decodeErrors?: boolean
}

export interface RemoteWriteOptions {
  /** 确认覆盖含乱码文件时保留远端备份副本（不清理 .portix-bak-*） */
  preserveBackup?: boolean
}

/** 流式读取实际采用的通道类型 */
export type RemoteTextReadMode = 'small' | 'shell' | 'gzip' | 'sftp'

/**
 * 大文件流式读取的首包。
 *
 * `content` 是已经解码好的第一段（足够铺满首屏并留出滚动余量），
 * 剩余内容由渲染层通过 read-next 逐块拉取。小文件会一次性返回
 * `done: true, streamId: null`，调用方不需要区分两条路径。
 */
export interface RemoteTextStreamStart {
  streamId: string | null
  size: number
  /** 远端文件修改时间（毫秒）；保存冲突检测用 */
  mtime?: number
  encoding: TextEncoding
  content: string
  /** 已读取的原始字节数（不是字符数） */
  received: number
  done: boolean
  /** 实际采用的读取通道（供诊断与性能排障） */
  mode?: RemoteTextReadMode
  /** 本次从 gzip 回退到 sftp 时的简短原因代码（未回退则省略） */
  fallbackReason?: string
  /** 解码过程中存在无法识别的乱码字节（lossy decode） */
  decodeErrors?: boolean
}

/** 流式读取的后续分块 */
export interface RemoteTextStreamChunk {
  content: string
  received: number
  done: boolean
  /** 截至本分块解码过程中是否出现无法识别的乱码字节 */
  decodeErrors?: boolean
}

/** 只读大文件查看：按字节窗口读取的一段文本。 */
export interface RemoteTextRange {
  content: string
  encoding: TextEncoding
  offset: number
  size: number
  mtime: number
}

/** 传输进度推送（主进程 -> 渲染进程，节流发送） */
export interface TransferProgressEvent {
  taskId: string
  sessionId: string
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
  transferred: number
  total: number
  status: TransferTask['status']
  error?: string
  speedBps?: number
  /** 进度单位：bytes=字节数，files=已完成文件数（目录传输） */
  unit?: 'bytes' | 'files'
  /**
   * 附带说明（非失败）：例如「跳过 N 个符号链接」「文件夹里没有文件，只建了目录」。
   * 与 error 分开，避免把「部分跳过」渲染成红色失败。
   */
  note?: string
  /**
   * 目录任务里逐文件的失败清单（可能上千条）。
   *
   * error 只有一句人读的摘要（前 3 条样例），这里给全量结构化数据，
   * 由主进程按错误原因聚合后落盘到传输记录 —— 界面才能回答
   * 「这 300 个失败是不是全都是 Permission denied」。
   */
  failures?: Array<{ path: string; message: string }>
  /** 上传时的原始目标目录（重试目录上传时原样重放，避免从 remotePath 反推错层） */
  remoteDir?: string
  /** 上传目录时是否保留本地根目录名（false 表示把内容直接上传到 remoteDir） */
  keepRoot?: boolean
}

/* ------------------------------------------------------------------ *
 *  传输记录（跨会话、跨重启的历史账本）
 * ------------------------------------------------------------------ */

/** 传输记录状态：比 TransferTask 多一个 interrupted（上次未收尾就退出） */
export type TransferRecordStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'error'
  | 'canceled'
  | 'interrupted'

/** 按错误原因聚合后的失败明细（一组 = 一个原因） */
export interface TransferFailureGroup {
  message: string
  /** 该原因下失败的文件总数（可能远大于 sample 长度） */
  count: number
  /** 样例路径（最多 50 条，超出部分只体现在 count 里） */
  sample: string[]
}

/**
 * 一次传输的持久记录。
 *
 * 与 TransferTask 的区别：这是「发生过什么」的账本，不是「现在怎么样」的视图。
 * 身份全部用**写入时快照**（connectionName / target），不靠 sessionId join ——
 * sessionId 每次启动新生成（见 SessionInfo 的注释），重启后必然全部失配。
 */
export interface TransferRecord {
  id: string
  /** 排错时用来定位连接；会话已关也能显示是人类可读的 host */
  connectionId?: string
  connectionName?: string
  /** user@host 或 COM3 · 115200 8N1（主进程算好的展示串） */
  target?: string
  direction: 'upload' | 'download'
  /** 走哪条链路：SFTP 文件管理 / trzsz / ZMODEM（sz、rz） */
  via: 'sftp' | 'trzsz' | 'zmodem'
  /** 本机路径（下载落点；上传时是本地源；拿不到就留空） */
  localPath: string
  /** 远端路径（上传目标；下载时是远端源；ZMODEM 发送拿不到远端路径） */
  remotePath: string
  /** 本次上传的原始目标目录（目录上传重试优先复用，向后兼容旧记录） */
  remoteDir?: string
  /** 本次目录上传是否保留本地根目录名（重试时原样透传，避免靠尾段猜测） */
  keepRoot?: boolean
  /** 列表里显示的名字（不带目录） */
  fileName: string
  /** 总字节数；unit=files 时是总文件数 */
  size: number
  transferred: number
  unit?: 'bytes' | 'files'
  status: TransferRecordStatus
  error?: string
  note?: string
  /** 失败明细（按原因聚合，只有 error / interrupted 才可能有） */
  failures?: TransferFailureGroup[]
  failureCount?: number
  startedAt: number
  finishedAt?: number
  /** 被哪条新记录重试过（旧记录保留，行上显示「已被重试」） */
  retriedBy?: string
  /**
   * 本次运行内的会话 id，**只用于回查实时进度**，不作为身份。
   *
   * 重启后它一定失配 —— 那时 panel 显示「进度未知」正好是对的，
   * 不要用它 join 出连接信息（那要用上面快照的三个字段）。
   */
  sessionId?: string
}

/* ------------------------------------------------------------------ *
 *  ZMODEM 文件传输（sz / rz）
 * ------------------------------------------------------------------ */

export type ZmodemDirection = 'send' | 'receive'

/**
 * 主进程 ZMODEM 状态快照。
 *
 * 协议与落盘都已下沉主进程，渲染层只负责展示与确认；所有字段做成
 * 可序列化的普通对象，避免主进程状态对象被 IPC 深拷贝后失真。
 */
export interface ZmodemStateEvent {
  sessionId: string
  phase: 'detected' | 'active' | 'done' | 'error' | 'canceled'
  direction: ZmodemDirection
  fileName?: string
  bytesDone: number
  bytesTotal: number
  message?: string
  /** 标准状态对应的 i18n 键（主进程不拼中文 UI 文案） */
  messageKey?: string
  transferId?: string
  localPath?: string
  remotePath?: string
  fileIndex?: number
  fileCount?: number
}

/** 主进程请求渲染层确认一次 ZMODEM 接管 */
export interface ZmodemConfirmEvent {
  requestId: string
  sessionId: string
  direction: ZmodemDirection
}

/* ------------------------------------------------------------------ *
 *  trzsz 文件传输（trz / tsz）
 * ------------------------------------------------------------------ */

/**
 * 一个会话的 trzsz 传输状态。
 *
 * 为什么不复用 TransferProgressEvent：那套是 SFTP 的字节级进度（transferred/total），
 * 而 trzsz 的进度只存在于远端发来的进度条文本里（「文件名 [███░░░] 45% | …」），
 * 我们只能从文本里抠百分比，拿不到总字节数。硬塞进同一张表会让状态条要么显示假数据、
 * 要么到处判空。
 */
export interface TrzszTransferState {
  /** 是否有传输在进行（false 表示这条状态是收尾/提示） */
  active: boolean
  /** 当前文件名（trzsz 进度条里那一个，可能是截断过的） */
  file?: string
  /** 0~100，拿不到具体进度条时缺省 */
  percent?: number
  /**
   * 多文件进度：「第 index 个 / 共 total 个」。
   *
   * 取自进度条前缀 (2/5) —— trzsz 只在 fileCount > 1 时才输出这段，
   * 单文件传输下拿不到，所以是可选的。
   */
  files?: { index: number; total: number }
  /** 方向：upload 是我们推过去，download 是远端 sz 推过来 */
  direction?: 'upload' | 'download'
  /** 非进度类的提示 */
  notice?: 'no-remote-trz'
}

/** 主进程原生编辑器查找结果；supported=false 时渲染层回退 Web Worker */
export interface NativeEditorSearchResult {
  supported: boolean
  /** 主进程是否已有这份文档的缓存（text 传 null 时可能为 false） */
  cached: boolean
  positions: Uint32Array
  truncated: boolean
}
