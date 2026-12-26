import type { Client, SFTPWrapper } from 'ssh2'
import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename } from 'node:path'
import type { SftpDownloadOptions } from '@shared/ipcContract/types'
import type {
  RemoteFile,
  RemoteText,
  RemoteTextStreamChunk,
  RemoteTextStreamStart,
  RemoteWriteOptions,
  SftpBackendMode,
  SftpModeEvent,
  TextEncoding,
  UploadScanItem
} from '@shared/types'
import { sessionManager } from './sessionManager'
import { safeRelativeSegments, shellDownloadFile } from './shellFs'
import { SftpChannelPool } from './sftp/channelPool'
import {
  bootstrapSession,
  chmodRemote,
  getHome,
  listDir,
  listManyDirs,
  mkdirRemote,
  prewarmSession,
  removeRemote,
  renameRemote,
  scanLocalFolders,
  statRemote
} from './sftp/dirOps'
import { downloadFileChunked, transferDownload } from './sftp/downloadOps'
import { isSftpSubsystemUnavailableError } from './sftp/errors'
import { transferDownloadDir, transferUploadDir } from './sftp/folderTransferOps'
import { GzipSessionTracker } from './sftp/gzipTextSession'
import { normalizeDisplayDir } from './shellFs/pathSafety'
import { joinRemote, resumeFileName, shouldKeepUploadRoot, uniqueLocalPath } from './sftp/pathHelpers'
import { RemoteReadController } from './sftp/remoteReadOps'
import { writeRemoteText } from './sftp/remoteWriteOps'
import { pStat } from './sftp/sftpPrimitives'
import {
  shellKindOf,
  transferDownloadShell,
  transferDownloadShellDir,
  transferUploadShell,
  transferUploadShellDir
} from './sftp/shellTransferOps'
import { TransferQueue } from './sftp/transferQueue'
import type {
  ProgressHandler,
  SftpBackendContext,
  SftpManagerOptions,
  TransferControl
} from './sftp/types'
import { transferUpload } from './sftp/uploadOps'

export { uniqueLocalPath, shouldKeepUploadRoot, isSftpSubsystemUnavailableError }

/**
 * SFTP 文件管理 —— 在已建立的 SSH 会话上挂载 SFTP 子系统。
 * 薄门面编排通道池、传输队列、目录元数据与远端读写，保持全部对外导出不变。
 */
export class SftpManager {
  private readonly channelPool: SftpChannelPool
  private readonly transferQueue: TransferQueue
  private readonly gzipTracker: GzipSessionTracker
  private readonly reader: RemoteReadController
  private activeMetaOps = 0
  private readonly backendCtx: SftpBackendContext

  constructor(options: SftpManagerOptions = {}) {
    this.channelPool = new SftpChannelPool(sessionManager, (sessionId) => {
      this.reader.clearSession(sessionId)
    })
    this.transferQueue = new TransferQueue(sessionManager, (sessionId) =>
      this.channelPool.recoverChannel(sessionId)
    )
    this.gzipTracker = new GzipSessionTracker(sessionManager, options)
    this.backendCtx = {
      resolveBackend: (sessionId) => this.resolveBackend(sessionId),
      getSftp: (sessionId) => this.getSftp(sessionId),
      shellClient: (sessionId) => this.shellClient(sessionId),
      invalidate: (sessionId) => this.channelPool.clearSession(sessionId),
      getCachedHome: (sessionId) => this.channelPool.getCachedHome(sessionId),
      setCachedHome: (sessionId, abs) => this.channelPool.setCachedHome(sessionId, abs),
      beginMetaOp: () => {
        this.activeMetaOps += 1
      },
      endMetaOp: () => {
        this.activeMetaOps -= 1
      },
      hasActiveMetaOps: () => this.activeMetaOps > 0,
      stat: (sessionId, path) => this.stat(sessionId, path)
    }
    this.reader = new RemoteReadController(this.backendCtx, this.gzipTracker)
  }

  setProgressHandler(handler: ProgressHandler): void {
    this.transferQueue.setProgressHandler(handler)
  }

  setModeHandler(handler: (e: SftpModeEvent) => void): void {
    this.channelPool.setModeHandler(handler)
  }

  getMode(sessionId: string): SftpBackendMode | null {
    return this.channelPool.getMode(sessionId)
  }

  pauseTransfer(taskId: string): boolean {
    return this.transferQueue.pauseTransfer(taskId)
  }

  resumeTransfer(taskId: string): boolean {
    return this.transferQueue.resumeTransfer(taskId)
  }

  cancelTransfer(taskId: string): boolean {
    return this.transferQueue.cancelTransfer(taskId)
  }

  hasActiveReadStream(sessionId: string): boolean {
    return this.reader.hasActiveReadStream(sessionId)
  }

  hasActiveTransfers(): boolean {
    return this.transferQueue.hasActiveTransfers()
  }

  closeSession(sessionId: string): void {
    this.transferQueue.cancelSessionTransfers(sessionId)
    this.clearSession(sessionId)
  }

  clearSession(sessionId: string): void {
    this.channelPool.clearSession(sessionId)
  }

  resolveBackend(sessionId: string): Promise<SftpBackendMode> {
    return this.channelPool.resolveBackend(sessionId)
  }

  private getSftp(sessionId: string): Promise<SFTPWrapper> {
    return this.channelPool.getSftp(sessionId)
  }

  private shellClient(sessionId: string): Promise<Client> {
    return this.channelPool.shellClient(sessionId)
  }

  home(sessionId: string): Promise<string> {
    return getHome(this.backendCtx, sessionId)
  }

  prewarm(sessionId: string): Promise<void> {
    return prewarmSession(this.backendCtx, sessionId)
  }

  list(sessionId: string, dir: string): Promise<RemoteFile[]> {
    return listDir(this.backendCtx, sessionId, dir)
  }

  listMany(
    sessionId: string,
    dirs: string[]
  ): Promise<{ dirs: Record<string, RemoteFile[]>; errors: Record<string, string> }> {
    return listManyDirs(this.backendCtx, sessionId, dirs)
  }

  bootstrap(sessionId: string): Promise<{ home: string; files: RemoteFile[] }> {
    return bootstrapSession(this.backendCtx, sessionId)
  }

  mkdir(sessionId: string, path: string): Promise<void> {
    return mkdirRemote(this.backendCtx, sessionId, path)
  }

  remove(sessionId: string, path: string): Promise<void> {
    return removeRemote(this.backendCtx, sessionId, path)
  }

  rename(sessionId: string, from: string, to: string): Promise<void> {
    return renameRemote(this.backendCtx, sessionId, from, to)
  }

  chmod(sessionId: string, path: string, mode: number): Promise<void> {
    return chmodRemote(this.backendCtx, sessionId, path, mode)
  }

  beginReadText(sessionId: string, path: string): Promise<RemoteTextStreamStart> {
    return this.reader.beginReadText(sessionId, path)
  }

  readNextText(streamId: string): Promise<RemoteTextStreamChunk> {
    return this.reader.readNextText(streamId)
  }

  cancelReadText(streamId: string): void {
    this.reader.cancelReadText(streamId)
  }

  readText(sessionId: string, path: string): Promise<RemoteText> {
    return this.reader.readText(sessionId, path)
  }

  writeText(
    sessionId: string,
    path: string,
    content: string,
    encoding: TextEncoding = 'utf-8',
    options?: RemoteWriteOptions
  ): Promise<void> {
    return writeRemoteText(this.backendCtx, sessionId, path, content, encoding, options)
  }

  upload(
    sessionId: string,
    localPaths: string[],
    remoteDir: string,
    options: { keepRoot?: boolean; force?: boolean } = {}
  ): string[] {
    const targetDir = normalizeDisplayDir(remoteDir)
    const keepRoot = options.keepRoot === true
    const force = options.force === true
    const taskIds: string[] = []
    for (const localPath of localPaths) {
      const taskId = randomUUID()
      taskIds.push(taskId)
      const effectiveKeepRoot = shouldKeepUploadRoot(localPath, targetDir, keepRoot)
      const remotePath = joinRemote(targetDir, basename(localPath))
      this.transferQueue.enqueue(
        async (ctl, hooks) => {
          if ((await this.resolveBackend(sessionId)) === 'shell') {
            const client = await this.shellClient(sessionId)
            const st = await fs.stat(localPath).catch(() => null)
            if (st?.isDirectory()) {
              await transferUploadShellDir(client, ctl, taskId, (e) => this.transferQueue.emit(e))
            } else {
              await transferUploadShell(client, ctl, taskId, (e) => this.transferQueue.emit(e))
            }
            return
          }
          const sftp = await this.getSftp(sessionId)
          const st = await fs.stat(localPath).catch(() => null)
          if (st?.isDirectory()) {
            const client = sessionManager.getClient?.(sessionId) ?? undefined
            await transferUploadDir(sftp, ctl, taskId, (e) => this.transferQueue.emit(e), hooks, client)
          } else {
            await transferUpload(sftp, ctl, taskId, (e) => this.transferQueue.emit(e), hooks)
          }
        },
        sessionId,
        taskId,
        'upload',
        localPath,
        remotePath,
        effectiveKeepRoot,
        force,
        targetDir
      )
    }
    return taskIds
  }

  scanFolders(
    localPaths: string[]
  ): Promise<{ totalFiles: number; totalBytes: number; items: UploadScanItem[] }> {
    return scanLocalFolders(localPaths)
  }

  download(
    sessionId: string,
    remotePaths: string[],
    localDir: string,
    options?: SftpDownloadOptions
  ): string[] {
    const resume = options?.resume === true
    const original = options?.resumeLocalPath === undefined
      ? undefined
      : resumeFileName(localDir, options.resumeLocalPath)
    const taskIds: string[] = []
    const allocated = this.transferQueue.activeDownloadTargets
    for (const remotePath of remotePaths) {
      const taskId = randomUUID()
      taskIds.push(taskId)
      const safeName = safeRelativeSegments(basename(remotePath)).pop() || 'download'
      const name = resume && remotePaths.length === 1 && original ? original : safeName
      const localPath = uniqueLocalPath(localDir, name, allocated, resume)
      this.transferQueue.enqueue(
        async (ctl, hooks) => {
          if ((await this.resolveBackend(sessionId)) === 'shell') {
            const client = await this.shellClient(sessionId)
            const kind = await shellKindOf(client, remotePath)
            if (kind === 'directory') {
              await transferDownloadShellDir(client, ctl, taskId, (e) => this.transferQueue.emit(e))
            } else {
              await transferDownloadShell(client, ctl, taskId, (e) => this.transferQueue.emit(e))
            }
            return
          }
          const sftp = await this.getSftp(sessionId)
          const st = await pStat(sftp, remotePath).catch(() => null)
          if (st?.isDirectory()) {
            const client = sessionManager.getClient?.(sessionId) ?? undefined
            await transferDownloadDir(sftp, ctl, taskId, (e) => this.transferQueue.emit(e), hooks, client)
          } else {
            await transferDownload(sftp, ctl, taskId, (e) => this.transferQueue.emit(e), hooks)
          }
        },
        sessionId,
        taskId,
        'download',
        localPath,
        remotePath
      )
    }
    return taskIds
  }

  async downloadOneForOpen(
    sessionId: string,
    remotePath: string,
    localPath: string
  ): Promise<void> {
    if ((await this.resolveBackend(sessionId)) === 'shell') {
      const client = await this.shellClient(sessionId)
      await shellDownloadFile(client, remotePath, localPath, {
        isPaused: () => false,
        isCancelled: () => false,
        waitIfPaused: () => Promise.resolve(),
        onProgress: () => undefined
      })
      return
    }
    const sftp = await this.getSftp(sessionId)
    const ctl: TransferControl = {
      sessionId,
      direction: 'download',
      localPath,
      remotePath,
      transferred: 0,
      total: 0,
      unit: 'bytes',
      paused: false,
      cancelled: false,
      halt: false,
      keepRoot: false,
      holding: false,
      force: true,
      waiters: []
    }
    await downloadFileChunked(sftp, ctl, remotePath, localPath, () => undefined)
  }

  async stat(
    sessionId: string,
    path: string
  ): Promise<{ size: number; mtime: number; isDirectory: boolean }> {
    return statRemote(this.backendCtx, sessionId, path)
  }

  async readRange(
    sessionId: string,
    path: string,
    offset: number,
    length: number
  ): Promise<{
    content: string
    encoding: TextEncoding
    offset: number
    size: number
    mtime: number
  }> {
    return this.reader.readRange(sessionId, path, offset, length)
  }
}

export const sftpManager = new SftpManager()
