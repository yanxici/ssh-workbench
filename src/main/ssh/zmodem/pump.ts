import { randomUUID } from 'node:crypto'
import type { NativeZmodemPumpResult } from '../../native/types'
import { emitSessionState, errorText } from './helpers'
import { scheduleCleanup } from './lifecycle'
import { beginReceive, startFinishReceive, writeIncomingOnce } from './receiveOps'
import { finishSendFile, readOutgoingOnce } from './sendOps'
import type { Session, ZmodemOps } from './types'

export function consumeRaw(session: Session, raw: Buffer, ops: ZmodemOps): Buffer {
  if (session.done) return Buffer.from(raw)
  let result: NativeZmodemPumpResult
  try {
    result = session.handle.feed(raw)
  } catch (err) {
    ops.fail(session, errorText(err))
    return Buffer.alloc(0)
  }
  handlePumpResult(session, result, ops)
  return Buffer.from(result.passthrough)
}

export function handlePumpResult(
  session: Session,
  result: NativeZmodemPumpResult,
  ops: ZmodemOps
): void {
  if (result.direction && !session.detected) {
    session.detected = true
    session.direction = result.direction
    session.confirmId = randomUUID()
    emitSessionState(
      session,
      {
        sessionId: session.id,
        phase: 'detected',
        direction: session.direction,
        bytesDone: 0,
        bytesTotal: 0
      },
      true
    )
    session.hooks.emitConfirm({
      requestId: session.confirmId,
      sessionId: session.id,
      direction: session.direction
    })
  }

  if (result.toServer.length > 0) {
    session.hooks.sendToServer(Buffer.from(result.toServer))
  }

  /*
   * 先入队再处理事件：原生层可能在同一 pump 结果里同时给出
   * file_completed 与最后一批 fileWrites。若先触发 finishReceive，
   * 它会看到“队列为空”而提前 flush/rename，随后这批数据就会撞上
   * “还没有接收目标”。入队后 runIo 的 processing 标志会让收尾等待。
   */
  if (result.fileWrites.length > 0 || result.readRequest) {
    session.ioQueue.push(result)
    void runIo(session, ops)
  }

  for (const event of result.events) {
    if (event.kind === 'offer' && event.file && session.direction === 'receive') {
      session.offer = event.file
      session.receiveIndex += 1
      emitSessionState(
        session,
        {
          sessionId: session.id,
          phase: session.confirmed ? 'active' : 'detected',
          direction: 'receive',
          fileName: ops.deps.safeFileName(event.file.name),
          bytesDone: 0,
          bytesTotal: event.file.size ?? 0,
          fileIndex: session.receiveIndex,
          fileCount: session.receiveIndex
        },
        true
      )
      if (session.confirmed) void beginReceive(session, ops)
    } else if (event.kind === 'file_completed') {
      if (session.direction === 'receive') {
        startFinishReceive(session, ops)
      } else {
        void finishSendFile(session, ops)
      }
    } else if (event.kind === 'session_completed') {
      requestComplete(session, true, ops)
    } else if (event.kind === 'aborted') {
      ops.cancel(session)
    } else if (event.kind === 'error') {
      ops.fail(session, event.message ?? 'ZMODEM 协议错误')
    }
  }

  if (result.error) ops.fail(session, result.error)
  if (result.done) requestComplete(session, false, ops)
}

export function pumpCommand(
  session: Session,
  run: () => NativeZmodemPumpResult,
  ops: ZmodemOps
): void {
  try {
    handlePumpResult(session, run(), ops)
  } catch (err) {
    ops.fail(session, errorText(err))
  }
}

/**
 * 单写/单读串行队列。
 *
 * pumpCommand 可能在一轮里连续产出 fileWrites / readRequest（例如
 * fileWritten 立刻又带下一块）。旧实现用 `void writeIncoming()` 递归，
 * 外层 finally 会先清掉 processing 并 drainQueue，两路 fd.write 就并发
 * 踩 receive.expected。这里把每一轮的缓冲结果排队，由一个循环彻底
 * 消费干净后才释放 processing。
 */
export async function runIo(session: Session, ops: ZmodemOps): Promise<void> {
  if (session.processing || session.done) return
  session.processing = true
  try {
    while (!session.done) {
      const next = session.ioQueue.shift()
      if (!next) break
      if (next.fileWrites.length > 0) {
        await writeIncomingOnce(session, next, ops)
      } else if (next.readRequest) {
        await readOutgoingOnce(session, next.readRequest.offset, next.readRequest.maxLen, ops)
      }
    }
  } finally {
    session.processing = false
    if (!session.done && session.ioQueue.length > 0) {
      void runIo(session, ops)
    } else {
      drainQueue(session, ops)
    }
  }
}

export function drainQueue(session: Session, ops: ZmodemOps): void {
  while (!session.processing && !session.done && session.rawQueue.length > 0) {
    const next = session.rawQueue.shift()
    if (!next) return
    consumeRaw(session, next, ops)
    /*
     * consume 产出了 fileWrites / readRequest 时 runIo 已把 processing
     * 置为 true，剩下的原始字节交给 runIo 的 finally 再排；若这一帧只是
     * ZEOF/控制帧、没有文件 I/O，则必须继续喂下一帧，否则队列会停在这里。
     */
  }
}

/**
 * ZFIN 往往在最后一个 ZEOF 之后立刻到达；此时 finishReceive 可能还在
 * flush/rename。完成态必须等它落定，否则界面先报 done，随后刷盘失败又
 * 被 `session.done` 挡住，用户会看到“完成”但文件已被丢弃。
 */
export function requestComplete(
  session: Session,
  emitDone: boolean,
  ops: ZmodemOps
): void {
  session.completeEmitDone = session.completeEmitDone || emitDone
  if (session.completing) return
  session.completing = true
  /* 极端情况下 ZFIN 与 ZEOF 同批到达且事件顺序反了：先补收尾。 */
  if (session.direction === 'receive' && session.receive) startFinishReceive(session, ops)
  const finish = session.finishPromise
  void (async () => {
    if (finish) await finish
    if (session.done) return
    session.done = true
    if (session.completeEmitDone) {
      emitSessionState(
        session,
        {
          ...(session.lastState ?? {
            sessionId: session.id,
            direction: session.direction ?? 'receive',
            bytesDone: 0,
            bytesTotal: 0
          }),
          phase: 'done',
          message: undefined,
          messageKey: undefined
        },
        true
      )
    }
    scheduleCleanup(session, ops.sessions)
  })()
}
