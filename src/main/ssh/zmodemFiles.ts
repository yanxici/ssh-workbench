import { existsSync, statSync, unlinkSync } from 'node:fs'
import { open, rename, utimes, type FileHandle } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

/**
 * ZMODEM 落盘细节。
 *
 * 协议已经下沉 Rust，主进程只剩「远端文件名 -> 本机路径」和 Windows
 * 上不可靠的 rename。把这两件事单独放在这里，便于回归脚本不启动
 * Electron 也能直接测路径穿越、保留设备名和 .part 续传。
 */

const RENAME_RETRY_DELAYS = [50, 150, 300]
const RETRYABLE_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])
const WIN_RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i
const MAX_SAFE_NAME_LEN = 200

export const claimKey = (path: string): string =>
  process.platform === 'win32' ? path.toLowerCase() : path

/** 远端文件名清洗：去目录、Windows 非法字符、尾部点/空格、保留设备名与超长。 */
export const safeFileName = (name: string): string => {
  /* eslint-disable-next-line no-control-regex -- 远端文件名里的 ASCII 控制字符必须清掉 */
  let cleaned = basename(String(name || 'download.bin').replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_'))
  while (/[. ]+$/.test(cleaned)) {
    cleaned = cleaned.replace(/[. ]+$/, '')
  }
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'download.bin'

  const guardReserved = (value: string): string => {
    const dot = value.indexOf('.')
    const stem = dot >= 0 ? value.slice(0, dot) : value
    return WIN_RESERVED_DEVICE.test(stem) ? `_${value}` : value
  }

  cleaned = guardReserved(cleaned)
  if (cleaned.length > MAX_SAFE_NAME_LEN) {
    const ext = extname(cleaned)
    const keepExt = ext.length < MAX_SAFE_NAME_LEN ? ext : ''
    const stem = cleaned.slice(0, cleaned.length - keepExt.length)
    let cut = stem.slice(0, MAX_SAFE_NAME_LEN - keepExt.length)
    while (/[. ]+$/.test(cut)) {
      cut = cut.replace(/[. ]+$/, '')
    }
    cleaned = guardReserved((cut || 'download') + keepExt)
    if (cleaned.length > MAX_SAFE_NAME_LEN) cleaned = cleaned.slice(0, MAX_SAFE_NAME_LEN)
  }
  return cleaned
}

export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (attempt >= RENAME_RETRY_DELAYS.length || !RETRYABLE_RENAME_CODES.has(code)) throw err
      await new Promise<void>((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS[attempt]))
    }
  }
}

export function uniquePath(dir: string, name: string, claimed: Set<string>): string {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length) || 'download'
  let candidate = join(dir, name)
  let index = 1
  while (existsSync(candidate) || claimed.has(claimKey(candidate))) {
    candidate = join(dir, `${stem} (${index})${ext}`)
    index += 1
  }
  return candidate
}

export interface ReceivePlan {
  /** 目标目录已有同大小文件，直接让发送端跳过 */
  skip: boolean
  finalPath: string
  partPath: string
  /** 续传起点；Rust 以这个偏移向发送端发 ZRPOS */
  offset: number
  /** 真实文件已存在且远端更大，收完需要替换它 */
  overwrite: boolean
}

function fileSize(path: string): number | null {
  try {
    const st = statSync(path)
    return st.isFile() ? st.size : null
  } catch {
    return null
  }
}

/**
 * 规划接收落点。
 *
 * `.part` 是续传的锚点：存在且不超过远端大小时从该大小继续；超过远端
 * 大小说明对端文件变了，截断重收。skipExisting 只在「同名同大小」时跳过，
 * 远端变大时仍收完再覆盖，避免用户拿到上一版的短文件。
 */
export function planReceive(
  dir: string,
  remoteName: string,
  remoteSize: number | null,
  skipExisting: boolean,
  claimed: Set<string>
): ReceivePlan {
  const name = safeFileName(remoteName)
  let finalPath = join(dir, name)
  let overwrite = false

  if (skipExisting) {
    const size = fileSize(finalPath)
    if (size !== null) {
      if (remoteSize === null || size === remoteSize) {
        return { skip: true, finalPath, partPath: `${finalPath}.part`, offset: 0, overwrite: false }
      }
      if (remoteSize > size) {
        overwrite = true
      } else {
        finalPath = uniquePath(dir, name, claimed)
      }
    }
  } else if (existsSync(finalPath) || claimed.has(claimKey(finalPath))) {
    finalPath = uniquePath(dir, name, claimed)
  }

  if (claimed.has(claimKey(finalPath))) finalPath = uniquePath(dir, name, claimed)
  claimed.add(claimKey(finalPath))

  const partPath = `${finalPath}.part`
  let offset = 0
  const partSize = fileSize(partPath)
  if (partSize !== null) {
    offset = remoteSize === null ? partSize : Math.min(partSize, Math.max(0, remoteSize))
  }
  return { skip: false, finalPath, partPath, offset, overwrite }
}

export async function openReceiveFile(plan: ReceivePlan): Promise<FileHandle> {
  const handle = await open(plan.partPath, existsSync(plan.partPath) ? 'r+' : 'w')
  if (plan.offset === 0) {
    await handle.truncate(0)
  } else {
    const st = await handle.stat()
    if (st.size > plan.offset) await handle.truncate(plan.offset)
  }
  return handle
}

export async function finishReceiveFile(
  plan: ReceivePlan,
  mtime: number | null,
  claimed: Set<string>
): Promise<string> {
  const originalPath = plan.finalPath
  try {
    await renameWithRetry(plan.partPath, plan.finalPath)
  } catch {
    /*
     * Windows 上被杀软/资源管理器短暂锁住时，重试后仍可能失败。
     * 绝不能为了覆盖而先删用户旧文件：退回同目录编号副本，原文件保留。
     */
    const fallback = uniquePath(dirname(plan.finalPath), basename(plan.finalPath), claimed)
    await renameWithRetry(plan.partPath, fallback)
    plan.finalPath = fallback
  }
  if (mtime && mtime > 0) {
    const seconds = mtime > 1e12 ? mtime / 1000 : mtime
    try {
      await utimes(plan.finalPath, seconds, seconds)
    } catch {
      /* mtime 只是锦上添花 */
    }
  }
  claimed.delete(claimKey(originalPath))
  claimed.delete(claimKey(plan.finalPath))
  claimed.delete(claimKey(plan.partPath))
  return plan.finalPath
}

export function discardReceiveFile(plan: ReceivePlan, claimed: Set<string>): void {
  try {
    unlinkSync(plan.partPath)
  } catch {
    /* 已删除或无权限 */
  }
  claimed.delete(claimKey(plan.finalPath))
  claimed.delete(claimKey(plan.partPath))
}
