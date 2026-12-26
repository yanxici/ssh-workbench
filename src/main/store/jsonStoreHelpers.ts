import { app } from 'electron'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

/**
 * 损坏隔离与存储降级/恢复的回调登记表。
 *
 * 刻意做成登记表而不是直接 import errorLog：errorLog 自己就用 JsonStore 落盘，
 * 静态反向依赖会形成模块环（jsonStore → errorLog → jsonStore），ESM 下
 * errorLog 顶层 `new JsonStore()` 会在 JsonStore 尚未初始化时执行，直接 TDZ 崩。
 * 由 errorLog / bootstrap 侧单向注册监听即可。
 */
export type StoreCorruptNotifier = (info: { file: string; backup: string }) => void
export interface StoreNoticePayload {
  kind: 'degraded-write' | 'recovered-from-backup'
  file: string
  fileName: string
  code?: string
  backup?: string
}
export type StoreNoticeNotifier = (info: StoreNoticePayload) => void
export interface StoreWriteErrorPayload {
  file: string
  fileName: string
  error: string
  code?: string
}
export type StoreWriteErrorNotifier = (info: StoreWriteErrorPayload) => void

const corruptNotifiers: StoreCorruptNotifier[] = []
const noticeNotifiers: StoreNoticeNotifier[] = []
const writeErrorNotifiers: StoreWriteErrorNotifier[] = []
const seenDegradedFiles = new Set<string>()

export function onStoreCorrupt(fn: StoreCorruptNotifier): void {
  corruptNotifiers.push(fn)
}

export function notifyCorrupt(file: string, backup: string): void {
  for (const fn of corruptNotifiers) {
    try {
      fn({ file, backup })
    } catch {
      /* 提示自身失败不能影响隔离结果 */
    }
  }
}

export function onStoreNotice(fn: StoreNoticeNotifier): () => void {
  noticeNotifiers.push(fn)
  return () => {
    const idx = noticeNotifiers.indexOf(fn)
    if (idx >= 0) noticeNotifiers.splice(idx, 1)
  }
}

export function notifyStoreNotice(payload: StoreNoticePayload): void {
  if (payload.kind === 'degraded-write') {
    const key = payload.file.toLowerCase()
    if (seenDegradedFiles.has(key)) return
    seenDegradedFiles.add(key)
  }
  for (const fn of noticeNotifiers) {
    try {
      fn(payload)
    } catch {
      /* 提示自身失败不能影响写盘或恢复结果 */
    }
  }
}

export function onStoreWriteError(fn: StoreWriteErrorNotifier): () => void {
  writeErrorNotifiers.push(fn)
  return () => {
    const idx = writeErrorNotifiers.indexOf(fn)
    if (idx >= 0) writeErrorNotifiers.splice(idx, 1)
  }
}

export function notifyStoreWriteError(payload: StoreWriteErrorPayload): void {
  for (const fn of writeErrorNotifiers) {
    try {
      fn(payload)
    } catch {
      /* 提示自身失败不能影响主流程 */
    }
  }
}

/** 测试辅助：清理本会话去重状态 */
export function resetStoreNoticeDedupForTests(): void {
  seenDegradedFiles.clear()
}

/** 同目录降级恢复副本路径（仅在 Windows DLP/EDR 拦 rename 时生成） */
export function recoveryPathOf(file: string): string {
  return `${file}.portix-recover`
}

/**
 * 临时文件名观察口（**仅供回归脚本**）。
 */
const tmpNameObservers: ((tmp: string) => void)[] = []

export function observeTmpName(fn: (tmp: string) => void): void {
  tmpNameObservers.push(fn)
}

/** 把当前文件改名成 .corrupt-<ts>，返回备份路径；失败返回 null。 */
export async function renameCorruptFile(file: string): Promise<string | null> {
  const backup = `${file}.corrupt-${Date.now()}`
  try {
    await fs.rename(file, backup)
  } catch {
    return null
  }
  return backup
}

/** 文件指纹（mtime + size）；文件不存在返回 null */
export async function statFileSignature(file: string): Promise<string | null> {
  try {
    const st = await fs.stat(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

/** 把文件内容刷到磁盘。失败只记不抛（不支持 fsync 的卷仍留页缓存）。 */
export async function syncFile(file: string): Promise<void> {
  let fh: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    fh = await fs.open(file, 'r+')
    await fh.sync()
  } catch {
    /* ignore */
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

export interface AtomicWriteOptions {
  /** 测试可注入平台（缺省 process.platform） */
  platform?: NodeJS.Platform
  /** 测试可注入 rename 实现模拟 Windows DLP 持续 EACCES/EPERM */
  renameFn?: (from: string, to: string) => Promise<void>
  /** 测试可注入写入实现模拟原地覆写中途失败与回滚 */
  directWriteFn?: (fh: fs.FileHandle, bytes: Buffer) => Promise<void>
  /** 重试基准延迟毫秒（缺省 20ms，测试可设 1ms 加速） */
  retryBaseMs?: number
  /** 是否在降级覆写前写入 .portix-recover（恢复写回主文件时置 false，防止坏主文件覆盖健康备份） */
  saveRecoveryCopy?: boolean
}

function isRetryableRenameCode(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES'
}

function isWindowsDlpAccessDenied(code: string | undefined, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && (code === 'EACCES' || code === 'EPERM')
}

async function writeAllToHandle(fh: fs.FileHandle, bytes: Buffer): Promise<void> {
  let written = 0
  while (written < bytes.length) {
    const res = await fh.write(bytes, written, bytes.length - written, written)
    if (res.bytesWritten <= 0) throw new Error('写入文件返回 0 字节')
    written += res.bytesWritten
  }
  await fh.truncate(bytes.length)
  await fh.sync().catch(() => undefined)
}

async function openForDirectOverwrite(
  file: string
): Promise<{ fh: fs.FileHandle; createdNew: boolean }> {
  try {
    // 优先 r+ 打开已有文件：绝不预截断，写入失败时仍可按原字节回滚
    return { fh: await fs.open(file, 'r+'), createdNew: false }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { fh: await fs.open(file, 'w'), createdNew: true }
    }
    throw err
  }
}

/**
 * Windows DLP/EDR 持续拦截 rename（EACCES/EPERM 重试耗尽）时的安全原地覆写降级：
 * 1. 先尽力将原字节同步写盘到 `<file>.portix-recover`；
 * 2. 以非预截断模式原地写入并截齐长度 + fsync；
 * 3. 若中途失败，尽全力回滚原字节（回滚成功则清理 .portix-recover，回滚也失败则保留备份供下次启动恢复）；
 * 4. 写入成功后清理 .portix-recover。
 */
export async function writeSafeDirectWithRetry(
  file: string,
  bytes: Buffer,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const saveRecoveryCopy = options.saveRecoveryCopy !== false
  const retryBaseMs = options.retryBaseMs ?? 15
  const writer = options.directWriteFn ?? writeAllToHandle
  const backup = recoveryPathOf(file)

  let original: Buffer | null = null
  let existed = false
  if (saveRecoveryCopy) {
    try {
      original = await fs.readFile(file)
      existed = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  } else {
    try {
      await fs.lstat(file)
      existed = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }

  let backupWritten = false
  if (saveRecoveryCopy && original !== null) {
    try {
      const bfh = await fs.open(backup, 'w')
      try {
        await writeAllToHandle(bfh, original)
        backupWritten = true
      } finally {
        await bfh.close().catch(() => undefined)
      }
    } catch {
      /* 备份自身创建失败时尽力继续，保留原文件非预截断回滚能力 */
    }
  }

  const cleanupBackup = async (): Promise<void> => {
    if (!backupWritten) return
    await fs.rm(backup, { force: true }).catch(() => undefined)
  }

  let lastErr: unknown = null
  const delays = [retryBaseMs, retryBaseMs * 2, retryBaseMs * 4]
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    let opened: { fh: fs.FileHandle; createdNew: boolean }
    try {
      opened = await openForDirectOverwrite(file)
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException).code
      if (isRetryableRenameCode(code) && attempt + 1 < delays.length) {
        await new Promise((r) => setTimeout(r, delays[attempt]))
        continue
      }
      await cleanupBackup()
      throw err
    }

    try {
      await writer(opened.fh, bytes)
      await opened.fh.close()
      await cleanupBackup()
      return
    } catch (err) {
      let restored = false
      if (original !== null) {
        try {
          await writeAllToHandle(opened.fh, original)
          restored = true
        } catch {
          restored = false
        }
      }
      await opened.fh.close().catch(() => undefined)
      if (!existed && opened.createdNew) {
        await fs.rm(file, { force: true }).catch(() => undefined)
        await cleanupBackup()
      } else if (restored) {
        await cleanupBackup()
      }
      throw err
    }
  }

  await cleanupBackup()
  throw lastErr instanceof Error ? lastErr : new Error('降级直写失败')
}

/** rename 覆盖已有文件时重试 Windows 短暂占用 */
export async function renameWithRetry(
  from: string,
  to: string,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const renameFn = options.renameFn ?? fs.rename
  const retryBaseMs = options.retryBaseMs ?? 20
  let lastErr: unknown = null
  for (let i = 0; i < 5; i += 1) {
    try {
      await renameFn(from, to)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException).code
      if (!isRetryableRenameCode(code)) break
      await new Promise((r) => setTimeout(r, retryBaseMs * (i + 1)))
    }
  }
  try {
    await fs.rm(from, { force: true })
  } catch {
    /* 临时文件清不掉不影响正式文件 */
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 原子写盘：同目录唯一临时文件 → writeFile → fsync → renameWithRetry（Windows DLP EACCES/EPERM 降级安全覆写） */
export async function atomicWriteJson<T>(
  file: string,
  value: T,
  options: AtomicWriteOptions = {}
): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true })
  const payload = JSON.stringify(value, null, 2)
  const payloadBuf = Buffer.from(payload, 'utf-8')
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  for (const fn of tmpNameObservers) {
    try {
      fn(tmp)
    } catch {
      /* 观察者出错不能影响真实写入 */
    }
  }
  try {
    await fs.writeFile(tmp, payloadBuf)
    await syncFile(tmp)
    await renameWithRetry(tmp, file, options)
  } catch (err) {
    try {
      await fs.rm(tmp, { force: true })
    } catch {
      /* ignore */
    }
    const code = (err as NodeJS.ErrnoException).code
    const platform = options.platform ?? process.platform
    if (isWindowsDlpAccessDenied(code, platform)) {
      notifyStoreNotice({
        kind: 'degraded-write',
        file,
        fileName: basename(file),
        code
      })
      await writeSafeDirectWithRetry(file, payloadBuf, options)
      return
    }
    throw err
  }
}

/** 读取并校验同目录 `.portix-recover` 备份（纯读，不改磁盘状态） */
export async function readRecoveryBackup<T>(
  file: string
): Promise<{ found: true; value: T; backup: string } | { found: false }> {
  const backup = recoveryPathOf(file)
  let raw: string
  try {
    raw = await fs.readFile(backup, 'utf-8')
  } catch {
    return { found: false }
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as T
    return { found: true, value: parsed, backup }
  } catch {
    return { found: false }
  }
}

/** 将已解析的恢复数据写回主文件（不覆写健康备份）、成功后清理备份并触发通知 */
export async function commitRecoveryBackup<T>(
  file: string,
  value: T,
  backup: string,
  options: AtomicWriteOptions = {}
): Promise<boolean> {
  let persisted = false
  try {
    await atomicWriteJson(file, value, { ...options, saveRecoveryCopy: false })
    await fs.rm(backup, { force: true }).catch(() => undefined)
    persisted = true
  } catch {
    /* 若主文件暂时写不回，仍先返回内存可用数据并保留备份 */
  }
  notifyStoreNotice({
    kind: 'recovered-from-backup',
    file,
    fileName: basename(file),
    backup
  })
  return persisted
}

/**
 * 尝试从同目录 `.portix-recover` 恢复数据：
 * 仅在备份存在且 JSON 合法时生效；恢复写回主文件时不覆写健康备份，写回成功后清理备份并触发通知。
 */
export async function tryRecoverFromBackup<T>(
  file: string,
  options: AtomicWriteOptions = {}
): Promise<{ recovered: true; value: T } | { recovered: false }> {
  const found = await readRecoveryBackup<T>(file)
  if (!found.found) return { recovered: false }
  await commitRecoveryBackup(file, found.value, found.backup, options)
  return { recovered: true, value: found.value }
}

/** 数据根目录：%APPDATA%/ssh-workbench/data（随平台自动变化） */
export function dataDir(): string {
  return join(app.getPath('userData'), 'data')
}
