import type { ZmodemStateEvent } from '@shared/types'
import { createZmodemSessionNative } from '../native'
import { upsertRecord } from '../store/transferRecord'
import {
  discardReceiveFile,
  finishReceiveFile,
  openReceiveFile,
  planReceive,
  safeFileName
} from './zmodemFiles'
import {
  BufferedFileReader,
  BufferedFileWriter,
  commitBufferedReceive,
  resolveZmodemIoMode
} from './zmodemIo'
import { createSession, trailingStars } from './zmodem/helpers'
import {
  cancelSession,
  cleanupSession,
  clearFlushTimer,
  ensureHeartbeat,
  failSession,
  scheduleSniffCleanup,
  scheduleTailFlush
} from './zmodem/lifecycle'
import { consumeRaw, handlePumpResult, pumpCommand } from './zmodem/pump'
import { beginReceive } from './zmodem/receiveOps'
import { beginSend } from './zmodem/sendOps'
import {
  EMIT_MS,
  MAX_QUEUED_BYTES,
  type Session,
  type ZmodemBridgeHooks,
  type ZmodemExternalDeps,
  type ZmodemOps
} from './zmodem/types'

export type { ZmodemBridgeHooks, ZmodemIdentity } from './zmodem/types'

const externalDeps: ZmodemExternalDeps = {
  upsertRecord,
  planReceive,
  openReceiveFile,
  finishReceiveFile,
  discardReceiveFile,
  safeFileName,
  createWriter: (fd, startOffset) =>
    new BufferedFileWriter(fd, {
      mode: resolveZmodemIoMode(),
      startOffset
    }),
  createReader: (fd) =>
    new BufferedFileReader(fd, {
      mode: resolveZmodemIoMode()
    }),
  commitBufferedReceive
}

/**
 * 每个终端会话一份 ZMODEM 桥。
 *
 * 为什么不再把 raw 发给渲染层：协议状态、确认、落盘都只需要主进程里的
 * 原始字节；每帧多一次 base64 + IPC 会让几十 MB 的传输把主线程 CPU
 * 全花在编码上，也把「二进制不能过一次字符串解码」的风险留在链路里。
 */
class ZmodemManager {
  private readonly sessions = new Map<string, Session>()
  private readonly finishedStates = new Map<string, { state: ZmodemStateEvent; timer: NodeJS.Timeout }>()
  private readonly claimed = new Set<string>()
  private readonly flushTimers = new Map<string, NodeJS.Timeout>()
  /**
   * 未建原生会话前，JS 只保留帧尾最多两个 `*`。
   * 普通输出不碰 .node；只有出现 0x18 或跨帧星号时才懒建会话。
   */
  private readonly sniffTails = new Map<string, Buffer>()

  private readonly ops: ZmodemOps = {
    sessions: this.sessions,
    claimed: this.claimed,
    deps: externalDeps,
    cancel: (session) => cancelSession(session, this.sessions, this.claimed, externalDeps),
    fail: (session, message) =>
      failSession(session, message, this.sessions, this.claimed, externalDeps),
    pumpCommand: (session, run) => pumpCommand(session, run, this.ops)
  }

  /**
   * 喂入原始输出。返回是否需要抑制本帧的普通终端文本。
   *
   * 未命中握手时完全透明：字节仍由上层按原样写终端；命中后由本类接管，
   * 渲染层再也看不到协议帧。
   */
  feed(
    sessionId: string,
    raw: Buffer,
    hooks: ZmodemBridgeHooks
  ): { active: boolean; handled: boolean; passthrough: Buffer } {
    if (raw.length === 0) {
      return {
        active: this.isActive(sessionId),
        handled: this.sessions.has(sessionId),
        passthrough: Buffer.alloc(0)
      }
    }
    let session = this.sessions.get(sessionId)
    if (session?.done) {
      // 保留 1.5s 终态快照供 UI 查询，但立刻摘除已结束会话，避免吞掉提示符或阻挡下次 ZMODEM 握手
      this.archiveFinished(session)
      if (session.idleTimer) clearTimeout(session.idleTimer)
      this.sessions.delete(sessionId)
      session = undefined
    }
    if (!session) {
      clearFlushTimer(this.flushTimers, sessionId)
      const tail = this.sniffTails.get(sessionId)
      const combined = tail ? Buffer.concat([tail, raw]) : raw
      this.sniffTails.delete(sessionId)
      /*
       * 快筛：既没有跨帧星号、也没有 ZDLE，就完全绕开原生层。
       * 普通 SSH 输出因此不加载 .node、不建心跳、不跨 N-API。
       */
      if (!tail && !raw.includes(0x18)) {
        const keep = trailingStars(raw)
        if (keep === 0) return { active: false, handled: false, passthrough: Buffer.alloc(0) }
        this.sniffTails.set(sessionId, Buffer.from(raw.subarray(raw.length - keep)))
        scheduleTailFlush(this.flushTimers, this.sniffTails, sessionId, hooks)
        return { active: false, handled: true, passthrough: raw.subarray(0, raw.length - keep) }
      }
      const handle = createZmodemSessionNative()
      if (!handle) return { active: false, handled: true, passthrough: combined }
      session = createSession(sessionId, handle, hooks)
      this.sessions.set(sessionId, session)
      ensureHeartbeat(
        session,
        (target, result) => handlePumpResult(target, result, this.ops),
        (target, message) => this.ops.fail(target, message)
      )
      const passthrough = consumeRaw(session, combined, this.ops)
      if (!session.detected) {
        scheduleSniffCleanup(session, this.sessions, (target) =>
          cleanupSession(target, this.claimed, externalDeps)
        )
      }
      return { active: session.detected && !session.done, handled: true, passthrough }
    } else {
      session.hooks = hooks
    }

    if (session.processing || session.rawQueue.length > 0) {
      const queued = session.rawQueue.reduce((sum, chunk) => sum + chunk.length, 0)
      if (queued + raw.length > MAX_QUEUED_BYTES) {
        this.ops.fail(session, 'ZMODEM 接收缓冲超过上限，已中止')
        return { active: true, handled: true, passthrough: Buffer.alloc(0) }
      }
      session.rawQueue.push(Buffer.from(raw))
      return { active: session.detected && !session.done, handled: true, passthrough: Buffer.alloc(0) }
    }

    const passthrough = consumeRaw(session, raw, this.ops)
    if (!session.detected) {
      scheduleSniffCleanup(session, this.sessions, (target) =>
        cleanupSession(target, this.claimed, externalDeps)
      )
    }
    return { active: session.detected && !session.done, handled: true, passthrough }
  }

  isActive(sessionId: string): boolean {
    const session = this.sessions.get(sessionId)
    return !!session && session.detected && !session.done
  }

  /** 传输中吞掉普通按键；Ctrl-C 作为明确中止入口。 */
  interceptInput(sessionId: string, data: string): boolean {
    const session = this.sessions.get(sessionId)
    if (!session || session.done || !session.detected) return false
    if (data.includes('\x03')) {
      this.abort(sessionId)
    }
    return true
  }

  confirm(requestId: string, accepted: boolean, skipExisting = true): void {
    const session = [...this.sessions.values()].find((item) => item.confirmId === requestId)
    if (!session || session.done) return
    session.confirmId = null
    if (!accepted) {
      this.ops.cancel(session)
      return
    }
    session.confirmed = true
    session.skipExisting = skipExisting
    if (session.direction === 'receive') {
      void beginReceive(session, this.ops)
    } else if (session.direction === 'send') {
      void beginSend(session, this.ops)
    }
  }

  /** 返回新目录；用户取消或会话已结束时返回 null。 */
  async chooseDirectory(sessionId: string): Promise<string | null> {
    const session = this.sessions.get(sessionId)
    if (!session || session.done) return null
    const dir = await session.hooks.pickSaveDirectory()
    if (!dir) return null
    session.dir = dir
    if (session.direction === 'receive' && session.confirmed && session.offer) {
      void beginReceive(session, this.ops)
    }
    return dir
  }

  abort(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.done) return
    this.ops.cancel(session)
  }

  state(sessionId: string): ZmodemStateEvent | null {
    return this.sessions.get(sessionId)?.lastState ?? this.finishedStates.get(sessionId)?.state ?? null
  }

  private archiveFinished(session: Session): void {
    const prev = this.finishedStates.get(session.id)
    if (prev) clearTimeout(prev.timer)
    if (!session.lastState) {
      this.finishedStates.delete(session.id)
      return
    }
    const timer = setTimeout(() => {
      const cur = this.finishedStates.get(session.id)
      if (cur?.timer === timer) this.finishedStates.delete(session.id)
    }, 1500)
    timer.unref?.()
    this.finishedStates.set(session.id, { state: session.lastState, timer })
  }

  drop(sessionId: string): void {
    this.sniffTails.delete(sessionId)
    clearFlushTimer(this.flushTimers, sessionId)
    const fin = this.finishedStates.get(sessionId)
    if (fin) {
      clearTimeout(fin.timer)
      this.finishedStates.delete(sessionId)
    }
    const session = this.sessions.get(sessionId)
    if (!session) return
    cleanupSession(session, this.claimed, externalDeps)
    this.sessions.delete(sessionId)
  }
}

export const zmodemManager = new ZmodemManager()

export const zmodemConstants = { EMIT_MS, MAX_QUEUED_BYTES }
