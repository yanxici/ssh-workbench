import { randomUUID } from 'node:crypto'
import type { Client } from 'ssh2'
import type { AppSettings, ConnKind, ConnPhase, ConnStatus, Connection, LocalShellInfo, OpenLocalSessionInput, ReconnectEvent, SerialConfig, SerialPortInfo, SessionInfo } from '@shared/types'
import { beginConnect, beginReconnect, cancelSession, createSessionLifecycleState, markClosed, markReady, normalizeTerminalSize, requestResize, type SessionLifecycleState } from '@shared/stateMachines/sessionLifecycleMachine'
import type { Transport, TransportEvents } from '../transport/types'
import { SerialTransport } from '../transport/serialTransport'
import { LocalPtyTransport } from '../transport/localPtyTransport'
import { listSerialPorts } from '../transport/serialPorts'
import { listLocalShells } from '../native'
import { getConnection, getSettings } from '../store/repository'
import { sshConnectionPool } from './connectionPool'
import { recorder } from './recorder'
import { trzszManager, type TrzszSession } from './trzszBridge'
import { zmodemManager } from './zmodemBridge'
import { getSecret } from '../store/vault'
import { READY_TIMEOUT_MS, createSessionRecord, toSessionInfo, type ConnectOpsContext, type LocalOpsContext, type OutputStreamContext, type ProbeTickerContext, type ReadyWaiter, type ReconnectContext, type ReconnectEntry, type SerialOpsContext, type SerialWaitingEntry, type SessionEvents, type SessionRecord } from './session/types'
import { openLocalSession } from './session/localOps'
import { trackLocalCwd } from './session/localCwd'
import { cleanupRecord, openShell, openSsh, settleReadyWaiters, waitUntilReady } from './session/connectOps'
import { ensureTrzsz, feed, flush } from './session/outputStream'
import { cancelReconnect, resumeSerialSessions, scheduleReconnect, waitForDevice } from './session/reconnectOps'
import { openSerial, sendSerialBreak, setSerialBaudRate } from './session/serialOps'
import { ensureProbeTicker, probeTick, stopProbeTicker } from './session/probeTicker'

export type { SessionEvents }

/**
 * SSH / 串口会话管理薄门面 —— 全部连接行为发生在主进程，渲染进程零直连。
 * 建链/跳板、输出合帧与传输协议、重连与热插拔、串口操作、延迟探针由 session/* 子模块承载。
 */
class SessionManager {
  private sessions = new Map<string, SessionRecord>()
  /** 由 main 入口注入，避免与 sftpManager 形成循环依赖 */
  private sftpPrewarm: ((sessionId: string) => Promise<void>) | null = null
  private onReconnect: ((e: ReconnectEvent) => void) | null = null
  private reconnectState = new Map<string, ReconnectEntry>()
  private reconnectEpoch = new Map<string, number>()
  /** teardown 判定将重连后同步打标，填补 await getSettings() 期间 isReconnecting 窗口（R-C2 坑 C） */
  private pendingReconnect = new Set<string>()
  private serialWaiting = new Map<string, SerialWaitingEntry>()
  private handlers: SessionEvents | null = null
  private onClosed: ((sessionId: string, reason: { byUser: boolean; willReconnect: boolean }) => void) | null = null
  private onConnected: ((sessionId: string, connectionId: string, isReconnect: boolean) => void) | null = null
  private onReconnectGaveUp: ((sessionId: string) => void) | null = null
  private autoReconnectEnabled = true
  private readyWaiters = new Map<string, Set<ReadyWaiter>>()
  private opening = new Set<string>()
  private cancelled = new Set<string>()
  private pendingSizes = new Map<string, { cols: number; rows: number }>()
  private lifecycles = new Map<string, SessionLifecycleState>()
  private serialTransportFactory: ((cfg: SerialConfig, events: TransportEvents) => Transport) | null = null
  private serialPortLister: (() => Promise<SerialPortInfo[]>) | null = null
  private localTransportFactory: ((shell: LocalShellInfo, cwd: string | undefined, events: TransportEvents) => Transport) | null = null
  private localShellLister: (() => LocalShellInfo[]) | null = null
  private probeBusyChecker: ((sessionId: string) => boolean) | null = null

  private readonly outputCtx: OutputStreamContext = {
    sessions: this.sessions,
    getHandlers: () => this.handlers
  }

  private readonly reconnectCtx: ReconnectContext = {
    sessions: this.sessions,
    reconnectState: this.reconnectState,
    reconnectEpoch: this.reconnectEpoch,
    pendingReconnect: this.pendingReconnect,
    pendingSizes: this.pendingSizes,
    serialWaiting: this.serialWaiting,
    cancelled: this.cancelled,
    resumingSerial: false,
    resumeSerialQueued: false,
    getOnReconnect: () => this.onReconnect,
    getOnReconnectGaveUp: () => this.onReconnectGaveUp,
    open: (sessionId, connectionId, cols, rows, serialOverride) =>
      this.open(sessionId, connectionId, cols, rows, serialOverride),
    statusOf: (sessionId) => this.statusOf(sessionId),
    write: (sessionId, data) => this.write(sessionId, data)
  }

  private readonly serialCtx: SerialOpsContext = {
    sessions: this.sessions,
    serialWaiting: this.serialWaiting,
    pendingSizes: this.pendingSizes,
    newRecord: (init) => createSessionRecord(init),
    listPorts: () => this.listPorts(),
    makeSerialTransport: (cfg, events) => this.makeSerialTransport(cfg, events),
    transportEvents: (record) => this.transportEvents(record),
    emitStatus: (record, status, error, phase) => this.emitStatus(record, status, error, phase),
    failRecord: (record, message) => this.failRecord(record, message)
  }

  private readonly localCtx: LocalOpsContext = {
    sessions: this.sessions,
    pendingSizes: this.pendingSizes,
    newRecord: (init) => createSessionRecord(init),
    listShells: () => (this.localShellLister ? this.localShellLister() : listLocalShells()),
    makeLocalTransport: (shell, cwd, events) =>
      this.localTransportFactory
        ? this.localTransportFactory(shell, cwd, events)
        : new LocalPtyTransport({ program: shell.path, args: shell.args, cwd }, events),
    transportEvents: (record) => this.transportEvents(record),
    emitStatus: (record, status, error, phase) => this.emitStatus(record, status, error, phase),
    failRecord: (record, message) => this.failRecord(record, message)
  }

  private readonly connectCtx: ConnectOpsContext = {
    sessions: this.sessions,
    reconnectState: this.reconnectState,
    transportEvents: (record) => this.transportEvents(record),
    emitStatus: (record, status, error, phase) => this.emitStatus(record, status, error, phase),
    failRecord: (record, message) => this.failRecord(record, message),
    teardown: (record, status, error, silent) => this.teardown(record, status, error, silent),
    prewarmSftp: (sessionId) => this.prewarmSftp(sessionId),
    ensureProbeTicker: () => ensureProbeTicker(this.probeCtx),
    getOnConnected: () => this.onConnected
  }

  private readonly probeCtx: ProbeTickerContext = {
    sessions: this.sessions,
    probeTimer: null,
    probeCursor: 0,
    getProbeBusyChecker: () => this.probeBusyChecker,
    getHandlers: () => this.handlers
  }

  setReconnectHandler(fn: (e: ReconnectEvent) => void): void { this.onReconnect = fn }
  setSerialTransportFactory(factory: typeof this.serialTransportFactory): void { this.serialTransportFactory = factory }
  private makeSerialTransport(cfg: SerialConfig, events: TransportEvents): Transport {
    return this.serialTransportFactory
      ? this.serialTransportFactory(cfg, events)
      : new SerialTransport({ config: cfg }, events)
  }
  setSerialPortLister(lister: (() => Promise<SerialPortInfo[]>) | null): void { this.serialPortLister = lister }
  private listPorts(): Promise<SerialPortInfo[]> { return this.serialPortLister ? this.serialPortLister() : listSerialPorts() }
  setLocalTransportFactory(factory: typeof this.localTransportFactory): void { this.localTransportFactory = factory }
  setLocalShellLister(lister: (() => LocalShellInfo[]) | null): void { this.localShellLister = lister }
  setHandlers(handlers: SessionEvents): void { this.handlers = handlers }
  setOnClosed(cb: (sessionId: string, reason: { byUser: boolean; willReconnect: boolean }) => void): void { this.onClosed = cb }
  setOnConnected(cb: (sessionId: string, connectionId: string, isReconnect: boolean) => void): void { this.onConnected = cb }
  setOnReconnectGaveUp(cb: (sessionId: string) => void): void { this.onReconnectGaveUp = cb }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map(toSessionInfo)
  }

  getClient(sessionId: string): Client | undefined {
    return this.sessions.get(sessionId)?.client
  }

  statusOf(sessionId: string): ConnStatus | undefined {
    return this.sessions.get(sessionId)?.status
  }

  kindOf(sessionId: string): ConnKind | undefined {
    return this.sessions.get(sessionId)?.kind
  }

  requireSshClient(sessionId: string): Client {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error('会话不存在或已断开，请先打开连接')
    if (record.kind !== 'ssh') throw new Error('该功能仅支持 SSH 会话，当前会话类型不提供')
    if (!record.client) throw new Error('SSH 连接尚未就绪，请稍后重试')
    return record.client
  }

  waitUntilReady(sessionId: string, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
    return waitUntilReady(this.sessions, this.readyWaiters, sessionId, timeoutMs)
  }

  async open(
    sessionId: string,
    connectionId: string,
    cols: number,
    rows: number,
    serialOverride?: SerialConfig
  ): Promise<void> {
    if (this.sessions.has(sessionId) || this.opening.has(sessionId)) return

    this.opening.add(sessionId)
    const prevSm = this.lifecycles.get(sessionId)
    this.lifecycles.set(sessionId, beginConnect(prevSm?.phase === 'reconnecting' ? prevSm : createSessionLifecycleState()).state)
    let conn: Connection | undefined
    let secret: Awaited<ReturnType<typeof getSecret>>
    let settings: AppSettings
    let pendingSize: { cols: number; rows: number } | undefined
    try {
      conn = await getConnection(connectionId)
      if (!conn) throw new Error('连接不存在，可能已被删除')
      secret = await getSecret(connectionId)
      settings = await getSettings()
      this.autoReconnectEnabled = settings.autoReconnect !== false
    } finally {
      this.opening.delete(sessionId)
      pendingSize = this.lifecycles.get(sessionId)?.pendingResize ?? this.pendingSizes.get(sessionId)
      this.pendingSizes.delete(sessionId)
    }
    if (this.cancelled.delete(sessionId)) return

    const initCols = pendingSize?.cols ?? cols
    const initRows = pendingSize?.rows ?? rows

    if (conn.kind === 'serial') {
      await openSerial(
        this.serialCtx,
        sessionId,
        connectionId,
        conn,
        settings,
        initCols,
        initRows,
        serialOverride
      )
      return
    }
    await openSsh(this.connectCtx, sessionId, connectionId, conn, secret, settings, initCols, initRows)
  }

  private transportEvents(record: SessionRecord): TransportEvents {
    return {
      onData: (raw: Buffer, text: string) => {
        if (record.kind === 'local') trackLocalCwd(record, text, (rec) => this.emitCwd(rec))
        feed(this.outputCtx, record, raw, text)
      },
      onClose: (error?: Error) => {
        if (record.closedByUser) return
        this.teardown(record, error ? 'error' : 'disconnected', error?.message)
      }
    }
  }

  openShell(
    sessionId: string,
    connectionId: string,
    hostSessionId: string,
    cols: number,
    rows: number
  ): Promise<void> {
    return openShell(this.connectCtx, sessionId, connectionId, hostSessionId, cols, rows)
  }

  async openLocal(input: OpenLocalSessionInput = {}): Promise<SessionInfo> {
    const sessionId = input.sessionId?.trim() || randomUUID()
    const existing = this.sessions.get(sessionId)
    if (existing) return toSessionInfo(existing)
    if (this.opening.has(sessionId)) throw new Error('会话正在打开中，请勿重复打开')
    this.opening.add(sessionId)
    this.lifecycles.set(sessionId, beginConnect(createSessionLifecycleState()).state)
    try {
      if (this.cancelled.delete(sessionId)) throw new Error('会话已关闭')
      return await openLocalSession(this.localCtx, sessionId, input)
    } finally {
      this.opening.delete(sessionId)
      this.pendingSizes.delete(sessionId)
    }
  }

  private failRecord(record: SessionRecord, message: string): void {
    record.closed = true
    record.status = 'error'
    record.error = message
    this.emitStatus(record, 'error', message)
    this.cleanup(record)
    if (this.sessions.get(record.id) === record) this.sessions.delete(record.id)
  }

  write(sessionId: string, data: string): void {
    const rec = this.sessions.get(sessionId)
    if (!rec || rec.status !== 'connected') return
    if (rec.kind === 'ssh' && zmodemManager.interceptInput(sessionId, data)) return
    const trzsz = trzszManager.get(sessionId)
    if (trzsz) trzsz.processInput(data)
    else rec.transport?.write(data)
    recorder.appendInput(sessionId, data)
  }

  writeBytes(sessionId: string, data: Buffer): { ok: boolean; reason?: string } {
    const rec = this.sessions.get(sessionId)
    if (!rec || rec.status !== 'connected') return { ok: false, reason: '会话未连接' }
    if (trzszManager.get(sessionId)?.active) return { ok: false, reason: 'trzsz 传输进行中' }
    rec.transport?.writeBytes(data)
    return { ok: true }
  }

  setSerialBaudRate(sessionId: string, baudRate: number): Promise<number> {
    return setSerialBaudRate(this.serialCtx, sessionId, baudRate)
  }

  sendSerialBreak(sessionId: string, durationMs?: number): Promise<void> {
    return sendSerialBreak(this.serialCtx, sessionId, durationMs)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const normalized = normalizeTerminalSize(cols, rows)
    if (!normalized) return
    const { cols: nextCols, rows: nextRows } = normalized
    const curSm = this.lifecycles.get(sessionId)
    if (curSm) this.lifecycles.set(sessionId, requestResize(curSm, nextCols, nextRows).state)
    const rec = this.sessions.get(sessionId)
    if (!rec) {
      const reconn = this.reconnectState.get(sessionId)
      if (reconn) {
        reconn.cols = nextCols
        reconn.rows = nextRows
      }
      const serialWait = this.serialWaiting.get(sessionId)
      if (serialWait) {
        serialWait.cols = nextCols
        serialWait.rows = nextRows
      }
      if (this.lifecycles.get(sessionId)?.pendingResize || this.opening.has(sessionId) || this.pendingReconnect.has(sessionId)) {
        this.pendingSizes.set(sessionId, { cols: nextCols, rows: nextRows })
      }
      return
    }
    rec.cols = nextCols
    rec.rows = nextRows
    trzszManager.get(sessionId)?.setColumns(nextCols)
    rec.transport?.resize(nextCols, nextRows)
  }

  broadcast(sessionIds: string[], data: string): void {
    for (const id of sessionIds) this.write(id, data)
  }

  close(sessionId: string, silent = false): void {
    this.serialWaiting.delete(sessionId)
    this.pendingSizes.delete(sessionId)
    const curSm = this.lifecycles.get(sessionId)
    if (curSm) this.lifecycles.set(sessionId, cancelSession(curSm).state)
    this.cancelReconnect(sessionId)
    const rec = this.sessions.get(sessionId)
    if (!rec) {
      if (this.opening.has(sessionId)) this.cancelled.add(sessionId)
      return
    }
    rec.closedByUser = true
    this.teardown(rec, 'disconnected', undefined, silent)
  }

  closeAll(silent = true): void {
    const ids = new Set<string>([
      ...this.sessions.keys(),
      ...this.serialWaiting.keys(),
      ...this.reconnectState.keys(),
      ...this.pendingReconnect,
      ...this.opening
    ])
    for (const id of ids) {
      try {
        this.close(id, silent)
      } catch (e) {
        console.error(`[session] close ${id} on quit failed:`, e)
      }
    }
    sshConnectionPool.closeAll()
  }

  private teardown(
    record: SessionRecord,
    status: ConnStatus,
    error?: string,
    silent = false
  ): void {
    if (record.closed) return
    record.closed = true
    flush(this.outputCtx, record)
    trzszManager.drop(record.id)
    recorder.stop(record.id)
    this.cleanup(record)
    if (this.sessions.get(record.id) === record) this.sessions.delete(record.id)
    settleReadyWaiters(this.readyWaiters, record.id, status, error)
    const willReconnect =
      !record.closedByUser &&
      record.kind === 'ssh' &&
      (status === 'disconnected' || status === 'error') &&
      this.autoReconnectEnabled
    if (willReconnect) this.pendingReconnect.add(record.id)
    const curSm = this.lifecycles.get(record.id)
    if (curSm) this.lifecycles.set(record.id, (willReconnect ? beginReconnect(curSm) : markClosed(curSm)).state)
    this.onClosed?.(record.id, { byUser: record.closedByUser, willReconnect })
    if (!silent) this.emitStatus(record, status, error)

    if (!record.closedByUser && (status === 'disconnected' || status === 'error')) {
      if (record.kind === 'serial') {
        waitForDevice(this.reconnectCtx, record)
      } else if (record.kind === 'ssh') {
        void scheduleReconnect(this.reconnectCtx, record)
      }
    }
  }

  resumeSerialSessions(): Promise<void> {
    return resumeSerialSessions(this.reconnectCtx)
  }

  isWaitingDevice(sessionId: string): boolean {
    return this.serialWaiting.has(sessionId)
  }

  cancelReconnect(sessionId: string): void {
    cancelReconnect(this.reconnectCtx, sessionId)
  }

  isReconnecting(sessionId: string): boolean {
    return this.reconnectState.has(sessionId) || this.pendingReconnect.has(sessionId)
  }

  private cleanup(record: SessionRecord): void {
    cleanupRecord(this.sessions, () => stopProbeTicker(this.probeCtx), record)
  }

  ensureTrzsz(sessionId: string): TrzszSession | undefined {
    return ensureTrzsz(this.outputCtx, sessionId)
  }

  probeTick(): void {
    probeTick(this.probeCtx)
  }

  setSftpPrewarm(fn: (sessionId: string) => Promise<void>): void {
    this.sftpPrewarm = fn
  }

  setProbeBusyChecker(fn: (sessionId: string) => boolean): void {
    this.probeBusyChecker = fn
  }

  private async prewarmSftp(sessionId: string): Promise<void> {
    const fn = this.sftpPrewarm
    if (!fn) return
    try {
      await fn(sessionId)
    } catch {
      /* 静默：预热失败不影响后续按需挂载 */
    }
  }

  private emitStatus(
    record: SessionRecord,
    status: ConnStatus,
    error?: string,
    phase?: ConnPhase
  ): void {
    record.status = status
    record.phase = status === 'connecting' ? phase : undefined
    record.error = error
    const current = this.sessions.get(record.id)
    if (current && current !== record) return
    settleReadyWaiters(this.readyWaiters, record.id, status, error)
    const curSm = status === 'connected' ? this.lifecycles.get(record.id) : undefined
    if (curSm) {
      const readyRes = markReady(curSm)
      this.lifecycles.set(record.id, readyRes.state)
      const flushAct = readyRes.actions.find((act) => act.type === 'flushResize')
      if (flushAct && (record.cols !== flushAct.cols || record.rows !== flushAct.rows)) {
        record.cols = flushAct.cols
        record.rows = flushAct.rows
        record.transport?.resize(flushAct.cols, flushAct.rows)
      }
    }
    this.handlers?.onStatus(record.id, status, error, record.phase, record.cwd)
  }

  /** 只重发状态事件带上新 cwd；不走 emitStatus，避免重复触发就绪等待与生命周期副作用 */
  private emitCwd(record: SessionRecord): void {
    if (record.closed || this.sessions.get(record.id) !== record) return
    this.handlers?.onStatus(record.id, record.status, record.error, record.phase, record.cwd)
  }
}

export const sessionManager = new SessionManager()
