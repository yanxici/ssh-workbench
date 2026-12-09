import type { SFTPWrapper } from 'ssh2'
import { promises as fs } from 'node:fs'
import type { TransferProgressEvent } from '@shared/types'
import {
  CHUNK_INFLIGHT,
  CHUNK_SIZE,
  CHUNK_TIMEOUT_MS,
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
import { pClose, pFstat, pOpen, pWrite } from './sftpPrimitives'
import {
  checkpoint,
  commitRemotePart,
  discardRemote,
  discardRemoteOnFresh,
  makeReporter,
  readLocalChunk,
  readRemoteTail,
  setRemoteMtime
} from './transferHelpers'
import type { ResumeHooks, TransferControl } from './types'

/**
 * 上传单个文件（本地 → 远端），返回实际写入字节数。
 *
 * 断线续传核心规则：
 * - 全程只写 <目标名>.part，写完才原子改名成目标名；
 * - 断线后回退到连续确认前缀 acked，并用 fstat + 尾部 64KB 指纹校验续接点；
 * - 断线时不删 .part，仅放弃重试或用户取消时清理。
 */
export async function uploadFileChunked(
  sftp: SFTPWrapper,
  ctl: TransferControl,
  localPath: string,
  remotePath: string,
  onBytes: (transferred: number, total: number) => void,
  hooks?: ResumeHooks
): Promise<number> {
  const local = await fs.open(localPath, 'r')
  let conn = sftp
  let handle: Buffer | null = null
  let total = 0
  let pos = 0
  let acked = 0
  let attempts = 0
  const deadline = Date.now() + RECOVER_DEADLINE_MS
  const partPath = partPathOf(remotePath)
  try {
    const st = await local.stat()
    total = st.size
    onBytes(pos, total)
    for (;;) {
      try {
        await checkpoint(ctl)
        handle = await withTimeout(
          pOpen(conn, partPath, pos > 0 ? 'r+' : 'w').catch((err: unknown) => {
            if (pos === 0 || !isMissingEntry(err)) throw err
            pos = 0
            return pOpen(conn, partPath, 'w')
          }),
          META_TIMEOUT_MS,
          '打开远端文件'
        )
        if (pos > 0) {
          const fst = await withTimeout(
            pFstat(conn, handle).catch(() => null),
            META_TIMEOUT_MS,
            '读取远端文件状态'
          )
          const remoteSize = fst && fst.isFile() ? fst.size : 0
          if (remoteSize < pos) {
            pos = remoteSize
          }
          if (pos > 0) {
            const len = Math.min(FINGERPRINT_BYTES, pos)
            const [remoteTail, localTail] = await Promise.all([
              readRemoteTail(conn, handle, pos - len, len),
              readLocalChunk(localPath, pos - len, len)
            ])
            if (!remoteTail.equals(localTail)) {
              await pClose(conn, handle)
              handle = null
              handle = await withTimeout(
                pOpen(conn, partPath, 'w'),
                META_TIMEOUT_MS,
                '重新打开远端文件'
              )
              pos = 0
            }
          }
        }
        acked = pos
        onBytes(pos, total)
        while (pos < total) {
          await checkpoint(ctl)
          const batch: Array<{ pos: number; bytes: number; buf: Buffer }> = []
          for (let i = 0; i < CHUNK_INFLIGHT && pos < total; i += 1) {
            const len = Math.min(CHUNK_SIZE, total - pos)
            const buf = Buffer.allocUnsafe(len)
            const { bytesRead } = await local.read(buf, 0, len, pos)
            if (bytesRead <= 0) break
            batch.push({ pos, bytes: bytesRead, buf })
            pos += bytesRead
            if (bytesRead < len) break
          }
          if (batch.length === 0) break
          const doneFlags = new Array<boolean>(batch.length).fill(false)
          const advance = (): void => {
            for (;;) {
              const i = batch.findIndex((c, k) => doneFlags[k] && c.pos === acked)
              if (i < 0) return
              acked += batch[i].bytes
              doneFlags[i] = false
            }
          }
          await withTimeout(
            Promise.all(
              batch.map((c, i) =>
                pWrite(conn, handle as Buffer, c.buf, 0, c.bytes, c.pos).then((res) => {
                  doneFlags[i] = true
                  advance()
                  return res
                })
              )
            ),
            CHUNK_TIMEOUT_MS,
            '上传分块'
          )
          onBytes(pos, total)
        }
        if (handle) {
          await pClose(conn, handle)
          handle = null
        }
        await commitRemotePart(conn, partPath, remotePath)
        await setRemoteMtime(conn, remotePath, st.atimeMs / 1000, st.mtimeMs / 1000)
        return pos
      } catch (err) {
        if (ctl.cancelled || err instanceof TransferCancelledError) {
          if (handle) await pClose(conn, handle)
          handle = null
          await discardRemote(conn, partPath)
          throw new TransferCancelledError()
        }
        if (err instanceof TransferAbortedError) {
          if (handle) await pClose(conn, handle)
          handle = null
          await discardRemote(conn, partPath)
          throw err
        }
        if (handle) {
          await pClose(conn, handle)
          handle = null
        }
        attempts += 1
        if (!hooks || !isRetryable(err) || attempts > FILE_RETRY_MAX || Date.now() > deadline) {
          await discardRemoteOnFresh(conn, hooks, partPath)
          throw err
        }
        pos = Math.min(pos, acked)
        hooks.notify(
          `连接中断，正在重连后续传（第 ${attempts} 次，已完成 ${formatBytes(pos)} / ${formatBytes(total)}）`
        )
        try {
          conn = await hooks.recover()
        } catch (recoverErr) {
          await discardRemoteOnFresh(conn, hooks, partPath)
          throw recoverErr
        }
        await sleep(RECOVER_POLL_MS)
      }
    }
  } finally {
    if (handle) await pClose(conn, handle)
    await local.close().catch(() => undefined)
  }
}

export async function transferUpload(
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
  const written = await uploadFileChunked(sftp, ctl, ctl.localPath, ctl.remotePath, onBytes, hooks)
  if (!announced) reporter.report(true)
  ctl.transferred = Math.max(written, ctl.total)
  ctl.total = ctl.transferred
}
