import type {
  ErrorEntry,
  ErrorLogStats,
  LocalFile,
  RemoteFile,
  RemoteText,
  RemoteTextRange,
  RemoteTextStreamChunk,
  RemoteTextStreamStart,
  RemoteWriteOptions,
  RuntimeLogSnapshot,
  NativeEditorSearchResult,
  SessionLogFile,
  SessionLogChunk,
  SessionLogReadRequest,
  SessionLogSession,
  SftpBackendMode,
  TextEncoding,
  TransferRecord,
  UploadScanResult,
  ZmodemStateEvent
} from '../types'
import type {
  SessionExportBufferResult,
  SftpListManyResult,
  SftpBootstrapResult,
  SftpUploadOptions,
  SftpDownloadOptions,
  SftpDialogResult,
  DownloadDirResult,
  PickDirOptions,
  TransferRecordStats,
  ZmChooseDirResult
} from './types'

export interface IpcInvokeFilesContract {
  /* SFTP */
  'sftp:list': { args: [string, string]; result: RemoteFile[] }
  'sftp:list-many': { args: [string, string[]]; result: SftpListManyResult }
  'sftp:bootstrap': { args: [string]; result: SftpBootstrapResult }
  'sftp:home': { args: [string]; result: string }
  'sftp:mkdir': { args: [string, string]; result: void }
  'sftp:delete': { args: [string, string]; result: void }
  'sftp:rename': { args: [string, string, string]; result: void }
  'sftp:chmod': { args: [string, string, number]; result: void }
  'sftp:read': { args: [string, string]; result: RemoteText }
  'sftp:read-begin': { args: [string, string]; result: RemoteTextStreamStart }
  'sftp:read-next': { args: [string]; result: RemoteTextStreamChunk }
  'sftp:read-cancel': { args: [string]; result: void }
  'sftp:write': {
    args: [string, string, string, TextEncoding?, RemoteWriteOptions?]
    result: void
  }
  'sftp:upload': { args: [string, string[], string, SftpUploadOptions?]; result: string[] }
  'sftp:download': { args: [string, string[], string, SftpDownloadOptions?]; result: string[] }
  'sftp:upload-dialog': { args: [string, string, boolean?]; result: SftpDialogResult }
  'sftp:upload-folder-dialog': {
    args: [string, string, boolean?, boolean?]
    result: SftpDialogResult
  }
  'sftp:scan-folders': { args: [string[]]; result: UploadScanResult }
  'sftp:download-dialog': { args: [string, string[]]; result: SftpDialogResult }
  'sftp:downloads-dir': { args: []; result: string }
  'sftp:pick-download-dir': { args: []; result: DownloadDirResult }
  'sftp:transfer-pause': { args: [string]; result: boolean }
  'sftp:transfer-resume': { args: [string]; result: boolean }
  'sftp:transfer-cancel': { args: [string]; result: boolean }
  'sftp:open-local': { args: [string, string]; result: void }
  'sftp:stat': {
    args: [string, string]
    result: { size: number; mtime: number; isDirectory: boolean }
  }
  'sftp:read-range': { args: [string, string, number, number]; result: RemoteTextRange }
  'sftp:mode': { args: [string]; result: SftpBackendMode }

  'editor:search-native': {
    args: [string, string | null, string, boolean, number]
    result: NativeEditorSearchResult
  }
  'editor:search-evict': { args: [string]; result: void }

  /* 传输记录 */
  'transfer:record-list': { args: []; result: TransferRecord[] }
  'transfer:record-upsert': { args: [TransferRecord]; result: void }
  'transfer:record-retried': { args: [string, string]; result: void }
  'transfer:record-stats': { args: []; result: TransferRecordStats }
  'transfer:record-sweep': { args: []; result: number }
  'transfer:reveal': { args: [string]; result: void }
  'transfer:open-dir': { args: [string]; result: void }

  /* ZMODEM */
  'zm:confirm': { args: [string, boolean, boolean?]; result: void }
  'zm:choose-dir': { args: [string]; result: ZmChooseDirResult }
  'zm:abort': { args: [string]; result: void }
  'zm:state': { args: [string]; result: ZmodemStateEvent | null }

  /* trzsz */
  'trzsz:upload': { args: [string, string[]?]; result: void }
  'trzsz:cancel': { args: [string]; result: void }

  /* 本地文件系统 */
  'local:home': { args: []; result: string }
  'local:drives': { args: []; result: string[] }
  'local:list': { args: [string]; result: LocalFile[] }
  'local:mkdir': { args: [string, string]; result: void }
  'local:delete': { args: [string[]]; result: void }
  'local:rename': { args: [string, string]; result: void }

  /* 通用系统对话框（只读，取消返回 null） */
  'dialog:pick-dir': { args: [PickDirOptions?]; result: string | null }

  /* 会话日志 / 错误日志 */
  'log:list': { args: []; result: SessionLogFile[] }
  'log:read': { args: [string]; result: string }
  'log:open-index': { args: [string]; result: SessionLogSession }
  'log:replay-mode': { args: []; result: 'legacy' | 'indexed' }
  'log:read-index': { args: [SessionLogReadRequest]; result: SessionLogChunk }
  'log:close-index': { args: [string]; result: void }
  'log:delete': { args: [string]; result: void }
  'log:export': { args: [string]; result: { canceled: boolean; path?: string } }
  'log:open-dir': { args: []; result: void }
  'err:list': { args: []; result: ErrorEntry[] }
  'err:stats': { args: []; result: ErrorLogStats }
  'err:clear': { args: []; result: void }
  'err:delete': { args: [string]; result: void }
  'err:export': { args: []; result: SessionExportBufferResult }
  'err:runtime-read': { args: []; result: RuntimeLogSnapshot }
  'err:runtime-clear': { args: []; result: void }
  'err:report': {
    args: [{ source: string; title: string; detail?: string }]
    result: ErrorEntry | null
  }

}
