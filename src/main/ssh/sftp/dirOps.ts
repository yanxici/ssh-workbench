import type { SFTPWrapper } from 'ssh2'
import { promises as fs } from 'node:fs'
import { basename } from 'node:path'
import type { RemoteFile, UploadScanItem } from '@shared/types'
import { assertSafeReadPath } from '../../store/pathGuard'
import { walkSummary } from '../../native'
import {
  shellChmod,
  shellHome,
  shellList,
  shellListMany,
  shellMkdir,
  shellRemove,
  shellRename
} from '../shellFs'
import { LIST_MANY_CONCURRENCY, MAX_REMOVE_DEPTH, SCAN_FILE_LIMIT } from './constants'
import {
  isRemoteRoot,
  joinRemote,
  remoteBasename,
  remoteDirname,
  toRemoteFiles
} from './pathHelpers'
import {
  pChmod,
  pLstat,
  pMkdir,
  pReaddir,
  pRealpath,
  pRename,
  pStat,
  pUnlink
} from './sftpPrimitives'
import type { SftpBackendContext } from './types'

export async function getHome(ctx: SftpBackendContext, sessionId: string): Promise<string> {
  const cached = ctx.getCachedHome(sessionId)
  if (cached) return cached
  const mode = await ctx.resolveBackend(sessionId)
  let abs: string
  if (mode === 'shell') {
    // shell 通道没有 realpath：pwd 就是登录后的 home，语义等价
    abs = await shellHome(await ctx.shellClient(sessionId))
  } else {
    const sftp = await ctx.getSftp(sessionId)
    abs = await pRealpath(sftp, '.').catch((err: unknown) => {
      throw new Error(`无法获取远端主目录：${err instanceof Error ? err.message : String(err)}`)
    })
  }
  ctx.setCachedHome(sessionId, abs)
  return abs
}

/** 预挂载 SFTP 子系统并预热 home 缓存，失败静默 */
export async function prewarmSession(ctx: SftpBackendContext, sessionId: string): Promise<void> {
  try {
    await ctx.resolveBackend(sessionId)
    await getHome(ctx, sessionId)
  } catch {
    /* 预热失败不影响主流程，后续按需挂载即可 */
  }
}

export async function listDir(
  ctx: SftpBackendContext,
  sessionId: string,
  dir: string
): Promise<RemoteFile[]> {
  ctx.beginMetaOp()
  try {
    const mode = await ctx.resolveBackend(sessionId)
    if (mode === 'shell') {
      return shellList(await ctx.shellClient(sessionId), dir)
    }
    const sftp = await ctx.getSftp(sessionId)
    try {
      return toRemoteFiles(dir, await pReaddir(sftp, dir))
    } catch (err) {
      /*
       * 只有「通道本身坏了」才作废重挂：ssh2 的 SFTP 状态错误带数字 code（2=不存在、
       * 3=没权限），那是目录的问题，不能连带拆掉整条通道。
       */
      if (typeof (err as { code?: unknown }).code !== 'number') ctx.invalidate(sessionId)
      throw new Error(`读取目录失败：${err instanceof Error ? err.message : String(err)}`)
    }
  } finally {
    ctx.endMetaOp()
  }
}

export async function listManyDirs(
  ctx: SftpBackendContext,
  sessionId: string,
  dirs: string[]
): Promise<{ dirs: Record<string, RemoteFile[]>; errors: Record<string, string> }> {
  ctx.beginMetaOp()
  try {
    const mode = await ctx.resolveBackend(sessionId)
    if (mode === 'shell') {
      return shellListMany(await ctx.shellClient(sessionId), dirs)
    }
    const sftp = await ctx.getSftp(sessionId)
    const dirsOut: Record<string, RemoteFile[]> = {}
    const errors: Record<string, string> = {}
    const queue = [...new Set(dirs)]
    let channelBroken = false

    const worker = async (): Promise<void> => {
      for (;;) {
        const dir = queue.shift()
        if (dir === undefined) return
        try {
          dirsOut[dir] = toRemoteFiles(dir, await pReaddir(sftp, dir))
        } catch (err) {
          if (typeof (err as { code?: unknown }).code !== 'number') channelBroken = true
          errors[dir] = err instanceof Error ? err.message : String(err)
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(LIST_MANY_CONCURRENCY, queue.length) }, () => worker())
    )
    if (channelBroken) ctx.invalidate(sessionId)
    return { dirs: dirsOut, errors }
  } finally {
    ctx.endMetaOp()
  }
}

export async function bootstrapSession(
  ctx: SftpBackendContext,
  sessionId: string
): Promise<{ home: string; files: RemoteFile[] }> {
  const mode = await ctx.resolveBackend(sessionId)
  if (mode === 'shell') {
    const client = await ctx.shellClient(sessionId)
    const home = await getHome(ctx, sessionId)
    return { home, files: await shellList(client, home) }
  }
  const sftp = await ctx.getSftp(sessionId)
  const home = await getHome(ctx, sessionId)
  try {
    return { home, files: toRemoteFiles(home, await pReaddir(sftp, home)) }
  } catch (err) {
    throw new Error(`读取目录失败：${err instanceof Error ? err.message : String(err)}`)
  }
}

export async function mkdirRemote(
  ctx: SftpBackendContext,
  sessionId: string,
  path: string
): Promise<void> {
  const mode = await ctx.resolveBackend(sessionId)
  if (mode === 'shell') {
    await shellMkdir(await ctx.shellClient(sessionId), path, false)
    return
  }
  const sftp = await ctx.getSftp(sessionId)
  await pMkdir(sftp, path).catch((err: unknown) => {
    throw new Error(`创建目录失败：${err instanceof Error ? err.message : String(err)}`)
  })
}

/**
 * 递归删除（文件、目录或符号链接）：判型必须用 lstat，软链只 unlink 自身不跟随。
 */
async function removeRecursive(sftp: SFTPWrapper, path: string, depth = 0): Promise<void> {
  if (depth > MAX_REMOVE_DEPTH) {
    throw new Error(`目录层级超过 ${MAX_REMOVE_DEPTH} 层，疑似存在目录环，已中止删除`)
  }
  const st = await pLstat(sftp, path)
  if (st.isSymbolicLink()) {
    await pUnlink(sftp, path, false)
    return
  }
  if (st.isDirectory()) {
    const entries = await pReaddir(sftp, path)
    for (const e of entries) {
      await removeRecursive(sftp, joinRemote(path, e.filename), depth + 1)
    }
    await pUnlink(sftp, path, true)
  } else {
    await pUnlink(sftp, path, false)
  }
}

export async function removeRemote(
  ctx: SftpBackendContext,
  sessionId: string,
  path: string
): Promise<void> {
  if (isRemoteRoot(path)) throw new Error('不能删除远端根目录')
  const mode = await ctx.resolveBackend(sessionId)
  if (mode === 'shell') {
    await shellRemove(await ctx.shellClient(sessionId), path)
    return
  }
  const sftp = await ctx.getSftp(sessionId)
  await removeRecursive(sftp, path)
}

export async function renameRemote(
  ctx: SftpBackendContext,
  sessionId: string,
  from: string,
  to: string
): Promise<void> {
  const mode = await ctx.resolveBackend(sessionId)
  if (mode === 'shell') {
    await shellRename(await ctx.shellClient(sessionId), from, to)
    return
  }
  const sftp = await ctx.getSftp(sessionId)
  await pRename(sftp, from, to)
}

export async function chmodRemote(
  ctx: SftpBackendContext,
  sessionId: string,
  path: string,
  mode: number
): Promise<void> {
  const backend = await ctx.resolveBackend(sessionId)
  if (backend === 'shell') {
    await shellChmod(await ctx.shellClient(sessionId), path, mode)
    return
  }
  const sftp = await ctx.getSftp(sessionId)
  await pChmod(sftp, path, mode).catch((err: unknown) => {
    throw new Error(`修改权限失败：${err instanceof Error ? err.message : String(err)}`)
  })
}

/** 保存前冲突检测用的轻量 stat；统一返回毫秒 mtime */
export async function statRemote(
  ctx: SftpBackendContext,
  sessionId: string,
  path: string
): Promise<{ size: number; mtime: number; isDirectory: boolean }> {
  if ((await ctx.resolveBackend(sessionId)) === 'shell') {
    if (path === '/') return { size: 0, mtime: 0, isDirectory: true }
    const list = await shellList(await ctx.shellClient(sessionId), remoteDirname(path))
    const found = list.find((f) => f.name === remoteBasename(path))
    if (!found) throw new Error('远端文件不存在')
    return {
      size: found.size,
      mtime: found.mtime,
      isDirectory: found.type === 'directory'
    }
  }
  const sftp = await ctx.getSftp(sessionId)
  const st = await pStat(sftp, path)
  return {
    size: st.size,
    mtime: Math.round((st.mtime ?? 0) * 1000),
    isDirectory: st.isDirectory()
  }
}

/** 扫描待上传的本地目录：文件数 / 总字节数 / 一级条目 */
export async function scanLocalFolders(
  localPaths: string[]
): Promise<{ totalFiles: number; totalBytes: number; items: UploadScanItem[] }> {
  const items: UploadScanItem[] = []
  let totalFiles = 0
  let totalBytes = 0
  for (const p of localPaths) {
    const safe = assertSafeReadPath(p, '扫描待上传目录')
    const st = await fs.stat(safe).catch(() => null)
    if (!st) continue
    if (!st.isDirectory()) {
      items.push({ localPath: p, name: basename(p), isDir: false, files: 1, bytes: st.size })
      totalFiles += 1
      totalBytes += st.size
      continue
    }
    const summary = await walkSummary(safe, SCAN_FILE_LIMIT)
    items.push({
      localPath: p,
      name: basename(p),
      isDir: true,
      files: summary.files,
      bytes: summary.bytes,
      truncated: summary.truncated
    })
    totalFiles += summary.files
    totalBytes += summary.bytes
  }
  return { totalFiles, totalBytes, items }
}
