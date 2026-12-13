import type { SFTPWrapper } from 'ssh2'
import { existsSync, promises as fs } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { TransferProgressEvent } from '@shared/types'
import {
  CHUNK_INFLIGHT,
  CHUNK_SIZE,
  FILE_RETRY_MAX,
  FINGERPRINT_BYTES,
  META_TIMEOUT_MS,
  RECOVER_DEADLINE_MS,
  RECOVER_POLL_MS
} from './constants'
import {
  TransferAbortedError,
  TransferCancelledError,
  isMissingEntry,
  isRetryable
} from './errors'
import { checkSize } from '../fileIntegrity'
import { formatBytes, partPathOf, sleep, withTimeout } from './pathHelpers'
import { pClose, pFstat, pOpen, pStat, readRemoteRange } from './sftpPrimitives'
import {
  checkpoint,
  closeLocalQuietly,
  commitTransfer,
  makeReporter,
  readLocalChunk,
  readRemoteTail,
  silentUnlinkLocal
} from './transferHelpers'
import type { ResumeHooks, TransferControl } from './types'

/**
 * 下载单个文件（远端 → 本地），返回实际写入字节数。
 *
 * 先写 <文件名>.part，全部写完再 rename 成最终名；
 * 断线/失败保留 .part 供下次续传，取消或确认内容不完整时删除 .part。
 */
export async function downloadFileChunked(
  sftp: SFTPWrapper,
  ctl: TransferControl,
  remotePath: string,
  localPath: string,
  onBytes: (transferred: number, total: number) => void,
  hooks?: ResumeHooks
): Promise<number> {
  await fs.mkdir(dirname(localPath), { recursive: true })
  const partPath = partPathOf(localPath)
  let conn = sftp
  let handle: Buffer | null = null
  let local: FileHandle | null = null
  let expectedSize = -1
  let pos = 0
  let attempts = 0
  const deadline = Date.now() + RECOVER_DEADLINE_MS
  try {
    for (;;) {
      try {
        await checkpoint(ctl)
        handle = await withTimeout(
          pOpen(conn, remotePath, 'r'),
          META_TIMEOUT_MS,
          '打开远端文件'
        )
        // 首次拿到的大小跨重连保留，源文件中途缩小时仍按原大小校验。
        if (expectedSize < 0) {
          const st = await pFstat(conn, handle)
            .catch(() => pStat(conn, remotePath))
            .catch(() => null)
          if (st?.isFile() && st.size >= 0) expectedSize = st.size
        }
        const total = Math.max(0, expectedSize)
        let localSize = 0
        if (existsSync(partPath)) {
          const lst = await fs.stat(partPath).catch(() => null)
          localSize = lst && lst.isFile() ? lst.size : 0
        }
        if (localSize > 0 && (expectedSize < 0 || localSize <= expectedSize)) {
          const len = Math.min(FINGERPRINT_BYTES, localSize)
          const remoteAt = Math.max(0, localSize - len)
          const [remoteTail, localTail] = await Promise.all([
            readRemoteTail(conn, handle, remoteAt, len),
            readLocalChunk(partPath, localSize - len, len)
          ])
          pos = remoteTail.length === len && remoteTail.equals(localTail) ? localSize : 0
        } else {
          pos = 0
        }
        local = await fs.open(partPath, pos > 0 ? 'r+' : 'w').catch((err: unknown) => {
          if (pos === 0 || !isMissingEntry(err)) throw err
          pos = 0
          return fs.open(partPath, 'w')
        })
        if (pos > 0) await local.truncate(pos)
        onBytes(pos, total)
        while (expectedSize < 0 || pos < expectedSize) {
          await checkpoint(ctl)
          const pending: Array<
            Promise<{ expected: number; bytes: number; buf: Buffer }>
          > = []
          for (let i = 0; i < CHUNK_INFLIGHT; i += 1) {
            const chunkPos = pos + i * CHUNK_SIZE
            if (total > 0 && chunkPos >= total) break
            const len = total > 0 ? Math.min(CHUNK_SIZE, total - chunkPos) : CHUNK_SIZE
            pending.push(
              readRemoteRange(conn, handle, len, chunkPos).then((buf) => ({
                expected: len,
                bytes: buf.length,
                buf
              }))
            )
          }
          if (pending.length === 0) break
          const chunks = await Promise.all(pending)
          let eof = false
          for (const c of chunks) {
            if (c.bytes <= 0) {
              eof = true
              break
            }
            let offset = 0
            while (offset < c.bytes) {
              const { bytesWritten } = await local.write(c.buf, offset, c.bytes - offset, pos)
              if (!bytesWritten) throw new Error('本地文件写入未取得进展')
              offset += bytesWritten
              pos += bytesWritten
              onBytes(pos, total)
            }
            if (c.bytes < c.expected) {
              eof = true
              break
            }
          }
          if (eof) break
        }
        await local.close()
        local = null
        if (expectedSize >= 0 && pos !== expectedSize) await silentUnlinkLocal(partPath)
        checkSize(pos, expectedSize)
        await commitTransfer(ctl, () => fs.rename(partPath, localPath))
        return pos
      } catch (err) {
        if (local) {
          await local.close().catch(() => undefined)
          local = null
        }
        if (handle) {
          await pClose(conn, handle)
          handle = null
        }
        if (ctl.cancelled || err instanceof TransferCancelledError || err instanceof TransferAbortedError) {
          throw err
        }
        attempts += 1
        if (!hooks || !isRetryable(err) || attempts > FILE_RETRY_MAX || Date.now() > deadline) {
          throw err
        }
        hooks.notify(
          `连接中断，正在重连后续传（第 ${attempts} 次，已完成 ${formatBytes(pos)} / ${formatBytes(expectedSize)}）`
        )
        conn = await hooks.recover()
        await sleep(RECOVER_POLL_MS)
      }
    }
  } catch (err) {
    // 重连失败也会从循环的 catch 直接退出，取消清理必须覆盖这条路径。
    if (ctl.cancelled || err instanceof TransferCancelledError) {
      await silentUnlinkLocal(partPath)
      throw new TransferCancelledError()
    }
    if (err instanceof TransferAbortedError) await silentUnlinkLocal(partPath)
    throw err
  } finally {
    await closeLocalQuietly(local)
    if (handle) await pClose(conn, handle)
  }
}

export async function transferDownload(
  sftp: SFTPWrapper,
  ctl: TransferControl,
  taskId: string,
  emit: (e: TransferProgressEvent) => void,
  hooks?: ResumeHooks
): Promise<void> {
  ctl.unit = 'bytes'
  ctl.transferred = 0
  ctl.total = 0
  const reporter = makeReporter(ctl, taskId, emit)
  let announced = false
  const onBytes = (transferred: number, total: number): void => {
    ctl.transferred = transferred
    if (total > 0) ctl.total = total
    const force = !announced && ctl.total > 0
    if (force) announced = true
    reporter.report(force)
  }
  const written = await downloadFileChunked(sftp, ctl, ctl.remotePath, ctl.localPath, onBytes, hooks)
  if (!announced) reporter.report(true)
  ctl.transferred = written
  if (!ctl.total) ctl.total = written
}
