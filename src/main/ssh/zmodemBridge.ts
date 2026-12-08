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
import {
  BufferedFileReader,
  BufferedFileWriter,
  commitBufferedReceive,
  resolveZmodemIoMode
} from './zmodemIo'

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
  writer: BufferedFileWriter
  expected: number
  recordId: string
  fileName: string
  size: number
  mtime: number | null
  finishing: boolean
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
  /** 当前接收文件的 flush/close/rename；session_completed 必须等它落定 */
  finishPromise: Promise<void> | null
  /** 已收到 session_completed / result.done，正在等待 finishPromise */
  completing: boolean
  /** completion 是否由 session_completed 触发（需要发 done 状态） */
  completeEmitDone: boolean
  sendFiles: SendFile[]
  sendIndex: number
  sendFd: FileHandle | null
  sendReader: BufferedFileReader | null
  sendRecord: string | null
  fileWrites: Buffer[]
  rawQueue: Buffer[]
  /** pumpCommand 连续产出的 fileWrites / readRequest，由同一个串行循环消费 */
  ioQueue: NativeZmodemPumpResult[]
  processing: boolean
  draining: boolean
  commandQueue: Promise<void>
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
  async feed(
    sessionId: string,
    raw: Buffer,
    hooks: ZmodemBridgeHooks
  ): Promise<{ active: boolean; handled: boolean; passthrough: Buffer }> {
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
        draining: false,
        commandQueue: Promise.resolve(),
        lastEmitAt: 0,
        lastEmitKey: '',
        lastState: null
      }
      this.sessions.set(sessionId, session)
      this.ensureHeartbeat(session)
      const passthrough = await this.consume(session, combined)
      if (!session.detected) this.scheduleSniffCleanup(session)
      return { active: session.detected && !session.done, handled: true, passthrough }
    } else {
      session.hooks = hooks
    }

    if (session.processing || session.draining || session.rawQueue.length > 0) {
      const queued = session.rawQueue.reduce((sum, chunk) => sum + chunk.length, 0)
      if (queued + raw.length > MAX_QUEUED_BYTES) {
        void this.fail(session, 'ZMODEM 接收缓冲超过上限，已中止')
        return { active: true, handled: true, passthrough: Buffer.alloc(0) }
      }
      session.rawQueue.push(Buffer.from(raw))
      return { active: session.detected && !session.done, handled: true, passthrough: Buffer.alloc(0) }
    }

    const passthrough = await this.consume(session, raw)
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
      void this.cancel(session)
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
    void this.cancel(session)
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

  private async consume(session: Session, raw: Buffer): Promise<Buffer> {
    if (session.done) return Buffer.alloc(0)
    let result: NativeZmodemPumpResult
    try {
      result = await this.queueNative(session, () => session.handle.feed(raw))
    } catch (err) {
      void this.fail(session, this.errorText(err))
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
        void this.queueNative(session, () => session.handle.timeout()).then(
          (result) => this.handleResult(session, result),
          (err) => this.fail(session, this.errorText(err))
        )
      } catch (err) {
        void this.fail(session, this.errorText(err))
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
      void (async () => {
        try {
          const pending = await this.queueNative(session, () => session.handle.flushPending())
          if (pending.length > 0) session.hooks.emitBytes?.(Buffer.from(pending))
        } catch {
          /* 句柄可能已关闭 */
        }
        this.cleanupSession(session)
        this.sessions.delete(session.id)
      })()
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

    /*
     * 先入队再处理事件：原生层可能在同一 pump 结果里同时给出
     * file_completed 与最后一批 fileWrites。若先触发 finishReceive，
     * 它会看到“队列为空”而提前 flush/rename，随后这批数据就会撞上
     * “还没有接收目标”。入队后 runIo 的 processing 标志会让收尾等待。
     */
    if (result.fileWrites.length > 0 || result.readRequest) {
      session.ioQueue.push(result)
      void this.runIo(session)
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
          this.startFinishReceive(session)
        } else {
          void this.finishSendFile(session)
        }
      } else if (event.kind === 'session_completed') {
        this.requestComplete(session, true)
      } else if (event.kind === 'aborted') {
        void this.cancel(session)
      } else if (event.kind === 'error') {
        void this.fail(session, event.message ?? 'ZMODEM 协议错误')
      }
    }

    if (result.error) void this.fail(session, result.error)
    if (result.done) this.requestComplete(session, false)

  }

  private async beginReceive(session: Session): Promise<void> {
    if (!session.offer || session.receive || session.done) return
    const offer = session.offer
    session.offer = null
    let dir = session.dir
    if (!dir) {
      dir = (await session.hooks.pickSaveDirectory()) ?? null
      if (!dir) {
        void this.cancel(session)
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
      void this.pumpCommand(session, () => session.handle.skipReceive())
      return
    }

    let fd: FileHandle
    try {
      fd = await openReceiveFile(plan)
    } catch (err) {
      void this.fail(session, `无法创建接收文件：${this.errorText(err)}`)
      return
    }
    const recordId = `zm-${randomUUID()}`
    session.receive = {
      plan,
      fd,
      writer: new BufferedFileWriter(fd, {
        mode: resolveZmodemIoMode(),
        startOffset: plan.offset
      }),
      expected: plan.offset,
      recordId,
      fileName,
      size: offer.size ?? 0,
      mtime: offer.mtime ?? null,
      finishing: false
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
    void this.pumpCommand(session, () => session.handle.acceptReceive(plan.offset))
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
      void this.fail(session, '收到文件数据但还没有接收目标')
      return
    }
    let written = 0
    try {
      for (const chunk of result.fileWrites) {
        const data = Buffer.from(chunk.data)
        written += await receive.writer.write(data, chunk.offset)
      }
      receive.expected = receive.writer.position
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
      await this.pumpCommand(session, () => session.handle.fileWritten(written))
    } catch (err) {
      void this.fail(session, `写入接收文件失败：${this.errorText(err)}`)
    }
  }

  private async finishReceive(session: Session): Promise<void> {
    const receive = session.receive
    if (!receive || receive.finishing) return
    receive.finishing = true
    try {
      /*
       * file_completed 可能就在本轮 runIo 的 pumpCommand 里返回；此时
       * 队列里仍有待写块。必须先等串行队列彻底排空，再 flush 内存缓冲，
       * 否则会把截断的 .part 当成完整文件重命名。
       */
      await this.waitForIoIdle(session)
      if (session.receive !== receive) return
      receive.expected = receive.writer.position
      const finalPath = await commitBufferedReceive(
        receive.writer,
        () => receive.fd.close(),
        () => finishReceiveFile(receive.plan, receive.mtime, this.claimed)
      )
      if (session.receive === receive) session.receive = null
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
      this.resumePendingReceive(session)
    } catch (err) {
      receive.writer.discard()
      if (session.receive === receive) session.receive = null
      await receive.fd.close().catch(() => undefined)
      discardReceiveFile(receive.plan, this.claimed)
      void this.fail(session, `收尾接收文件失败：${this.errorText(err)}`)
    }
  }

  private async beginSend(session: Session): Promise<void> {
    if (session.sendFiles.length > 0 || session.done) return
    const paths = await session.hooks.pickSendFiles()
    if (!paths || paths.length === 0) {
      void this.cancel(session)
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
      void this.cancel(session)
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
    void this.pumpCommand(session, () => session.handle.startSend(infos))
  }

  private async readOutgoingOnce(
    session: Session,
    offset: number,
    maxLen: number
  ): Promise<void> {
    const file = session.sendFiles[session.sendIndex]
    if (!file) {
      void this.fail(session, '没有可发送的文件')
      return
    }
    try {
      if (!session.sendFd) {
        session.sendFd = await open(file.path, 'r')
        session.sendReader = null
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
      if (!session.sendReader) {
        session.sendReader = new BufferedFileReader(session.sendFd, {
          mode: resolveZmodemIoMode()
        })
      }
      const buf = await session.sendReader.read(offset, want)
      if (buf.length < want) throw new Error('读取本地文件提前结束')
      this.emit(session, {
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
      void this.pumpCommand(session, () => session.handle.submitFile(buf))
    } catch (err) {
      void this.fail(session, `读取发送文件失败：${this.errorText(err)}`)
    }
  }

  private finishSendFile(session: Session): void {
    const file = session.sendFiles[session.sendIndex]
    if (!file) return
    const fd = session.sendFd
    session.sendFd = null
    session.sendReader?.close()
    session.sendReader = null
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

  private async pumpCommand(
    session: Session,
    run: () => Promise<NativeZmodemPumpResult>
  ): Promise<void> {
    try {
      // fail() 内部也会走 queueNative(abort)，所以只把 run() 放进串行队列，避免异常路径重入死锁
      const result = await this.queueNative(session, run)
      this.handleResult(session, result)
    } catch (err) {
      await this.fail(session, this.errorText(err))
    }
  }

  private queueNative<T>(session: Session, run: () => Promise<T>): Promise<T> {
    const current = session.commandQueue.catch(() => undefined).then(run)
    session.commandQueue = current.then(
      () => undefined,
      () => undefined
    )
    return current
  }

  private drainQueue(session: Session): void {
    if (session.draining || session.processing || session.done) return
    session.draining = true
    void (async () => {
      try {
        while (!session.processing && !session.done && session.rawQueue.length > 0) {
          const next = session.rawQueue.shift()
          if (!next) return
          /*
           * 必须 await consume：若这一帧产出了 fileWrites / readRequest，
           * handleResult -> runIo 会把 processing 置为 true，循环立即停下，
           * 剩下的原始字节留给 runIo 的 finally 继续排；若只是 ZEOF/控制帧则顺势消费下一帧。
           */
          await this.consume(session, next)
        }
      } finally {
        session.draining = false
        if (!session.processing && !session.done && session.rawQueue.length > 0) {
          this.drainQueue(session)
        }
      }
    })()
  }

  private async cancel(session: Session): Promise<void> {
    if (session.done) return
    let result: NativeZmodemPumpResult | null = null
    try {
      result = await this.queueNative(session, () => session.handle.abort())
    } catch {
      /* 句柄可能已关闭 */
    }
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

  private async fail(session: Session, message: string): Promise<void> {
    if (session.done) return
    try {
      const result = await this.queueNative(session, () => session.handle.abort())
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
      receive.writer.discard()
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

  private scheduleCleanup(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer)
    session.idleTimer = setTimeout(() => {
      if (this.sessions.get(session.id) === session) this.sessions.delete(session.id)
    }, 1500)
    session.idleTimer.unref?.()
  }

  private async waitForIoIdle(session: Session): Promise<void> {
    for (let spin = 0; spin < 20_000; spin += 1) {
      if (!session.processing && session.ioQueue.length === 0) return
      await new Promise<void>((resolve) => setImmediate(resolve))
    }
    throw new Error('等待接收缓冲刷盘超时')
  }

  private startFinishReceive(session: Session): void {
    if (session.finishPromise) return
    const promise = this.finishReceive(session)
    session.finishPromise = promise
    void promise.then(
      () => {
        if (session.finishPromise === promise) session.finishPromise = null
      },
      (err) => {
        if (session.finishPromise === promise) session.finishPromise = null
        void this.fail(session, `收尾接收文件失败：${this.errorText(err)}`)
      }
    )
  }

  /**
   * ZFIN 往往在最后一个 ZEOF 之后立刻到达；此时 finishReceive 可能还在
   * flush/rename。完成态必须等它落定，否则界面先报 done，随后刷盘失败又
   * 被 `session.done` 挡住，用户会看到“完成”但文件已被丢弃。
   */
  private requestComplete(session: Session, emitDone: boolean): void {
    session.completeEmitDone = session.completeEmitDone || emitDone
    if (session.completing) return
    session.completing = true
    /* 极端情况下 ZFIN 与 ZEOF 同批到达且事件顺序反了：先补收尾。 */
    if (session.direction === 'receive' && session.receive) this.startFinishReceive(session)
    const finish = session.finishPromise
    void (async () => {
      if (finish) await finish
      if (session.done) return
      session.done = true
      if (session.completeEmitDone) {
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
      }
      this.scheduleCleanup(session)
    })()
  }

  private resumePendingReceive(session: Session): void {
    if (session.offer && session.confirmed && !session.done && !session.receive) {
      void this.beginReceive(session)
    }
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
