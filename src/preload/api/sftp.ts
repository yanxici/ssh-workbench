import { IPC } from '@shared/ipc'
import type {
  IpcResult,
  LocalFile,
  RemoteFile,
  RemoteText,
  RemoteTextRange,
  RemoteTextStreamChunk,
  RemoteTextStreamStart,
  RemoteWriteOptions,
  SessionLogFile,
  SessionLogChunk,
  SessionLogReadRequest,
  SessionLogSession,
  SftpBackendMode,
  TextEncoding,
  TransferRecord,
  UploadScanResult,
  ZmodemStateEvent
} from '@shared/types'
import type { PickDirOptions } from '@shared/ipcContract'
import { invoke } from './ipc'

export const sftpApi = {
  list: (sessionId: string, path: string): Promise<IpcResult<RemoteFile[]>> =>
    invoke(IPC.SFTP_LIST, sessionId, path),
  /** 批量列多个目录：一次 IPC 拿回整批（展开目录树时省掉 N 次调度往返） */
  listMany: (
    sessionId: string,
    dirs: string[]
  ): Promise<IpcResult<{ dirs: Record<string, RemoteFile[]>; errors: Record<string, string> }>> =>
    invoke(IPC.SFTP_LIST_MANY, sessionId, dirs),
  /** 首次打开文件面板：一次往返拿回 home + 该目录内容 */
  bootstrap: (
    sessionId: string
  ): Promise<IpcResult<{ home: string; files: RemoteFile[] }>> =>
    invoke(IPC.SFTP_BOOTSTRAP, sessionId),
  home: (sessionId: string): Promise<IpcResult<string>> => invoke(IPC.SFTP_HOME, sessionId),
  /**
   * 当前会话的文件通道后端。
   *
   * 打开文件面板时先问一次，避免「降级已经发生但角标要等下一次事件才出现」
   * 的首帧错位：事件只推未来，当前状态只能主动拿。
   */
  mode: (sessionId: string): Promise<IpcResult<SftpBackendMode>> =>
    invoke(IPC.SFTP_MODE, sessionId),
  mkdir: (sessionId: string, path: string): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_MKDIR, sessionId, path),
  remove: (sessionId: string, path: string): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_DELETE, sessionId, path),
  rename: (sessionId: string, from: string, to: string): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_RENAME, sessionId, from, to),
  chmod: (sessionId: string, path: string, mode: number): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_CHMOD, sessionId, path, mode),
  readText: (sessionId: string, path: string): Promise<IpcResult<RemoteText>> =>
    invoke(IPC.SFTP_READ, sessionId, path),
  beginReadText: (
    sessionId: string,
    path: string
  ): Promise<IpcResult<RemoteTextStreamStart>> =>
    invoke(IPC.SFTP_READ_BEGIN, sessionId, path),
  readTextChunk: (streamId: string): Promise<IpcResult<RemoteTextStreamChunk>> =>
    invoke(IPC.SFTP_READ_NEXT, streamId),
  cancelReadText: (streamId: string): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_READ_CANCEL, streamId),
  writeText: (
    sessionId: string,
    path: string,
    content: string,
    encoding?: TextEncoding,
    options?: RemoteWriteOptions
  ): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_WRITE, sessionId, path, content, encoding, options),
  upload: (
    sessionId: string,
    localPaths: string[],
    remoteDir: string,
    options?: { keepRoot?: boolean; force?: boolean }
  ): Promise<IpcResult<string[]>> =>
    invoke(IPC.SFTP_UPLOAD, sessionId, localPaths, remoteDir, options),
  download: (
    sessionId: string,
    remotePaths: string[],
    localDir: string,
    options?: { resume?: boolean; resumeLocalPath?: string }
  ): Promise<IpcResult<string[]>> =>
    invoke(IPC.SFTP_DOWNLOAD, sessionId, remotePaths, localDir, options),
  /** force=true 表示不做「大小+修改时间一致就跳过」，整份重传 */
  uploadDialog: (
    sessionId: string,
    remoteDir: string,
    force?: boolean
  ): Promise<IpcResult<{ canceled: boolean; count: number }>> =>
    invoke(IPC.SFTP_UPLOAD_DIALOG, sessionId, remoteDir, force),
  /** 上传文件夹（系统目录对话框；keepRoot 默认 true = 远端保留同名目录） */
  uploadFolderDialog: (
    sessionId: string,
    remoteDir: string,
    keepRoot?: boolean,
    force?: boolean
  ): Promise<IpcResult<{ canceled: boolean; count: number }>> =>
    invoke(IPC.SFTP_UPLOAD_FOLDER_DIALOG, sessionId, remoteDir, keepRoot, force),
  /** 扫描本地目录：文件数 / 总字节数（上传前预览用） */
  scanFolders: (localPaths: string[]): Promise<IpcResult<UploadScanResult>> =>
    invoke(IPC.SFTP_SCAN_FOLDERS, localPaths),
  downloadDialog: (
    sessionId: string,
    remotePaths: string[]
  ): Promise<IpcResult<{ canceled: boolean; count: number }>> =>
    invoke(IPC.SFTP_DOWNLOAD_DIALOG, sessionId, remotePaths),
  downloadsDir: (): Promise<IpcResult<string>> => invoke(IPC.SFTP_DOWNLOADS_DIR),
  /** 选下载目录并写进设置（canceled 时 dir 为空） */
  pickDownloadDir: (): Promise<IpcResult<{ canceled: boolean; dir: string }>> =>
    invoke(IPC.SFTP_PICK_DOWNLOAD_DIR),
  pauseTransfer: (taskId: string): Promise<IpcResult<boolean>> =>
    invoke(IPC.SFTP_TRANSFER_PAUSE, taskId),
  resumeTransfer: (taskId: string): Promise<IpcResult<boolean>> =>
    invoke(IPC.SFTP_TRANSFER_RESUME, taskId),
  cancelTransfer: (taskId: string): Promise<IpcResult<boolean>> =>
    invoke(IPC.SFTP_TRANSFER_CANCEL, taskId),
  openWithLocal: (sessionId: string, path: string): Promise<IpcResult<void>> =>
    invoke(IPC.SFTP_OPEN_LOCAL, sessionId, path),
  stat: (
    sessionId: string,
    path: string
  ): Promise<IpcResult<{ size: number; mtime: number; isDirectory: boolean }>> =>
    invoke(IPC.SFTP_STAT, sessionId, path),
  readRange: (
    sessionId: string,
    path: string,
    offset: number,
    length: number
  ): Promise<IpcResult<RemoteTextRange>> =>
    invoke(IPC.SFTP_READ_RANGE, sessionId, path, offset, length)
}


export const localApi = {
  home: (): Promise<IpcResult<string>> => invoke(IPC.LOCAL_HOME),
  drives: (): Promise<IpcResult<string[]>> => invoke(IPC.LOCAL_DRIVES),
  list: (dir: string): Promise<IpcResult<LocalFile[]>> => invoke(IPC.LOCAL_LIST, dir),
  mkdir: (dir: string, name: string): Promise<IpcResult<void>> => invoke(IPC.LOCAL_MKDIR, dir, name),
  remove: (paths: string[]): Promise<IpcResult<void>> => invoke(IPC.LOCAL_DELETE, paths),
  rename: (from: string, to: string): Promise<IpcResult<void>> =>
    invoke(IPC.LOCAL_RENAME, from, to)
}

/** 通用系统对话框：只返回用户选的路径，不改任何设置 */
export const dialogApi = {
  /** 选一个本机目录；取消返回 null。defaultPath 不存在时回退到上次选过的目录 */
  pickDir: (opts?: PickDirOptions): Promise<IpcResult<string | null>> =>
    invoke(IPC.DIALOG_PICK_DIR, opts)
}


export const logsApi = {
  list: (): Promise<IpcResult<SessionLogFile[]>> => invoke(IPC.LOG_LIST),
  read: (path: string): Promise<IpcResult<string>> => invoke(IPC.LOG_READ, path),
  openIndex: (path: string): Promise<IpcResult<SessionLogSession>> =>
    invoke(IPC.LOG_OPEN_INDEX, path),
  replayMode: (): Promise<IpcResult<'legacy' | 'indexed'>> => invoke(IPC.LOG_REPLAY_MODE),
  readIndex: (request: SessionLogReadRequest): Promise<IpcResult<SessionLogChunk>> =>
    invoke(IPC.LOG_READ_INDEX, request),
  closeIndex: (handleId: string): Promise<IpcResult<void>> =>
    invoke(IPC.LOG_CLOSE_INDEX, handleId),
  remove: (path: string): Promise<IpcResult<void>> => invoke(IPC.LOG_DELETE, path),
  exportOne: (path: string): Promise<IpcResult<{ canceled: boolean; path?: string }>> =>
    invoke(IPC.LOG_EXPORT, path),
  openDir: (): Promise<IpcResult<void>> => invoke(IPC.LOG_OPEN_DIR)
}


export const zmodemApi = {
  /** 答复主进程的接管请求；skipExisting 只对接收方向有意义 */
  confirm: (
    requestId: string,
    accepted: boolean,
    skipExisting?: boolean
  ): Promise<IpcResult<void>> => invoke(IPC.ZM_CONFIRM, requestId, accepted, skipExisting),
  /** 传输中重新选择接收目录 */
  chooseDir: (
    sessionId: string
  ): Promise<IpcResult<{ canceled: boolean; dir?: string }>> =>
    invoke(IPC.ZM_CHOOSE_DIR, sessionId),
  /** 用户主动中断（进度面板 / Esc / Ctrl-C） */
  abort: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.ZM_ABORT, sessionId),
  /** 切回标签时取一次当前状态快照 */
  state: (sessionId: string): Promise<IpcResult<ZmodemStateEvent | null>> =>
    invoke(IPC.ZM_STATE, sessionId)
}


export const trzszApi = {
  /**
   * 主动上传。
   *
   * paths 省略 = 由主进程弹原生文件对话框；传了就是拖进来的真实路径
   * （渲染层用 webUtils.getPathForFile(file) 取，Electron 32+ 起 File.path 已移除）。
   */
  upload: (sessionId: string, paths?: string[]): Promise<IpcResult<void>> =>
    invoke(IPC.TRZSZ_UPLOAD, sessionId, paths),
  cancel: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.TRZSZ_CANCEL, sessionId)
}

/**
 * 传输记录（历史账本）。
 *
 * 主进程是唯一写者：SFTP 与 trzsz 在引擎里直接落盘，只有 ZMODEM
 * 跑在渲染进程、经 upsert 回报。面板只读 list，变更靠 on.recordChanged 通知。
 */

export const transferApi = {
  list: (): Promise<IpcResult<TransferRecord[]>> => invoke(IPC.TRANSFER_RECORD_LIST),
  /** 渲染层回报一条记录（ZMODEM 用） */
  upsert: (record: TransferRecord): Promise<IpcResult<void>> =>
    invoke(IPC.TRANSFER_RECORD_UPSERT, record),
  /** 旧记录被重试：写 retriedBy 指针，不删旧行 */
  markRetried: (oldId: string, newId: string): Promise<IpcResult<void>> =>
    invoke(IPC.TRANSFER_RECORD_RETRIED, oldId, newId),
  stats: (): Promise<IpcResult<{ total: number; withDetail: number }>> =>
    invoke(IPC.TRANSFER_RECORD_STATS),
  sweep: (): Promise<IpcResult<number>> => invoke(IPC.TRANSFER_RECORD_SWEEP),
  /** 在系统文件管理器中定位文件（不存在会明确报错，不是静默无反应） */
  reveal: (path: string): Promise<IpcResult<void>> => invoke(IPC.TRANSFER_REVEAL, path),
  openDir: (path: string): Promise<IpcResult<void>> => invoke(IPC.TRANSFER_OPEN_DIR, path)
}

