import type { TransferRecord, ZmodemStateEvent } from '@shared/types'
import type { NativeZmodemSessionHandle } from '../../native/types'
import {
  EMIT_MS,
  type Session,
  type TransferRecordInput,
  type ZmodemBridgeHooks
} from './types'

/** 只保留 ZMODEM 可能用到的末尾两个 ZPAD，前面的普通星号照常显示 */
export function trailingStars(raw: Buffer): number {
  let count = 0
  while (count < raw.length && count < 2 && raw[raw.length - 1 - count] === 0x2a) count += 1
  return count
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export function createSession(
  sessionId: string,
  handle: NativeZmodemSessionHandle,
  hooks: ZmodemBridgeHooks
): Session {
  return {
    id: sessionId,
    handle,
    hooks,
    direction: null,
    detected: false,
    confirmed: false,
    skipExisting: true,
    done: false,
    dir: null,
    confirmId: null,
    offer: null,
    receive: null,
    receiveIndex: 0,
    finishPromise: null,
    completing: false,
    completeEmitDone: false,
    sendFiles: [],
    sendIndex: 0,
    sendFd: null,
    sendReader: null,
    sendRecord: null,
    fileWrites: [],
    rawQueue: [],
    ioQueue: [],
    processing: false,
    lastEmitAt: 0,
    lastEmitKey: '',
    lastState: null
  }
}

export function emitSessionState(
  session: Session,
  state: ZmodemStateEvent,
  force = false
): void {
  session.lastState = state
  const key = `${state.phase}|${state.direction}|${state.fileName ?? ''}|${state.fileIndex ?? 0}|${state.message ?? ''}`
  const now = Date.now()
  if (force || key !== session.lastEmitKey || now - session.lastEmitAt >= EMIT_MS) {
    session.lastEmitAt = now
    session.lastEmitKey = key
    session.hooks.emitState(state)
  }
}

export async function writeTransferRecord(
  session: Session,
  input: TransferRecordInput,
  upsert: (record: TransferRecord) => Promise<unknown>
): Promise<void> {
  const record: TransferRecord = {
    id: input.id,
    ...session.hooks.identity(),
    sessionId: session.id,
    direction: input.direction,
    via: 'zmodem',
    localPath: input.localPath,
    remotePath: '',
    fileName: input.fileName,
    size: input.size,
    transferred: input.transferred,
    unit: 'bytes',
    status: input.status,
    error: input.error,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt
  }
  await upsert(record).catch(() => undefined)
}

export async function waitForIoIdle(session: Session): Promise<void> {
  for (let spin = 0; spin < 20_000; spin += 1) {
    if (!session.processing && session.ioQueue.length === 0) return
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  throw new Error('等待接收缓冲刷盘超时')
}
