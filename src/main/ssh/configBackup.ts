import type { BackupDetail, BackupDiffResult, BackupFileEntry } from '@shared/types'
import { diffStats } from '../util/lineDiff'
import { lineDiff } from '../native'
import { backupStore } from '../store/backups'
import { sessionManager } from './sessionManager'
import { sftpManager } from './sftpManager'
import type { CancellationToken } from './exec'

/**
 * 配置备份的**采集 / 对比 / 回写**（属 SSH 域）。
 *
 * 为什么放在 ssh 而不是 store：
 *   store 是「数据仓库统一出口」，本应是最底层，只做文件读写。
 *   但备份的这三个动作要靠 SFTP 从远端抓文件、写回远端，
 *   本质是跨 SSH 的业务编排。原先它们写在 store/backups.ts 里，
 *   造成 store → ssh → store 的双向依赖（store 反过来 import 了
 *   sessionManager/sftpManager，而 sessionManager 又 import store/repository）。
 *   现在 store/backups.ts 只留 BackupStore（list/detail/save/remove/openDir，
 *   纯本地文件），采集与回写挪到这里，依赖方向变成 ssh → store，单向。
 *
 * 采集规则：路径可以是文件或目录（目录递归，深度/数量/体积三重上限保护）；
 * 读取失败的文件也会记录（error 字段），便于事后知道「这份备份缺了什么」。
 */

const MAX_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 8 * 1024 * 1024
const MAX_FILES = 300
const MAX_DEPTH = 4

/**
 * 取消哨兵。用固定字符串而不是一个 Error 子类：IPC 层只透传 message，
 * 渲染层按字符串判等即可，不需要跨进程共享类实例。
 */
export const BACKUP_CANCELED = 'BACKUP_CANCELED'

function ensureNotCanceled(token?: CancellationToken): void {
  if (token?.cancelled) throw new Error(BACKUP_CANCELED)
}

/**
 * 取消必须一路穿透到调用方，不能被「单个文件失败」的 catch 当成业务错误吞掉。
 * 这里用 message 判等与 ensureNotCanceled 的抛法保持一致。
 */
const isCanceledError = (err: unknown): boolean =>
  err instanceof Error && err.message === BACKUP_CANCELED

/** 从设备采集配置（路径可为文件或目录） */
export async function createBackup(
  sessionId: string,
  name: string,
  paths: string[],
  token?: CancellationToken
): Promise<BackupDetail> {
  const session = sessionManager.list().find((s) => s.id === sessionId)
  if (!session) throw new Error('会话不存在，请先打开 SSH 连接')
  await sessionManager.waitUntilReady(sessionId)
  ensureNotCanceled(token)

  const files: BackupFileEntry[] = []
  let total = 0
  const visited = new Set<string>()

  const addFile = async (path: string): Promise<void> => {
    ensureNotCanceled(token)
    if (files.length >= MAX_FILES || total >= MAX_TOTAL_BYTES || visited.has(path)) return
    visited.add(path)
    try {
      const read = await sftpManager.readText(sessionId, path)
      // 读取本身没有逐字节取消；返回后立刻检查，避免继续采集后续文件
      ensureNotCanceled(token)
      const size = Buffer.byteLength(read.content, 'utf-8')
      if (size > MAX_FILE_BYTES) {
        files.push({ path, size, error: `文件过大（${(size / 1024).toFixed(0)} KB），已跳过` })
        return
      }
      if (total + size > MAX_TOTAL_BYTES) {
        files.push({ path, size, error: '备份总量已达上限，已跳过' })
        return
      }
      total += size
      files.push({ path, size, content: read.content, encoding: read.encoding })
    } catch (err) {
      if (isCanceledError(err)) throw err
      files.push({ path, size: 0, error: err instanceof Error ? err.message : String(err) })
    }
  }

  const walk = async (path: string, depth: number): Promise<void> => {
    ensureNotCanceled(token)
    if (files.length >= MAX_FILES || total >= MAX_TOTAL_BYTES) return
    try {
      const entries = await sftpManager.list(sessionId, path)
      for (const entry of entries) {
        ensureNotCanceled(token)
        if (files.length >= MAX_FILES) break
        if (entry.type === 'directory') {
          if (depth < MAX_DEPTH) await walk(entry.path, depth + 1)
        } else if (entry.type === 'file' || entry.type === 'symlink') {
          await addFile(entry.path)
        }
      }
    } catch (err) {
      if (isCanceledError(err)) throw err
      // 不是目录（或无权读取目录）→ 当作文件尝试
      await addFile(path)
    }
  }

  for (const p of paths) {
    ensureNotCanceled(token)
    if (p.trim()) await walk(p.trim(), 0)
  }

  ensureNotCanceled(token)
  const detail: BackupDetail = {
    id: backupStore.newId(name),
    name,
    connectionName: session.title,
    host: session.host,
    createdAt: Date.now(),
    fileCount: files.filter((f) => !f.error).length,
    totalSize: total,
    paths,
    files
  }
  await backupStore.save(detail)
  return detail
}

/** 备份文件 vs 设备当前内容（旧 = 备份，新 = 当前） */
export async function diffBackup(
  id: string,
  path: string,
  sessionId: string
): Promise<BackupDiffResult> {
  const detail = await backupStore.detail(id)
  const entry = detail.files.find((f) => f.path === path)
  if (!entry) throw new Error('备份中没有该文件')

  if (entry.error || entry.content === undefined) {
    return {
      status: 'error',
      lines: [],
      added: 0,
      removed: 0,
      error: `备份时未取到内容：${entry.error ?? '未知原因'}`
    }
  }

  let current: string
  try {
    await sessionManager.waitUntilReady(sessionId)
    current = (await sftpManager.readText(sessionId, path)).content
  } catch (err) {
    return {
      status: 'remote-missing',
      lines: [],
      added: 0,
      removed: 0,
      error: err instanceof Error ? err.message : String(err)
    }
  }

  if (current === entry.content) {
    return { status: 'same', lines: [], added: 0, removed: 0 }
  }

  const lines = lineDiff(entry.content, current)
  const { added, removed } = diffStats(lines)
  return { status: 'changed', lines, added, removed }
}

/** 把备份内容写回设备（写入前会把设备上的原文件改名为 .bak） */
export async function restoreBackup(
  id: string,
  sessionId: string,
  paths: string[],
  token?: CancellationToken
): Promise<{ restored: number; failed: Array<{ path: string; error: string }> }> {
  const detail = await backupStore.detail(id)
  await sessionManager.waitUntilReady(sessionId)

  let restored = 0
  const failed: Array<{ path: string; error: string }> = []

  for (const path of paths) {
    ensureNotCanceled(token)
    const entry = detail.files.find((f) => f.path === path)
    if (!entry || entry.content === undefined) {
      failed.push({ path, error: entry?.error ?? '备份中没有该文件内容' })
      continue
    }
    try {
      await sftpManager.writeText(sessionId, path, entry.content, entry.encoding)
      restored += 1
    } catch (err) {
      if (isCanceledError(err)) throw err
      failed.push({ path, error: err instanceof Error ? err.message : String(err) })
    }
    // 放在 try/catch 之后：写完的文件先计入 restored，取消不能再把它误记成 failed。
    ensureNotCanceled(token)
  }
  return { restored, failed }
}
