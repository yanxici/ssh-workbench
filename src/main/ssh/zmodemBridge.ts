import { randomUUID } from 'node:crypto'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'
import type {
  TransferRecord,
  ZmodemConfirmEvent,
  ZmodemDirection,
  ZmodemStateEvent
} from '@shared/types'
import { createZmodemSessionNative } from '../native'
import type {
  NativeZmodemFileInfo,
  NativeZmodemPumpResult,
  NativeZmodemSessionHandle
} from '../native/types'
import { upsertRecord } from '../store/transferRecord'
import {
  discardReceiveFile,
  finishReceiveFile,
  openReceiveFile,
  planReceive,
  safeFileName,
  type ReceivePlan
} from './zmodemFiles'

export interface ZmodemIdentity {
  connectionId?: string
  connectionName?: string
  target?: string
}

export interface ZmodemBridgeHooks {
  sendToServer: (bytes: Buffer) => void
  emitState: (state: ZmodemStateEvent) => void
  emitConfirm: (event: ZmodemConfirmEvent) => void
  /** 释放嗅探失败会话时，把扣留的普通字节还给终端（可选） */
  emitBytes?: (bytes: Buffer) => void
  pickSaveDirectory: () => Promise<string | undefined>
  pickSendFiles: () => Promise<string[] | undefined>
  identity: () => ZmodemIdentity
}

interface SendFile {
  path: string
  name: string
  size: number
  mtime: number | null
  recordId: string
}

interface ActiveReceive {
  plan: ReceivePlan
  fd: FileHandle
  expected: number
  recordId: string
  fileName: string
  size: number
  mtime: number | null
}

interface Session {
  id: string
  handle: NativeZmodemSessionHandle
  hooks: ZmodemBridgeHooks
  direction: ZmodemDirection | null
  detected: boolean
  confirmed: boolean
  skipExisting: boolean
  done: boolean
  dir: string | null
  confirmId: string | null
  offer: NativeZmodemFileInfo | null
  receive: ActiveReceive | null
  receiveIndex: number
  sendFiles: SendFile[]
  sendIndex: number
  sendFd: FileHandle | null
  sendRecord: string | null
  fileWrites: Buffer[]
  rawQueue: Buffer[]
  /** pumpCommand 连续产出的 fileWrites / readRequest，由同一个串行循环消费 */
  ioQueue: NativeZmodemPumpResult[]
  processing: boolean
  lastEmitAt: number
  lastEmitKey: string
  lastState: ZmodemStateEvent | null
  heartbeat?: NodeJS.Timeout
  idleTimer?: NodeJS.Timeout
}

const EMIT_MS = 150
const MAX_QUEUED_BYTES = 64 * 1024 * 1024
const HEARTBEAT_MS = 3000
/** 终端手敲 `*` 扣留等待后续 `0x18` 的上限：50ms 足以接住同包 TCP 分片，又不影响打字回显 */
const SNIFF_TAIL_FLUSH_MS = 50

/** 只保留 ZMODEM 可能用到的末尾两个 ZPAD，前面的普通星号照常显示 */
function trailingStars(raw: Buffer): number {
  let count = 0
  while (count < raw.length && count < 2 && raw[raw.length - 1 - count] === 0x2a) count += 1
  return count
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
  private readonly claimed = new Set<string>()
  private readonly flushTimers = new Map<string, NodeJS.Timeout>()
  /**
   * 未建原生会话前，JS 只保留帧尾最多两个 `*`。
   * 普通输出不碰 .node；只有出现 0x18 或跨帧星号时才懒建会话。
   */
  private readonly sniffTails = new Map<string, Buffer>()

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
    if (!session) {
      this.clearFlushTimer(sessionId)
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
        this.scheduleTailFlush(sessionId, hooks)
        return { active: false, handled: true, passthrough: raw.subarray(0, raw.length - keep) }
      }
      const handle = createZmodemSessionNative()
      if (!handle) return { active: false, handled: true, passthrough: combined }
      session = {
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
        sendFiles: [],
        sendIndex: 0,
        sendFd: null,
        sendRecord: null,
        fileWrites: [],
        rawQueue: [],
        ioQueue: [],
        processing: false,
        lastEmitAt: 0,
        lastEmitKey: '',
        lastState: null
      }
      this.sessions.set(sessionId, session)
      this.ensureHeartbeat(session)
      const passthrough = this.consume(session, combined)
      if (!session.detected) this.scheduleSniffCleanup(session)
      return { active: session.detected && !session.done, handled: true, passthrough }
    } else {
      session.hooks = hooks
    }

    if (session.processing || session.rawQueue.length > 0) {
      const queued = session.rawQueue.reduce((sum, chunk) => sum + chunk.length, 0)
      if (queued + raw.length > MAX_QUEUED_BYTES) {
        this.fail(session, 'ZMODEM 接收缓冲超过上限，已中止')
        return { active: true, handled: true, passthrough: Buffer.alloc(0) }
      }
      session.rawQueue.push(Buffer.from(raw))
      return { active: session.detected && !session.done, handled: true, passthrough: Buffer.alloc(0) }
    }

    const passthrough = this.consume(session, raw)
    if (!session.detected) this.scheduleSniffCleanup(session)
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
      this.cancel(session)
      return
    }
    session.confirmed = true
    session.skipExisting = skipExisting
    if (session.direction === 'receive') {
      void this.beginReceive(session)
    } else if (session.direction === 'send') {
      void this.beginSend(session)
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
      void this.beginReceive(session)
    }
    return dir
  }

  abort(sessionId: string): void {
    const session = this.sessions.get(sessionId)
    if (!session || session.done) return
    this.cancel(session)
  }

  state(sessionId: string): ZmodemStateEvent | null {
    return this.sessions.get(sessionId)?.lastState ?? null
  }

  drop(sessionId: string): void {
    this.sniffTails.delete(sessionId)
    this.clearFlushTimer(sessionId)
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.cleanupSession(session)
    this.sessions.delete(sessionId)
  }

  private clearFlushTimer(sessionId: string): void {
    const timer = this.flushTimers.get(sessionId)
    if (!timer) return
    clearTimeout(timer)
    this.flushTimers.delete(sessionId)
  }

  private scheduleTailFlush(sessionId: string, hooks: ZmodemBridgeHooks): void {
    this.clearFlushTimer(sessionId)
    const timer = setTimeout(() => {
      this.flushTimers.delete(sessionId)
      const held = this.sniffTails.get(sessionId)
      if (!held) return
      this.sniffTails.delete(sessionId)
      hooks.emitBytes?.(held)
    }, SNIFF_TAIL_FLUSH_MS)
    timer.unref?.()
    this.flushTimers.set(sessionId, timer)
  }

  private consume(session: Session, raw: Buffer): Buffer {
    if (session.done) return Buffer.alloc(0)
    let result: NativeZmodemPumpResult
    try {
      result = session.handle.feed(raw)
    } catch (err) {
      this.fail(session, this.errorText(err))
      return Buffer.alloc(0)
    }
    this.handleResult(session, result)
    return Buffer.from(result.passthrough)
  }

  /**
   * 协议层没有自己的定时器：接收端在等目录/等文件、发送端在末尾等
   * ZACK 时都可能长时间没有入站字节。这里统一做低频心跳。
   *
   * 3 秒是有意的折中：lrzsz 的响应超时通常在 10 秒级，心跳足够早地
   * 重发 ZRINIT；也不会像 150ms 进度节流那样把事件循环塞满。
   */
  private ensureHeartbeat(session: Session): void {
    if (session.heartbeat) return
    session.heartbeat = setInterval(() => {
      if (session.done || !session.detected || session.processing) return
      if (session.rawQueue.length > 0) return
      try {
        this.handleResult(session, session.handle.timeout())
      } catch (err) {
        this.fail(session, this.errorText(err))
      }
    }, HEARTBEAT_MS)
    session.heartbeat.unref?.()
  }

  /**
   * 因为 0x18 / 跨帧星号建了会话但最终没识别成 ZMODEM 时，不能永久
   * 把这个会话留在每帧 N-API 的慢路径上。空闲后把嗅探器扣下的尾部
   * 还给终端，再释放原生句柄。
   */
  private scheduleSniffCleanup(session: Session): void {
    if (session.detected || session.idleTimer) return
    session.idleTimer = setTimeout(() => {
      session.idleTimer = undefined
      if (this.sessions.get(session.id) !== session || session.detected) return
      try {
        const pending = Buffer.from(session.handle.flushPending())
        if (pending.length > 0) {
          session.hooks.emitBytes?.(pending)
        }
      } catch {
        /* 句柄可能已关闭 */
      }
      this.cleanupSession(session)
      this.sessions.delete(session.id)
    }, HEARTBEAT_MS)
    session.idleTimer.unref?.()
  }

  private handleResult(session: Session, result: NativeZmodemPumpResult): void {
    if (result.direction && !session.detected) {
      session.detected = true
      session.direction = result.direction
      session.confirmId = randomUUID()
      this.emit(session, {
        sessionId: session.id,
        phase: 'detected',
        direction: session.direction,
        bytesDone: 0,
        bytesTotal: 0
      }, true)
      session.hooks.emitConfirm({
        requestId: session.confirmId,
        sessionId: session.id,
        direction: session.direction
      })
    }

    if (result.toServer.length > 0) {
      session.hooks.sendToServer(Buffer.from(result.toServer))
    }

    for (const event of result.events) {
      if (event.kind === 'offer' && event.file && session.direction === 'receive') {
        session.offer = event.file
        session.receiveIndex += 1
        this.emit(session, {
          sessionId: session.id,
          phase: session.confirmed ? 'active' : 'detected',
          direction: 'receive',
          fileName: safeFileName(event.file.name),
          bytesDone: 0,
          bytesTotal: event.file.size ?? 0,
          fileIndex: session.receiveIndex,
          fileCount: session.receiveIndex
        }, true)
        if (session.confirmed) void this.beginReceive(session)
      } else if (event.kind === 'file_completed') {
        if (session.direction === 'receive') {
          void this.finishReceive(session)
        } else {
          void this.finishSendFile(session)
        }
      } else if (event.kind === 'session_completed') {
        session.done = true
        this.emit(session, {
          ...(session.lastState ?? {
            sessionId: session.id,
            direction: session.direction ?? 'receive',
            bytesDone: 0,
            bytesTotal: 0
          }),
          phase: 'done',
          message: undefined,
          messageKey: undefined
        }, true)
        this.scheduleCleanup(session)
      } else if (event.kind === 'aborted') {
        this.cancel(session)
      } else if (event.kind === 'error') {
        this.fail(session, event.message ?? 'ZMODEM 协议错误')
      }
    }

    if (result.error) this.fail(session, result.error)
    if (result.done) {
      session.done = true
      this.scheduleCleanup(session)
    }

    if (result.fileWrites.length > 0 || result.readRequest) {
      session.ioQueue.push(result)
      void this.runIo(session)
    }
  }

  private async beginReceive(session: Session): Promise<void> {
    if (!session.offer || session.receive || session.done) return
    const offer = session.offer
    session.offer = null
    let dir = session.dir
    if (!dir) {
      dir = (await session.hooks.pickSaveDirectory()) ?? null
      if (!dir) {
        this.cancel(session)
        return
      }
      session.dir = dir
    }

    const plan = planReceive(
      dir,
      offer.name,
      offer.size ?? null,
      session.skipExisting,
      this.claimed
    )
    const fileName = safeFileName(offer.name)
    if (plan.skip) {
      this.emit(session, {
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
      }, true)
      this.pumpCommand(session, () => session.handle.skipReceive())
      return
    }

    let fd: FileHandle
    try {
      fd = await openReceiveFile(plan)
    } catch (err) {
      this.fail(session, `无法创建接收文件：${this.errorText(err)}`)
      return
    }
    const recordId = `zm-${randomUUID()}`
    session.receive = {
      plan,
      fd,
      expected: plan.offset,
      recordId,
      fileName,
      size: offer.size ?? 0,
      mtime: offer.mtime ?? null
    }
    void this.record(session, {
      id: recordId,
      direction: 'download',
      fileName,
      localPath: plan.finalPath,
      size: offer.size ?? 0,
      transferred: plan.offset,
      status: 'running',
      startedAt: Date.now()
    })
    this.emit(session, {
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
    }, true)
    this.pumpCommand(session, () => session.handle.acceptReceive(plan.offset))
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
  private async runIo(session: Session): Promise<void> {
    if (session.processing || session.done) return
    session.processing = true
    try {
      while (!session.done) {
        const next = session.ioQueue.shift()
        if (!next) break
        if (next.fileWrites.length > 0) {
          await this.writeIncomingOnce(session, next)
        } else if (next.readRequest) {
          await this.readOutgoingOnce(session, next.readRequest.offset, next.readRequest.maxLen)
        }
      }
    } finally {
      session.processing = false
      if (!session.done && session.ioQueue.length > 0) {
        void this.runIo(session)
      } else {
        this.drainQueue(session)
      }
    }
  }

  private async writeIncomingOnce(
    session: Session,
    result: NativeZmodemPumpResult
  ): Promise<void> {
    const receive = session.receive
    if (!receive) {
      this.fail(session, '收到文件数据但还没有接收目标')
      return
    }
    let written = 0
    try {
      for (const chunk of result.fileWrites) {
        const data = Buffer.from(chunk.data)
        if (chunk.offset > receive.expected) {
          throw new Error(`文件偏移不连续：期望 ${receive.expected}，收到 ${chunk.offset}`)
        }
        const skip = Math.max(0, receive.expected - chunk.offset)
        const piece = skip > 0 ? data.subarray(skip) : data
        if (piece.length > 0) {
          await receive.fd.write(piece, 0, piece.length, receive.expected)
          receive.expected += piece.length
          written += piece.length
        }
      }
      this.emit(session, {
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
      this.pumpCommand(session, () => session.handle.fileWritten(written))
    } catch (err) {
      this.fail(session, `写入接收文件失败：${this.errorText(err)}`)
    }
  }

  private async finishReceive(session: Session): Promise<void> {
    const receive = session.receive
    if (!receive) return
    session.receive = null
    try {
      await receive.fd.close()
      const finalPath = await finishReceiveFile(
        receive.plan,
        receive.mtime,
        this.claimed
      )
      void this.record(session, {
        id: receive.recordId,
        direction: 'download',
        fileName: receive.fileName,
        localPath: finalPath,
        size: receive.size,
        transferred: receive.expected,
        status: 'done',
        startedAt: Date.now(),
        finishedAt: Date.now()
      })
      this.emit(session, {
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
      }, true)
    } catch (err) {
      discardReceiveFile(receive.plan, this.claimed)
      this.fail(session, `收尾接收文件失败：${this.errorText(err)}`)
    }
  }

  private async beginSend(session: Session): Promise<void> {
    if (session.sendFiles.length > 0 || session.done) return
    const paths = await session.hooks.pickSendFiles()
    if (!paths || paths.length === 0) {
      this.cancel(session)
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
      this.cancel(session)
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
    this.pumpCommand(session, () => session.handle.startSend(infos))
  }

  private async readOutgoingOnce(
    session: Session,
    offset: number,
    maxLen: number
  ): Promise<void> {
    const file = session.sendFiles[session.sendIndex]
    if (!file) {
      this.fail(session, '没有可发送的文件')
      return
    }
    try {
      if (!session.sendFd) {
        session.sendFd = await open(file.path, 'r')
      }
      if (offset === 0 || session.sendRecord !== file.recordId) {
        session.sendRecord = file.recordId
        void this.record(session, {
          id: file.recordId,
          direction: 'upload',
          fileName: file.name,
          localPath: file.path,
          size: file.size,
          transferred: 0,
          status: 'running',
          startedAt: Date.now()
        })
      }
      /*
       * 0 字节文件没有可读数据。zmodem2 会在 offset >= file_size 时直接
       * 发 ZEOF，正常不会走到这里；即便走到，也不能把 0 读当成「提前
       * 结束」报错，更不能凭空提交一个 1 字节缓冲。
       */
      const want = Math.max(0, Math.min(maxLen, file.size - offset))
      if (want === 0) return
      const buf = Buffer.allocUnsafe(want)
      const { bytesRead } = await session.sendFd.read(buf, 0, buf.length, offset)
      if (bytesRead <= 0) throw new Error('读取本地文件提前结束')
      this.emit(session, {
        sessionId: session.id,
        phase: 'active',
        direction: 'send',
        fileName: file.name,
        bytesDone: offset + bytesRead,
        bytesTotal: file.size,
        fileIndex: session.sendIndex + 1,
        fileCount: session.sendFiles.length,
        transferId: file.recordId,
        localPath: file.path
      })
      this.pumpCommand(session, () => session.handle.submitFile(buf.subarray(0, bytesRead)))
    } catch (err) {
      this.fail(session, `读取发送文件失败：${this.errorText(err)}`)
    }
  }

  private finishSendFile(session: Session): void {
    const file = session.sendFiles[session.sendIndex]
    if (!file) return
    const fd = session.sendFd
    session.sendFd = null
    if (fd) void fd.close().catch(() => undefined)
    void this.record(session, {
      id: file.recordId,
      direction: 'upload',
      fileName: file.name,
      localPath: file.path,
      size: file.size,
      transferred: file.size,
      status: 'done',
      startedAt: Date.now(),
      finishedAt: Date.now()
    })
    this.emit(session, {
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
    }, true)
    session.sendIndex += 1
    session.sendRecord = null
  }

  private pumpCommand(
    session: Session,
    run: () => NativeZmodemPumpResult
  ): void {
    try {
      this.handleResult(session, run())
    } catch (err) {
      this.fail(session, this.errorText(err))
    }
  }

  private drainQueue(session: Session): void {
    if (session.processing || session.done || session.rawQueue.length === 0) return
    const next = session.rawQueue.shift()
    if (next) this.consume(session, next)
  }

  private cancel(session: Session): void {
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
    this.cleanupSession(session)
    this.emit(session, {
      ...(prev ?? {
        sessionId: session.id,
        direction: session.direction ?? 'receive',
        bytesDone: 0,
        bytesTotal: 0
      }),
      phase: 'canceled',
      message: undefined,
      messageKey: 'term.zmodem.canceled'
    }, true)
    this.scheduleCleanup(session)
  }

  private fail(session: Session, message: string): void {
    if (session.done) return
    try {
      const result = session.handle.abort()
      if (result.toServer.length > 0) session.hooks.sendToServer(Buffer.from(result.toServer))
    } catch {
      /* 句柄可能已关闭 */
    }
    const prev = session.lastState
    this.cleanupSession(session)
    this.emit(session, {
      ...(prev ?? {
        sessionId: session.id,
        direction: session.direction ?? 'receive',
        bytesDone: 0,
        bytesTotal: 0
      }),
      phase: 'error',
      message
    }, true)
    this.scheduleCleanup(session)
  }

  private cleanupSession(session: Session): void {
    session.done = true
    if (session.receive) {
      const receive = session.receive
      session.receive = null
      /*
       * Windows 上文件句柄没关就 unlink 必然 EBUSY/EPERM，.part 会留下。
       * 取消路径必须等 close 落地后再删。
       */
      void receive.fd
        .close()
        .catch(() => undefined)
        .finally(() => discardReceiveFile(receive.plan, this.claimed))
      void this.record(session, {
        id: receive.recordId,
        direction: 'download',
        fileName: receive.fileName,
        localPath: receive.plan.finalPath,
        size: receive.size,
        transferred: receive.expected,
        status: 'canceled',
        startedAt: Date.now(),
        finishedAt: Date.now()
      })
    }
    if (session.sendFd) {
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

  private scheduleCleanup(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      if (this.sessions.get(session.id) === session) this.sessions.delete(session.id)
    }, 1500)
    session.idleTimer.unref?.()
  }

  private emit(session: Session, state: ZmodemStateEvent, force = false): void {
    session.lastState = state
    const key = `${state.phase}|${state.direction}|${state.fileName ?? ''}|${state.fileIndex ?? 0}|${state.message ?? ''}`
    const now = Date.now()
    if (force || key !== session.lastEmitKey || now - session.lastEmitAt >= EMIT_MS) {
      session.lastEmitAt = now
      session.lastEmitKey = key
      session.hooks.emitState(state)
    }
  }

  private async record(
    session: Session,
    input: {
      id: string
      direction: 'upload' | 'download'
      fileName: string
      localPath: string
      size: number
      transferred: number
      status: TransferRecord['status']
      startedAt: number
      finishedAt?: number
    }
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
      startedAt: input.startedAt,
      finishedAt: input.finishedAt
    }
    await upsertRecord(record).catch(() => undefined)
  }

  private errorText(err: unknown): string {
    return err instanceof Error ? err.message : String(err)
  }
}

export const zmodemManager = new ZmodemManager()

export const zmodemConstants = { EMIT_MS, MAX_QUEUED_BYTES }
