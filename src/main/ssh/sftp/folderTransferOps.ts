import type { Client, SFTPWrapper } from 'ssh2'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { TransferProgressEvent } from '@shared/types'
import { DOWNLOAD_FILE_LIMIT, MAX_WALK_DEPTH, UPLOAD_FILE_LIMIT } from './constants'
import { downloadFileChunked } from './downloadOps'
import {
  TransferAbortedError,
  TransferCancelledError,
  TransferPartialError,
  isExistsEntry,
  isMissingEntry,
  isRetryable
} from './errors'
import { createDownloadAllocator, joinRemote, remoteDirname } from './pathHelpers'
import { pMkdir, pReaddir, pStat } from './sftpPrimitives'
import { tryFolderTar } from './tarStream'
import { checkpoint, eventOf, isUpToDate } from './transferHelpers'
import type { ResumeHooks, TransferControl } from './types'
import { uploadFileChunked } from './uploadOps'

export interface LocalTree {
  files: Array<{ rel: string; full: string }>
  /** 相对路径的目录清单（含空目录，顺序为父目录在前） */
  dirs: string[]
  /** 被跳过的符号链接 / junction（相对路径） */
  links: string[]
  /** 是否因命中 limit 提前结束（调用方必须据此提示用户，不能静默漏传） */
  truncated: boolean
}

/**
 * 遍历本地目录，同时收齐「文件、目录（含空目录）、被跳过的链接」。
 */
export async function walkLocalTree(root: string, limit?: number): Promise<LocalTree> {
  const files: LocalTree['files'] = []
  const dirs: string[] = []
  const links: string[] = []
  const stack: Array<{ dir: string; rel: string }> = [{ dir: root, rel: '' }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!current) break
    const entries = await fs.readdir(current.dir, { withFileTypes: true })
    for (const e of entries) {
      const full = join(current.dir, e.name)
      const rel = current.rel ? `${current.rel}/${e.name}` : e.name
      if (e.isSymbolicLink()) {
        links.push(rel)
        continue
      }
      if (e.isDirectory()) {
        dirs.push(rel)
        stack.push({ dir: full, rel })
      } else {
        files.push({ rel, full })
        if (limit !== undefined && files.length >= limit) {
          return { files, dirs, links, truncated: true }
        }
      }
    }
  }
  return { files, dirs, links, truncated: false }
}

export interface RemoteTree {
  files: Array<{ rel: string; full: string }>
  dirs: Array<{ rel: string; full: string }>
  /** 被跳过的符号链接（相对路径），用于在收尾时如实告知用户 */
  links: string[]
  /** 是否命中文件数上限（数字是下限，UI 应说「至少 N 个」） */
  truncated: boolean
}

export async function walkRemote(
  sftp: SFTPWrapper,
  root: string,
  limit?: number
): Promise<RemoteTree> {
  const files: RemoteTree['files'] = []
  const dirs: RemoteTree['dirs'] = []
  const links: string[] = []
  const visited = new Set<string>()
  const stack: Array<{ dir: string; rel: string; depth: number }> = [
    { dir: root, rel: '', depth: 0 }
  ]
  for (;;) {
    const current = stack.pop()
    if (!current) break
    if (current.depth > MAX_WALK_DEPTH) {
      throw new Error(
        `目录层级超过 ${MAX_WALK_DEPTH} 层，疑似存在目录环，已中止下载（已扫描 ${
          files.length
        } 个文件）`
      )
    }
    if (visited.has(current.dir)) continue
    visited.add(current.dir)
    const entries = await pReaddir(sftp, current.dir)
    for (const e of entries) {
      const full = joinRemote(current.dir, e.filename)
      const rel = current.rel ? `${current.rel}/${e.filename}` : e.filename
      if (e.attrs.isSymbolicLink()) {
        links.push(rel)
        continue
      }
      if (e.attrs.isDirectory()) {
        dirs.push({ rel, full })
        stack.push({ dir: full, rel, depth: current.depth + 1 })
      } else {
        files.push({ rel, full })
        if (limit !== undefined && files.length >= limit) {
          return { files, dirs, links, truncated: true }
        }
      }
    }
  }
  return { files, dirs, links, truncated: false }
}

/** 远端逐级创建目录（已存在的层级忽略，ensured 缓存本次任务内已确认存在的目录） */
export async function ensureRemoteDir(
  sftp: SFTPWrapper,
  dirPath: string,
  ensured?: Set<string>
): Promise<void> {
  if (ensured?.has(dirPath)) return
  const parts = dirPath.split('/').filter(Boolean)
  let current = dirPath.startsWith('/') ? '' : '.'
  for (const part of parts) {
    current = `${current}/${part}`
    if (ensured?.has(current)) continue
    try {
      await pStat(sftp, current)
      ensured?.add(current)
      continue
    } catch (err) {
      if (!isMissingEntry(err)) throw err
    }
    await pMkdir(sftp, current).catch((err: unknown) => {
      if (!isExistsEntry(err)) throw err
    })
    ensured?.add(current)
  }
  ensured?.add(dirPath)
}

/** 上传目录：进度按「已完成文件数 / 总文件数」，每个文件内部同样可分块暂停/取消 */
export async function transferUploadDir(
  sftp: SFTPWrapper,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void,
  hooks?: ResumeHooks,
  client?: Client
): Promise<void> {
  const localDir = ctl.localPath
  let chan = sftp
  const ensuredDirs = new Set<string>()
  const dirHooks: ResumeHooks | undefined = hooks
    ? {
        notify: hooks.notify,
        recover: async () => {
          chan = await hooks.recover()
          return chan
        }
      }
    : undefined
  const remoteDir = ctl.keepRoot
    ? ctl.remotePath
    : ctl.remoteDir ?? remoteDirname(ctl.remotePath)
  const tree = await walkLocalTree(localDir, UPLOAD_FILE_LIMIT)
  const { files, dirs, links, truncated } = tree
  if (client && ctl.force && files.length >= 4 &&
      await tryFolderTar(client, ctl, taskId, emit, { remoteDir, tree })) return
  await checkpoint(ctl)

  if (ctl.keepRoot || (files.length === 0 && dirs.length === 0)) {
    await ensureRemoteDir(chan, remoteDir, ensuredDirs)
  }

  for (const d of dirs) {
    await checkpoint(ctl)
    await ensureRemoteDir(chan, joinRemote(remoteDir, d), ensuredDirs)
  }

  ctl.unit = 'files'
  ctl.total = files.length
  ctl.transferred = 0
  emit(eventOf(ctl, taskId, 'running'))

  let done = 0
  let skipped = 0
  const failed: Array<{ path: string; message: string }> = []
  for (const f of files) {
    await checkpoint(ctl)
    const target = joinRemote(remoteDir, f.rel)
    const targetDir = target.slice(0, target.lastIndexOf('/')) || '/'
    await ensureRemoteDir(chan, targetDir, ensuredDirs)
    if (!ctl.force && (await isUpToDate(chan, f.full, target))) {
      skipped += 1
      done += 1
      ctl.transferred = done
      emit(eventOf(ctl, taskId, 'running'))
      continue
    }
    try {
      await uploadFileChunked(chan, ctl, f.full, target, () => undefined, dirHooks)
    } catch (err) {
      if (err instanceof TransferCancelledError || err instanceof TransferAbortedError) throw err
      if (isRetryable(err)) throw err
      failed.push({
        path: f.rel,
        message: err instanceof Error ? err.message : String(err)
      })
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
  if (skipped > 0) {
    notes.push(`跳过 ${skipped} 个未变化的文件（大小与修改时间都一致）`)
  }
  if (truncated) {
    notes.push(`文件数超过 ${UPLOAD_FILE_LIMIT} 上限，已只上传前 ${UPLOAD_FILE_LIMIT} 个`)
  }
  if (failed.length > 0) throw new TransferPartialError(failed, notes.join('；'))
  await checkpoint(ctl)
  if (notes.length > 0) {
    ctl.note = notes.join('；')
    emit(eventOf(ctl, taskId, 'running', { note: ctl.note }))
  }
}

/** 下载目录：进度按「已完成文件数 / 总文件数」 */
export async function transferDownloadDir(
  sftp: SFTPWrapper,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void,
  hooks?: ResumeHooks,
  client?: Client
): Promise<void> {
  if (client && await tryFolderTar(client, ctl, taskId, emit)) return
  const remoteDir = ctl.remotePath
  let chan = sftp
  const dirHooks: ResumeHooks | undefined = hooks
    ? {
        notify: hooks.notify,
        recover: async () => {
          chan = await hooks.recover()
          return chan
        }
      }
    : undefined
  const localDir = ctl.localPath
  const allocate = createDownloadAllocator(localDir)
  const { files, dirs, links, truncated } = await walkRemote(
    chan,
    remoteDir,
    DOWNLOAD_FILE_LIMIT
  )
  ctl.unit = 'files'
  ctl.total = files.length
  ctl.transferred = 0
  emit(eventOf(ctl, taskId, 'running'))

  await checkpoint(ctl)
  await fs.mkdir(localDir, { recursive: true })

  for (const d of dirs) {
    await checkpoint(ctl)
    await fs.mkdir(allocate(d.rel), { recursive: true })
  }

  let done = 0
  const failed: Array<{ path: string; message: string }> = []
  for (const f of files) {
    await checkpoint(ctl)
    const target = allocate(f.rel)
    try {
      await downloadFileChunked(chan, ctl, f.full, target, () => undefined, dirHooks)
    } catch (err) {
      if (err instanceof TransferCancelledError || err instanceof TransferAbortedError) throw err
      if (isRetryable(err)) throw err
      failed.push({
        path: f.rel,
        message: err instanceof Error ? err.message : String(err)
      })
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
    notes.push(`跳过 ${links.length} 个符号链接（例如 ${links.slice(0, 2).join('、')}）`)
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
