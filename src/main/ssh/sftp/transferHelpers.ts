import type { SFTPWrapper } from 'ssh2'
import { promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import type { TransferProgressEvent, TransferTask } from '@shared/types'
import { backupPath, withFileBackup } from '../fileIntegrity'
import { META_TIMEOUT_MS, PROGRESS_THROTTLE_MS } from './constants'
import { TransferAbortedError, TransferCancelledError } from './errors'
import { sleep, withTimeout } from './pathHelpers'
import { pRename, pStat, pUnlink, readRemoteRange, statIfPresent } from './sftpPrimitives'
import type { ResumeHooks, TransferControl } from './types'

/** 唤醒所有挂在暂停点上的等待者 */
export function wake(ctl: TransferControl): void {
  const waiters = ctl.waiters.splice(0)
  for (const w of waiters) w()
}

/**
 * 暂停点：可在每个分块之间调用。
 *
 * 一条铁律：**挂起等待期间绝不能占着并发位**。旧实现只在 pauseTransfer 里
 * 尝试让位，而排队中的任务那时 holding 还是 false，release 是空操作；等它终于
 * 轮到并拿到位再进 checkpoint，就变成攥着位子等唤醒 —— 暂停 3 个排队任务
 * （MAX_CONCURRENT_TRANSFERS=3）即永久死锁整条队列。所以让位放在暂停循环里做。
 */
export async function checkpoint(ctl: TransferControl): Promise<void> {
  for (;;) {
    if (ctl.cancelled) throw new TransferCancelledError()
    if (ctl.halt) throw new TransferAbortedError()
    if (!ctl.paused) {
      if (ctl.holding || !ctl.acquire) return
      await ctl.acquire()
      // 排队拿位可能等很久，拿到后必须重检：期间完全可能被取消或再次暂停
      continue
    }
    ctl.release?.()
    await new Promise<void>((resolve) => ctl.waiters.push(resolve))
  }
}

export function eventOf(
  ctl: TransferControl,
  taskId: string,
  status: TransferTask['status'],
  extra: Partial<TransferProgressEvent> = {}
): TransferProgressEvent {
  return {
    taskId,
    sessionId: ctl.sessionId,
    direction: ctl.direction,
    localPath: ctl.localPath,
    remotePath: ctl.remotePath,
    ...(ctl.remoteDir !== undefined && { remoteDir: ctl.remoteDir, keepRoot: ctl.keepRoot }),
    transferred: ctl.transferred,
    total: ctl.total,
    unit: ctl.unit,
    status,
    ...extra
  }
}

/**
 * 进度上报器：节流 + 平均速度。所有传输路径共用，保证渲染层看到的事件形状一致。
 */
export function makeReporter(
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void
): { report: (force?: boolean) => void; elapsed: () => number } {
  const startedAt = Date.now()
  let lastEmit = 0
  let lastBytes = 0

  return {
    report: (force?: boolean): void => {
      const now = Date.now()
      if (!force && now - lastEmit < PROGRESS_THROTTLE_MS) return
      const span = Math.max(now - (lastEmit || startedAt), 1)
      const speed = ((ctl.transferred - lastBytes) * 1000) / span
      lastEmit = now
      lastBytes = ctl.transferred
      emit(eventOf(ctl, taskId, 'running', { speedBps: Math.max(0, Math.round(speed)) }))
    },
    elapsed: (): number => Date.now() - startedAt
  }
}

export async function silentUnlinkLocal(path: string): Promise<void> {
  await fs.unlink(path).catch(() => undefined)
}

/**
 * 关闭本地写句柄并吞掉错误。
 *
 * 单独抽函数只是为了让「可能为 null 的句柄」走到形参上 —— 直接内联写
 * `if (local) await local.close()` 时，TS 的控制流分析会把 local 收窄成
 * never（try 和 catch 都把 local 置空了），finally 里就成了对 never 调方法。
 * 不能为这个加类型断言，句柄是真的可能还在。
 */
export async function closeLocalQuietly(fh: FileHandle | null): Promise<void> {
  if (fh) await fh.close().catch(() => undefined)
}

/** 探测目标或备份都可能耗时，必须在实际改名处检查取消。 */
export async function commitTransfer(
  ctl: TransferControl,
  rename: () => Promise<void>
): Promise<void> {
  await checkpoint(ctl)
  if (ctl.cancelled) throw new TransferCancelledError()
  const finalCommit = ctl.unit === 'bytes' || ctl.transferred + 1 === ctl.total
  const prevCommitting = ctl.committing
  // 改名/备份替换临界区不可被取消撕裂；非末文件提交完后恢复原状态以允许目录中后续文件取消
  ctl.committing = true
  try {
    await rename()
  } finally {
    if (!finalCommit) ctl.committing = prevCommitting
  }
}

export async function commitRemotePart(
  sftp: SFTPWrapper,
  partPath: string,
  target: string,
  ctl: TransferControl
): Promise<void> {
  const existing = await statIfPresent(sftp, target)
  const commit = (): Promise<void> => pRename(sftp, partPath, target)
  if (!existing) {
    await commitTransfer(ctl, commit)
    return
  }
  if (existing.isDirectory()) throw new Error('目标是目录，已中止覆盖')
  const backup = backupPath(target)
  await commitTransfer(ctl, () =>
    withFileBackup(
      backup,
      () => pRename(sftp, target, backup),
      commit,
      () => pRename(sftp, backup, target),
      () => silentUnlinkRemote(sftp, backup)
    )
  )
}

/**
 * 把远端文件的 mtime 对齐到本地文件。
 *
 * 目录重传的「这个文件没变就跳过」判据是 size + mtime；SFTP 写入不会保留
 * 源文件的时间戳，不显式对齐的话远端 mtime 永远是「刚才」，跳过判据形同虚设。
 * 不支持 utimes 的服务器（极少）或权限不足时静默放弃 —— 退化成每次全传。
 */
export async function setRemoteMtime(
  sftp: SFTPWrapper,
  path: string,
  atime: number,
  mtime: number
): Promise<void> {
  if (typeof sftp.utimes !== 'function') return
  await withTimeout(
    new Promise<void>((resolve) => {
      try {
        sftp.utimes(path, atime, mtime, () => resolve())
      } catch {
        resolve()
      }
    }),
    META_TIMEOUT_MS,
    '对齐远端修改时间'
  ).catch(() => undefined)
}

/**
 * 远端那个同名文件是否已经是这个本地文件的最新版本。
 *
 * 判据只有 size + mtime（秒级）。不算校验和：算一遍 sha256 要把两个文件都
 * 完整读一遍，比直接重传还慢，而「大小相同、秒级时间也相同、内容还不同」
 * 需要人为构造。
 */
export async function isUpToDate(
  sftp: SFTPWrapper,
  localPath: string,
  remotePath: string
): Promise<boolean> {
  const [localSt, remoteSt] = await Promise.all([
    fs.stat(localPath).catch(() => null),
    pStat(sftp, remotePath).catch(() => null)
  ])
  if (!localSt || !remoteSt || !remoteSt.isFile()) return false
  if (localSt.size !== remoteSt.size) return false
  return Math.floor(localSt.mtimeMs / 1000) === Math.floor(remoteSt.mtime)
}

export async function silentUnlinkRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  await pUnlink(sftp, path, false).catch(() => undefined)
}

/**
 * 读远端文件的一段（用于续传前的尾部指纹比对）。
 * 复用 readRemoteRange，确保 32 KB / 16 KB 短读服务端也能读满。
 */
export async function readRemoteTail(
  sftp: SFTPWrapper,
  handle: Buffer,
  position: number,
  length: number
): Promise<Buffer> {
  return readRemoteRange(sftp, handle, length, position)
}

/**
 * 读本地文件的一段（与 readRemoteTail 配对）。
 * 单独开只读句柄，避免复用到 'w' 刚截断的写入句柄。
 */
export async function readLocalChunk(
  path: string,
  position: number,
  length: number
): Promise<Buffer> {
  const fh = await fs.open(path, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await fh.read(buf, 0, length, position)
    return buf.subarray(0, bytesRead)
  } finally {
    await fh.close().catch(() => undefined)
  }
}

/**
 * 有界删除远端半截文件。
 * 通道已死时 sftp.unlink 回调永远不会触发，必须带超时避免挂死 finally。
 */
export async function discardRemote(sftp: SFTPWrapper, path: string): Promise<void> {
  await Promise.race([silentUnlinkRemote(sftp, path), sleep(1500)])
}

/** 删除远端半截文件；通道已死时借一次重连再删（否则 .part 会一直留在远端） */
export async function discardRemoteOnFresh(
  conn: SFTPWrapper,
  hooks: ResumeHooks | undefined,
  path: string
): Promise<void> {
  await discardRemote(conn, path)
  if (!hooks) return
  const fresh = await Promise.race([
    hooks.recover().catch(() => null),
    sleep(5000).then(() => null)
  ])
  if (fresh && fresh !== conn) await discardRemote(fresh, path)
}
