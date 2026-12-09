import { randomUUID } from 'node:crypto'
import type { FileHandle } from 'node:fs/promises'
import type { NativeZmodemPumpResult } from '../../native/types'
import { emitSessionState, errorText, waitForIoIdle, writeTransferRecord } from './helpers'
import type { Session, ZmodemOps } from './types'

export async function beginReceive(session: Session, ops: ZmodemOps): Promise<void> {
  if (!session.offer || session.receive || session.done) return
  const offer = session.offer
  session.offer = null
  let dir = session.dir
  if (!dir) {
    dir = (await session.hooks.pickSaveDirectory()) ?? null
    if (!dir) {
      ops.cancel(session)
      return
    }
    session.dir = dir
  }

  const plan = ops.deps.planReceive(
    dir,
    offer.name,
    offer.size ?? null,
    session.skipExisting,
    ops.claimed
  )
  const fileName = ops.deps.safeFileName(offer.name)
  if (plan.skip) {
    emitSessionState(
      session,
      {
        sessionId: session.id,
        phase: 'active',
        direction: 'receive',
        fileName,
        bytesDone: offer.size ?? 0,
        bytesTotal: offer.size ?? 0,
        fileIndex: session.receiveIndex,
        fileCount: session.receiveIndex,
        localPath: plan.finalPath,
        messageKey: 'term.zmodem.fileSkippedSingle'
      },
      true
    )
    ops.pumpCommand(session, () => session.handle.skipReceive())
    return
  }

  let fd: FileHandle
  try {
    fd = await ops.deps.openReceiveFile(plan)
  } catch (err) {
    ops.fail(session, `无法创建接收文件：${errorText(err)}`)
    return
  }
  const recordId = `zm-${randomUUID()}`
  session.receive = {
    plan,
    fd,
    writer: ops.deps.createWriter(fd, plan.offset),
    expected: plan.offset,
    recordId,
    fileName,
    size: offer.size ?? 0,
    mtime: offer.mtime ?? null,
    finishing: false
  }
  void writeTransferRecord(
    session,
    {
      id: recordId,
      direction: 'download',
      fileName,
      localPath: plan.finalPath,
      size: offer.size ?? 0,
      transferred: plan.offset,
      status: 'running',
      startedAt: Date.now()
    },
    ops.deps.upsertRecord
  )
  emitSessionState(
    session,
    {
      sessionId: session.id,
      phase: 'active',
      direction: 'receive',
      fileName,
      bytesDone: plan.offset,
      bytesTotal: offer.size ?? 0,
      fileIndex: session.receiveIndex,
      fileCount: session.receiveIndex,
      transferId: recordId,
      localPath: plan.finalPath
    },
    true
  )
  ops.pumpCommand(session, () => session.handle.acceptReceive(plan.offset))
}

export async function writeIncomingOnce(
  session: Session,
  result: NativeZmodemPumpResult,
  ops: ZmodemOps
): Promise<void> {
  const receive = session.receive
  if (!receive) {
    ops.fail(session, '收到文件数据但还没有接收目标')
    return
  }
  let written = 0
  try {
    for (const chunk of result.fileWrites) {
      const data = Buffer.from(chunk.data)
      written += await receive.writer.write(data, chunk.offset)
    }
    receive.expected = receive.writer.position
    emitSessionState(session, {
      sessionId: session.id,
      phase: 'active',
      direction: 'receive',
      fileName: receive.fileName,
      bytesDone: receive.expected,
      bytesTotal: Math.max(receive.size, receive.expected),
      fileIndex: session.receiveIndex,
      fileCount: session.receiveIndex,
      transferId: receive.recordId,
      localPath: receive.plan.finalPath
    })
    ops.pumpCommand(session, () => session.handle.fileWritten(written))
  } catch (err) {
    ops.fail(session, `写入接收文件失败：${errorText(err)}`)
  }
}

export async function finishReceive(session: Session, ops: ZmodemOps): Promise<void> {
  const receive = session.receive
  if (!receive || receive.finishing) return
  receive.finishing = true
  try {
    /*
     * file_completed 可能就在本轮 runIo 的 pumpCommand 里返回；此时
     * 队列里仍有待写块。必须先等串行队列彻底排空，再 flush 内存缓冲，
     * 否则会把截断的 .part 当成完整文件重命名。
     */
    await waitForIoIdle(session)
    if (session.receive !== receive) return
    receive.expected = receive.writer.position
    const finalPath = await ops.deps.commitBufferedReceive(
      receive.writer,
      () => receive.fd.close(),
      () => ops.deps.finishReceiveFile(receive.plan, receive.mtime, ops.claimed)
    )
    if (session.receive === receive) session.receive = null
    void writeTransferRecord(
      session,
      {
        id: receive.recordId,
        direction: 'download',
        fileName: receive.fileName,
        localPath: finalPath,
        size: receive.size,
        transferred: receive.expected,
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
        direction: 'receive',
        fileName: receive.fileName,
        bytesDone: receive.expected,
        bytesTotal: Math.max(receive.size, receive.expected),
        fileIndex: session.receiveIndex,
        fileCount: session.receiveIndex,
        transferId: receive.recordId,
        localPath: finalPath,
        messageKey: 'term.zmodem.done'
      },
      true
    )
    resumePendingReceive(session, ops)
  } catch (err) {
    receive.writer.discard()
    if (session.receive === receive) session.receive = null
    await receive.fd.close().catch(() => undefined)
    ops.deps.discardReceiveFile(receive.plan, ops.claimed)
    ops.fail(session, `收尾接收文件失败：${errorText(err)}`)
  }
}

export function startFinishReceive(session: Session, ops: ZmodemOps): void {
  if (session.finishPromise) return
  const promise = finishReceive(session, ops)
  session.finishPromise = promise
  void promise.then(
    () => {
      if (session.finishPromise === promise) session.finishPromise = null
    },
    (err) => {
      if (session.finishPromise === promise) session.finishPromise = null
      ops.fail(session, `收尾接收文件失败：${errorText(err)}`)
    }
  )
}

export function resumePendingReceive(session: Session, ops: ZmodemOps): void {
  if (session.offer && session.confirmed && !session.done && !session.receive) {
    void beginReceive(session, ops)
  }
}
