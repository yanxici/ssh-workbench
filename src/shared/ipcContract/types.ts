/**
 * IPC ?????????/?????
 */
import type {
  RemoteFile,
  TunnelConfig,
  TunnelRuntimeInfo
} from '../types'
/* ------------------------------------------------------------------ *
 *  复用的小结构
 * ------------------------------------------------------------------ */

export interface SessionOpenInput {
  sessionId: string
  connectionId: string
  cols: number
  rows: number
}

export interface SessionOpenShellInput extends SessionOpenInput {
  hostSessionId: string
}

export interface SessionExportBufferInput {
  suggestedName: string
  content: string
}

export type CanceledResult = { canceled: true }
export type SavedFileResult = { canceled: false; path: string; bytes: number }
export type SessionExportBufferResult = CanceledResult | SavedFileResult

export interface PickPrivateKeyResult {
  canceled: boolean
  path?: string
  type?: string
  encrypted?: boolean
}

export interface ImportPickResult {
  canceled: boolean
  path?: string
  encrypted?: boolean
}

export interface ExtImportPickResult {
  canceled: boolean
  paths?: string[]
  root?: string
  defaultPath?: string
}

export interface SftpListManyResult {
  dirs: Record<string, RemoteFile[]>
  errors: Record<string, string>
}

export interface SftpBootstrapResult {
  home: string
  files: RemoteFile[]
}

export interface SftpUploadOptions {
  keepRoot?: boolean
  force?: boolean
}

export interface SftpDownloadOptions {
  /** 从传输记录手动重试时置 true：允许复用同目标遗留的 .part 断点续传 */
  resume?: boolean
  /** 重试时的原目标本地路径（须位于 localDir 内且正式文件尚不存在） */
  resumeLocalPath?: string
}

export interface SftpDialogResult {
  canceled: boolean
  count: number
}

export interface DownloadDirResult {
  canceled: boolean
  dir: string
}

/** 通用选目录入参：都可省略；defaultPath 失效时主进程回退到上次选过的目录 */
export interface PickDirOptions {
  title?: string
  defaultPath?: string
}

export interface TransferRecordStats {
  total: number
  withDetail: number
}

export interface ZmChooseDirResult {
  canceled: boolean
  dir?: string
}

export interface TunnelQuickStartInput {
  targetHost: string
  targetPort: number
  process?: string
}

export interface TunnelPromoteResult {
  config: TunnelConfig
  runtime: TunnelRuntimeInfo
}

export interface BackupRestoreResult {
  restored: number
  failed: Array<{ path: string; error: string }>
}

export interface UpdateInstallOptions {
  later?: boolean
}

export interface NotifyClickEvent {
  sessionId: string
}
