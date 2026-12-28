import type { NativeZmodemPumpResult } from '../../native/types'
import { emitSessionState, errorText, writeTransferRecord } from './helpers'
import {
  HEARTBEAT_MS,
  SNIFF_TAIL_FLUSH_MS,
  type Session,
  type ZmodemBridgeHooks,
  type ZmodemExternalDeps
} from './types'

export function clearFlushTimer(
  flushTimers: Map<string, NodeJS.Timeout>,
  sessionId: string
): void {
  const timer = flushTimers.get(sessionId)
  if (!timer) return
  clearTimeout(timer)
  flushTimers.delete(sessionId)
}

export function scheduleTailFlush(
  flushTimers: Map<string, NodeJS.Timeout>,
  sniffTails: Map<string, Buffer>,
  sessionId: string,
  hooks: ZmodemBridgeHooks
): void {
  clearFlushTimer(flushTimers, sessionId)
  const timer = setTimeout(() => {
    flushTimers.delete(sessionId)
    const held = sniffTails.get(sessionId)
    if (!held) return
    sniffTails.delete(sessionId)
    hooks.emitBytes?.(held)
  }, SNIFF_TAIL_FLUSH_MS)
  timer.unref?.()
  flushTimers.set(sessionId, timer)
}

/**
 * 协议层没有自己的定时器：接收端在等目录/等文件、发送端在末尾等
 * ZACK 时都可能长时间没有入站字节。这里统一做低频心跳。
 *
 * 3 秒是有意的折中：lrzsz 的响应超时通常在 10 秒级，心跳足够早地
 * 重发 ZRINIT；也不会像 150ms 进度节流那样把事件循环塞满。
 */
export function ensureHeartbeat(
  session: Session,
  onResult: (session: Session, result: NativeZmodemPumpResult) => void,
  onFail: (session: Session, message: string) => void
): void {
  if (session.heartbeat) return
  session.heartbeat = setInterval(() => {
    if (session.done || !session.detected || session.processing) return
    if (session.rawQueue.length > 0) return
    try {
      onResult(session, session.handle.timeout())
    } catch (err) {
      onFail(session, errorText(err))
    }
  }, HEARTBEAT_MS)
  session.heartbeat.unref?.()
}

/**
 * 因为 0x18 / 跨帧星号建了会话但最终没识别成 ZMODEM 时，不能永久
 * 把这个会话留在每帧 N-API 的慢路径上。空闲后把嗅探器扣下的尾部
 * 还给终端，再释放原生句柄。
 */
export function scheduleSniffCleanup(
  session: Session,
  sessions: Map<string, Session>,
  onCleanup: (session: Session) => void
): void {
  if (session.detected || session.idleTimer) return
  session.idleTimer = setTimeout(() => {
    session.idleTimer = undefined
    if (sessions.get(session.id) !== session || session.detected) return
    try {
      const pending = Buffer.from(session.handle.flushPending())
      if (pending.length > 0) {
        session.hooks.emitBytes?.(pending)
      }
    } catch {
      /* 句柄可能已关闭 */
    }
    onCleanup(session)
    sessions.delete(session.id)
  }, HEARTBEAT_MS)
  session.idleTimer.unref?.()
}

export function scheduleCleanup(
  session: Session,
  sessions: Map<string, Session>
): void {
  if (session.idleTimer) clearTimeout(session.idleTimer)
  session.idleTimer = setTimeout(() => {
    if (sessions.get(session.id) === session) sessions.delete(session.id)
  }, 1500)
  session.idleTimer.unref?.()
}

export function cleanupSession(
  session: Session,
  claimed: Set<string>,
  deps: Pick<ZmodemExternalDeps, 'discardReceiveFile' | 'upsertRecord'>,
  reason: { status: 'canceled' | 'error'; error?: string } = { status: 'canceled' }
): void {
  session.done = true
  if (session.receive) {
    const receive = session.receive
    session.receive = null
    receive.writer.discard()
    /*
     * Windows 上文件句柄没关就 unlink 必然 EBUSY/EPERM，.part 会留下。
     * 取消路径必须等 close 落地后再删。
     */
    void receive.fd
      .close()
      .catch(() => undefined)
      .finally(() => deps.discardReceiveFile(receive.plan, claimed))
    void writeTransferRecord(
      session,
      {
        id: receive.recordId,
        direction: 'download',
        fileName: receive.fileName,
        localPath: receive.plan.finalPath,
        size: receive.size,
        transferred: receive.expected,
        status: reason.status,
        error: reason.error,
        startedAt: Date.now(),
        finishedAt: Date.now()
      },
      deps.upsertRecord
    )
  }
  if (session.sendFd) {
    session.sendReader?.close()
    session.sendReader = null
    void session.sendFd.close().catch(() => undefined)
    session.sendFd = null
  }
  try {
    session.handle.close()
  } catch {
    /* ignore */
  }
  session.rawQueue = []
  session.ioQueue = []
  if (session.heartbeat) clearInterval(session.heartbeat)
  session.heartbeat = undefined
  if (session.idleTimer) clearTimeout(session.idleTimer)
  session.idleTimer = undefined
}

export function cancelSession(
  session: Session,
  sessions: Map<string, Session>,
  claimed: Set<string>,
  deps: Pick<ZmodemExternalDeps, 'discardReceiveFile' | 'upsertRecord'>
): void {
  if (session.done) return
  const result = (() => {
    try {
      return session.handle.abort()
    } catch {
      return null
    }
  })()
  if (result?.toServer?.length) session.hooks.sendToServer(Buffer.from(result.toServer))
  const prev = session.lastState
  cleanupSession(session, claimed, deps, { status: 'canceled' })
  emitSessionState(
    session,
    {
      ...(prev ?? {
        sessionId: session.id,
        direction: session.direction ?? 'receive',
        bytesDone: 0,
        bytesTotal: 0
      }),
      phase: 'canceled',
      message: undefined,
      messageKey: 'term.zmodem.canceled'
    },
    true
  )
  scheduleCleanup(session, sessions)
}

export function failSession(
  session: Session,
  message: string,
  sessions: Map<string, Session>,
  claimed: Set<string>,
  deps: Pick<ZmodemExternalDeps, 'discardReceiveFile' | 'upsertRecord'>
): void {
  if (session.done) return
  try {
    const result = session.handle.abort()
    if (result.toServer.length > 0) session.hooks.sendToServer(Buffer.from(result.toServer))
  } catch {
    /* 句柄可能已关闭 */
  }
  const prev = session.lastState
  cleanupSession(session, claimed, deps, { status: 'error', error: message })
  emitSessionState(
    session,
    {
      ...(prev ?? {
        sessionId: session.id,
        direction: session.direction ?? 'receive',
        bytesDone: 0,
        bytesTotal: 0
      }),
      phase: 'error',
      message
    },
    true
  )
  scheduleCleanup(session, sessions)
}
