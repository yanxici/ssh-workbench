import type { Client } from 'ssh2'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import type { TransferProgressEvent } from '@shared/types'
import { execCollect } from '../exec'
import {
  shQuote,
  shellDownloadFile,
  shellMkdir,
  shellUploadFile,
  shellWalkRemote
} from '../shellFs'
import type { ShellTransferHooks } from '../shellFs'
import { DOWNLOAD_FILE_LIMIT, MAX_WALK_DEPTH, UPLOAD_FILE_LIMIT } from './constants'
import {
  TransferAbortedError,
  TransferCancelledError,
  TransferPartialError,
  isRetryable
} from './errors'
import { walkLocalTree } from './folderTransferOps'
import { createDownloadAllocator, joinRemote, remoteDirname } from './pathHelpers'
import { tryFolderTar } from './tarStream'
import { checkpoint, commitTransfer, eventOf, makeReporter } from './transferHelpers'
import type { TransferControl } from './types'

/** 探远端路径类型：shell 通道没有 lstat，只能用 test 内建询问 */
export async function shellKindOf(
  client: Client,
  remotePath: string
): Promise<'file' | 'directory' | 'missing'> {
  const quoted = shQuote(remotePath)
  const command =
    '[ -d ' +
    quoted +
    ' ] && echo __SWB_DIR__ || { [ -e ' +
    quoted +
    ' ] && echo __SWB_FILE__ || echo __SWB_NONE__; }'
  const probe = await execCollect(client, command, 15000)
  if (probe.status !== 'done' || probe.exitCode !== 0) return 'missing'
  const text = probe.stdout.trim()
  if (text.includes('__SWB_DIR__')) return 'directory'
  if (text.includes('__SWB_FILE__')) return 'file'
  return 'missing'
}

/** 把 TransferControl 桥接成 shellFs 的传输钩子 */
export function bridgeShellHooks(
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void,
  reportBytes: boolean
): ShellTransferHooks {
  const reporter = makeReporter(ctl, taskId, emit)
  let announced = false
  return {
    commit: (rename) => commitTransfer(ctl, rename),
    isPaused: () => ctl.paused,
    isCancelled: () => ctl.cancelled,
    waitIfPaused: async () => {
      for (;;) {
        if (ctl.cancelled) return
        if (!ctl.paused) {
          if (ctl.holding || !ctl.acquire) return
          await ctl.acquire()
          continue
        }
        ctl.release?.()
        await new Promise<void>((resolve) => ctl.waiters.push(resolve))
      }
    },
    onProgress: (transferred, total) => {
      if (!reportBytes) return
      ctl.transferred = transferred
      if (total > 0) ctl.total = total
      const force = !announced && ctl.total > 0
      if (force) announced = true
      reporter.report(force)
    },
    registerStream: (ctrl) => {
      ctl.abortStream = ctrl.abort
    }
  }
}

/** 单文件上传（shell 后端） */
export async function transferUploadShell(
  client: Client,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void
): Promise<void> {
  await checkpoint(ctl)
  ctl.unit = 'bytes'
  ctl.transferred = 0
  ctl.total = 0
  try {
    await shellUploadFile(
      client,
      ctl.localPath,
      ctl.remotePath,
      bridgeShellHooks(ctl, taskId, emit, true)
    )
  } catch (err) {
    if (ctl.cancelled) throw new TransferCancelledError()
    throw err
  }
  if (ctl.total <= 0) ctl.total = ctl.transferred
}

/** 单文件下载（shell 后端） */
export async function transferDownloadShell(
  client: Client,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void
): Promise<void> {
  await checkpoint(ctl)
  ctl.unit = 'bytes'
  ctl.transferred = 0
  ctl.total = 0
  try {
    await shellDownloadFile(
      client,
      ctl.remotePath,
      ctl.localPath,
      bridgeShellHooks(ctl, taskId, emit, true)
    )
  } catch (err) {
    if (ctl.cancelled) throw new TransferCancelledError()
    throw err
  }
  if (ctl.total <= 0) ctl.total = ctl.transferred
}

/** 上传目录（shell 后端）：进度按「已完成文件数 / 总文件数」 */
export async function transferUploadShellDir(
  client: Client,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void
): Promise<void> {
  const localDir = ctl.localPath
  const remoteDir = ctl.keepRoot
    ? ctl.remotePath
    : ctl.remoteDir ?? remoteDirname(ctl.remotePath)
  const tree = await walkLocalTree(localDir, UPLOAD_FILE_LIMIT)
  const { files, dirs, links, truncated } = tree
  if (await tryFolderTar(client, ctl, taskId, emit, { remoteDir, tree })) return

  await checkpoint(ctl)
  if (ctl.keepRoot || (files.length === 0 && dirs.length === 0)) {
    await shellMkdir(client, remoteDir, true)
  }
  for (const d of dirs) {
    await checkpoint(ctl)
    await shellMkdir(client, joinRemote(remoteDir, d), true)
  }

  ctl.unit = 'files'
  ctl.total = files.length
  ctl.transferred = 0
  emit(eventOf(ctl, taskId, 'running'))

  let done = 0
  let lastDir = ''
  const failed: Array<{ path: string; message: string }> = []
  for (const f of files) {
    await checkpoint(ctl)
    const target = joinRemote(remoteDir, f.rel)
    const targetDir = target.slice(0, target.lastIndexOf('/')) || '/'
    if (targetDir !== lastDir) {
      await shellMkdir(client, targetDir, true)
      lastDir = targetDir
    }
    try {
      await shellUploadFile(client, f.full, target, bridgeShellHooks(ctl, taskId, emit, false))
    } catch (err) {
      if (ctl.cancelled) throw new TransferCancelledError()
      if (err instanceof TransferCancelledError || err instanceof TransferAbortedError) throw err
      if (isRetryable(err)) throw err
      failed.push({ path: f.rel, message: err instanceof Error ? err.message : String(err) })
    }
    done += 1
    ctl.transferred = done
    emit(eventOf(ctl, taskId, 'running'))
  }
  ctl.transferred = ctl.total

  const notes: string[] = []
  if (failed.length > 0) {
    const sample = failed
      .slice(0, 3)
      .map((x) => `${x.path}（${x.message}）`)
      .join('；')
    notes.push(`${failed.length} 个文件失败（例如 ${sample}）`)
  } else if (ctl.total === 0) {
    notes.push('该文件夹里没有文件，已创建目录结构')
  }
  if (links.length > 0) {
    notes.push(`跳过 ${links.length} 个符号链接/目录联接（例如 ${links.slice(0, 2).join('、')}）`)
  }
  notes.push('兼容模式下不判断远端是否已是最新，已全部重传')
  if (truncated) {
    notes.push(`文件数超过 ${UPLOAD_FILE_LIMIT} 上限，已只上传前 ${UPLOAD_FILE_LIMIT} 个`)
  }
  if (failed.length > 0) throw new TransferPartialError(failed, notes.join('；'))
  await checkpoint(ctl)
  ctl.note = notes.join('；')
  emit(eventOf(ctl, taskId, 'running', { note: ctl.note }))
}

/** 下载目录（shell 后端）：进度按「已完成文件数 / 总文件数」 */
export async function transferDownloadShellDir(
  client: Client,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void
): Promise<void> {
  if (await tryFolderTar(client, ctl, taskId, emit)) return
  const remoteDir = ctl.remotePath
  const localDir = ctl.localPath
  const allocate = createDownloadAllocator(localDir)
  const entries = await shellWalkRemote(client, remoteDir, DOWNLOAD_FILE_LIMIT, MAX_WALK_DEPTH)
  const dirs = entries.filter((e) => e.isDir)
  const files = entries.filter((e) => !e.isDir)
  const truncated = entries.length >= DOWNLOAD_FILE_LIMIT

  ctl.unit = 'files'
  ctl.total = files.length
  ctl.transferred = 0
  emit(eventOf(ctl, taskId, 'running'))

  await checkpoint(ctl)
  await fs.mkdir(localDir, { recursive: true })
  for (const d of dirs) {
    await checkpoint(ctl)
    await fs.mkdir(allocate(d.relPath), { recursive: true })
  }

  let done = 0
  const failed: Array<{ path: string; message: string }> = []
  for (const f of files) {
    await checkpoint(ctl)
    const target = allocate(f.relPath)
    await fs.mkdir(dirname(target), { recursive: true })
    try {
      await shellDownloadFile(
        client,
        f.remotePath,
        target,
        bridgeShellHooks(ctl, taskId, emit, false)
      )
    } catch (err) {
      if (ctl.cancelled) throw new TransferCancelledError()
      if (err instanceof TransferCancelledError || err instanceof TransferAbortedError) throw err
      if (isRetryable(err)) throw err
      failed.push({ path: f.relPath, message: err instanceof Error ? err.message : String(err) })
    }
    done += 1
    ctl.transferred = done
    emit(eventOf(ctl, taskId, 'running'))
  }
  ctl.transferred = ctl.total

  const notes: string[] = []
  if (failed.length > 0) {
    const sample = failed
      .slice(0, 3)
      .map((x) => `${x.path}（${x.message}）`)
      .join('；')
    notes.push(`${failed.length} 个文件失败（例如 ${sample}）`)
  } else if (ctl.total === 0) {
    notes.push('该文件夹里没有文件，已创建目录结构')
  }
  if (truncated) {
    notes.push(`文件数超过 ${DOWNLOAD_FILE_LIMIT} 上限，已只下载前 ${DOWNLOAD_FILE_LIMIT} 个`)
  }
  if (failed.length > 0) throw new TransferPartialError(failed, notes.join('；'))
  await checkpoint(ctl)
  if (notes.length > 0) {
    ctl.note = notes.join('；')
    emit(eventOf(ctl, taskId, 'running', { note: ctl.note }))
  }
}
