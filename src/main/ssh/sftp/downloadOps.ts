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
import { formatBytes, partPathOf, sleep, withTimeout } from './pathHelpers'
import { pClose, pFstat, pOpen, readRemoteRange } from './sftpPrimitives'
import {
  checkpoint,
  closeLocalQuietly,
  commitPartFile,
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
 * 断线/失败保留 .part 供下次续传，仅用户取消才删除 .part。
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
  let total = 0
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
        const st = await withTimeout(
          pFstat(conn, handle).catch(() => null),
          META_TIMEOUT_MS,
          '读取远端文件状态'
        )
        total = st && st.isFile() ? st.size : 0
        let localSize = 0
        if (existsSync(partPath)) {
          const lst = await fs.stat(partPath).catch(() => null)
          localSize = lst && lst.isFile() ? lst.size : 0
        }
        if (localSize > 0 && (total === 0 || localSize <= total)) {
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
        if (pos > 0) await local.truncate(pos).catch(() => undefined)
        onBytes(pos, total)
        while (total === 0 || pos < total) {
          await checkpoint(ctl)
          const pending: Array<
            Promise<{ pos: number; expected: number; bytes: number; buf: Buffer }>
          > = []
          for (let i = 0; i < CHUNK_INFLIGHT; i += 1) {
            const chunkPos = pos + i * CHUNK_SIZE
            if (total > 0 && chunkPos >= total) break
            const len = total > 0 ? Math.min(CHUNK_SIZE, total - chunkPos) : CHUNK_SIZE
            pending.push(
              readRemoteRange(conn, handle, len, chunkPos).then((buf) => ({
                pos: chunkPos,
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
            await local.write(c.buf, 0, c.bytes, c.pos)
            pos = c.pos + c.bytes
            onBytes(pos, total)
            if (c.bytes < c.expected) {
              eof = true
              break
            }
          }
          if (eof) break
        }
        await closeLocalQuietly(local)
        local = null
        await commitPartFile(partPath, localPath)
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
        if (ctl.cancelled || err instanceof TransferCancelledError) {
          await silentUnlinkLocal(partPath)
          throw new TransferCancelledError()
        }
        if (err instanceof TransferAbortedError) {
          await silentUnlinkLocal(partPath)
          throw err
        }
        attempts += 1
        if (!hooks || !isRetryable(err) || attempts > FILE_RETRY_MAX || Date.now() > deadline) {
          throw err
        }
        hooks.notify(
          `连接中断，正在重连后续传（第 ${attempts} 次，已完成 ${formatBytes(pos)} / ${formatBytes(total)}）`
        )
        conn = await hooks.recover()
        await sleep(RECOVER_POLL_MS)
      }
    }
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
  ctl.transferred = Math.max(written, ctl.total)
  ctl.total = ctl.transferred
}
