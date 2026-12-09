import { randomUUID } from 'node:crypto'
import { open, stat } from 'node:fs/promises'
import { basename } from 'node:path'
import type { NativeZmodemFileInfo } from '../../native/types'
import { emitSessionState, errorText, writeTransferRecord } from './helpers'
import type { SendFile, Session, ZmodemOps } from './types'

export async function beginSend(session: Session, ops: ZmodemOps): Promise<void> {
  if (session.sendFiles.length > 0 || session.done) return
  const paths = await session.hooks.pickSendFiles()
  if (!paths || paths.length === 0) {
    ops.cancel(session)
    return
  }
  const files: SendFile[] = []
  for (const path of paths) {
    try {
      const st = await stat(path)
      if (!st.isFile()) continue
      files.push({
        path,
        name: basename(path),
        size: st.size,
        mtime: Math.floor(st.mtimeMs / 1000),
        recordId: `zm-${randomUUID()}`
      })
    } catch {
      /* 选文件后被删/无权限，跳过 */
    }
  }
  if (files.length === 0) {
    ops.cancel(session)
    return
  }
  session.sendFiles = files
  session.sendIndex = 0
  const infos: NativeZmodemFileInfo[] = files.map((file) => ({
    name: file.name,
    size: file.size,
    mtime: file.mtime ?? undefined,
    mode: 0o100_644
  }))
  ops.pumpCommand(session, () => session.handle.startSend(infos))
}

export async function readOutgoingOnce(
  session: Session,
  offset: number,
  maxLen: number,
  ops: ZmodemOps
): Promise<void> {
  const file = session.sendFiles[session.sendIndex]
  if (!file) {
    ops.fail(session, '没有可发送的文件')
    return
  }
  try {
    if (!session.sendFd) {
      session.sendFd = await open(file.path, 'r')
      session.sendReader = null
    }
    if (offset === 0 || session.sendRecord !== file.recordId) {
      session.sendRecord = file.recordId
      void writeTransferRecord(
        session,
        {
          id: file.recordId,
          direction: 'upload',
          fileName: file.name,
          localPath: file.path,
          size: file.size,
          transferred: 0,
          status: 'running',
          startedAt: Date.now()
        },
        ops.deps.upsertRecord
      )
    }
    /*
     * 0 字节文件没有可读数据。zmodem2 会在 offset >= file_size 时直接
     * 发 ZEOF，正常不会走到这里；即便走到，也不能把 0 读当成「提前
     * 结束」报错，更不能凭空提交一个 1 字节缓冲。
     */
    const want = Math.max(0, Math.min(maxLen, file.size - offset))
    if (want === 0) return
    if (!session.sendReader) {
      session.sendReader = ops.deps.createReader(session.sendFd)
    }
    const buf = await session.sendReader.read(offset, want)
    if (buf.length < want) throw new Error('读取本地文件提前结束')
    emitSessionState(session, {
      sessionId: session.id,
      phase: 'active',
      direction: 'send',
      fileName: file.name,
      bytesDone: offset + buf.length,
      bytesTotal: file.size,
      fileIndex: session.sendIndex + 1,
      fileCount: session.sendFiles.length,
      transferId: file.recordId,
      localPath: file.path
    })
    ops.pumpCommand(session, () => session.handle.submitFile(buf))
  } catch (err) {
    ops.fail(session, `读取发送文件失败：${errorText(err)}`)
  }
}

export function finishSendFile(session: Session, ops: ZmodemOps): void {
  const file = session.sendFiles[session.sendIndex]
  if (!file) return
  const fd = session.sendFd
  session.sendFd = null
  session.sendReader?.close()
  session.sendReader = null
  if (fd) void fd.close().catch(() => undefined)
  void writeTransferRecord(
    session,
    {
      id: file.recordId,
      direction: 'upload',
      fileName: file.name,
      localPath: file.path,
      size: file.size,
      transferred: file.size,
      status: 'done',
      startedAt: Date.now(),
      finishedAt: Date.now()
    },
    ops.deps.upsertRecord
  )
  emitSessionState(
    session,
    {
      sessionId: session.id,
      phase: 'done',
      direction: 'send',
      fileName: file.name,
      bytesDone: file.size,
      bytesTotal: file.size,
      fileIndex: session.sendIndex + 1,
      fileCount: session.sendFiles.length,
      transferId: file.recordId,
      localPath: file.path,
      messageKey: 'term.zmodem.done'
    },
    true
  )
  session.sendIndex += 1
  session.sendRecord = null
}
