import type { SshPoolLease } from '../connectionPool'
import type { Client } from 'ssh2'
import type {
  ConnKind,
  ConnPhase,
  ConnStatus,
  LocalShellInfo,
  ReconnectEvent,
  SerialConfig,
  SerialPortInfo,
  SessionInfo,
  ZmodemConfirmEvent,
  ZmodemStateEvent
} from '@shared/types'
import type { Transport, TransportEvents } from '../../transport/types'
import { createAdaptiveFlushState, type AdaptiveFlushState } from '../../util/adaptiveFlush'
import type { TrzszState } from '../trzszBridge'

export interface SessionEvents {
  onData: (sessionId: string, data: string) => void
  /** cwd 仅本地终端有值：随状态一起下发，OSC 7 / 9;9 目录变化也复用这条事件 */
  onStatus: (
    sessionId: string,
    status: ConnStatus,
    error?: string,
    phase?: ConnPhase,
    cwd?: string
  ) => void
  onLatency: (sessionId: string, ms: number) => void
  /** trzsz 传输状态（可选：主进程启动早期可能还没接上） */
  onTrzszState?: (sessionId: string, state: TrzszState) => void
  onZmodemState?: (state: ZmodemStateEvent) => void
  onZmodemConfirm?: (event: ZmodemConfirmEvent) => void
}

export interface SessionRecord {
  id: string
  connectionId: string
  connectionName: string
  kind: ConnKind
  host: string
  username: string
  /** 一行显示用的目标描述，SSH 为 user@host，串口为 COM3 · 115200 8N1 */
  target: string
  status: ConnStatus
  phase?: ConnPhase
  error?: string
  createdAt: number
  cols: number
  rows: number
  latencyMs?: number
  /** 统一的数据通道；open 期间可能为 undefined */
  transport?: Transport
  /** 底层 SSH 连接，仅 kind='ssh' 时有值 */
  client?: Client
  lease?: SshPoolLease
  prewarmTimer?: NodeJS.Timeout
  /** 串口参数快照，仅 kind='serial' 时有值 */
  serialConfig?: SerialConfig
  /** 本地终端 Shell 快照，仅 kind='local' 时有值 */
  shell?: LocalShellInfo
  /** 本地终端工作目录，仅 kind='local' 时有值 */
  cwd?: string
  /** 输出合帧缓冲（已解码文本，原始字节单独暂存给 ZMODEM） */
  pendingText: string[]
  pendingRaw: Buffer[]
  flushState: AdaptiveFlushState
  flushTimer?: NodeJS.Timeout
  /** 最近一段输出尾巴（截断保留），专供跨帧握手识别 */
  tail: string
  /** 上一帧的尾巴快照（跨帧握手重组用），由 trzszFor 写入、flush 读取 */
  handshakeTail: string
  /** 最近输入尾巴与触发 trz/tsz 的时间戳，避免普通输出误报未安装 trz */
  inputTail?: string
  lastTrzszInputAt?: number
  probedAt?: number
  probing?: boolean
  closedByUser: boolean
  /** 已拆除：client 的 close/error 可能在 shell close 之后再触发，防止重复 teardown */
  closed: boolean
  /** cleanup 已执行（失败路径与 teardown 都会调用，需幂等） */
  cleaned: boolean
}

/** 就绪等待者：会话进入 connected 时 resolve，失败/断开/超时时 reject */
export interface ReadyWaiter {
  resolve: () => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export interface ReconnectEntry {
  attempt: number
  timer?: NodeJS.Timeout
  /** 重连时复用的会话信息（record 已被 teardown 删除，只能靠快照） */
  connectionId: string
  title: string
  cols: number
  rows: number
}

export interface SerialWaitingEntry {
  connectionId: string
  title: string
  cols: number
  rows: number
  /** 断开那一刻的串口参数快照（保留在线改过的波特率） */
  serialConfig?: SerialConfig
}

/** 延迟探测：全局一个节拍器，每 1 秒探一个会话并轮转 */
export const PROBE_TICK_MS = 1000
/** 同一会话的最小探测间隔：会话少时给出 5s 级别的新鲜度，会话多时自然被拉长 */
export const PROBE_MIN_GAP_MS = 5000
/** 等待会话就绪的默认上限（连接握手未完成的挂起请求） */
export const READY_TIMEOUT_MS = 30_000
/** 跳板机指纹冲突消息的前缀：describeError 靠它避免再套一层目标机的措辞 */
export const HOSTKEY_MESSAGE_PREFIX = '跳板机主机指纹已变化'

export interface OutputStreamContext {
  sessions: Map<string, SessionRecord>
  getHandlers: () => SessionEvents | null
}

export interface ReconnectContext {
  sessions: Map<string, SessionRecord>
  reconnectState: Map<string, ReconnectEntry>
  reconnectEpoch: Map<string, number>
  pendingReconnect: Set<string>
  pendingSizes: Map<string, { cols: number; rows: number }>
  serialWaiting: Map<string, SerialWaitingEntry>
  cancelled: Set<string>
  resumingSerial: boolean
  resumeSerialQueued: boolean
  getOnReconnect: () => ((e: ReconnectEvent) => void) | null
  getOnReconnectGaveUp: () => ((sessionId: string) => void) | null
  open: (
    sessionId: string,
    connectionId: string,
    cols: number,
    rows: number,
    serialOverride?: SerialConfig
  ) => Promise<void>
  statusOf: (sessionId: string) => ConnStatus | undefined
  write: (sessionId: string, data: string) => void
}

export interface SerialOpsContext {
  sessions: Map<string, SessionRecord>
  serialWaiting: Map<string, SerialWaitingEntry>
  pendingSizes: Map<string, { cols: number; rows: number }>
  newRecord: (init: {
    id: string
    connectionId: string
    connectionName: string
    kind: ConnKind
    host: string
    username: string
    target: string
    cols: number
    rows: number
    latencyMs?: number
    serialConfig?: SerialConfig
  }) => SessionRecord
  listPorts: () => Promise<SerialPortInfo[]>
  makeSerialTransport: (cfg: SerialConfig, events: TransportEvents) => Transport
  transportEvents: (record: SessionRecord) => TransportEvents
  emitStatus: (record: SessionRecord, status: ConnStatus, error?: string, phase?: ConnPhase) => void
  failRecord: (record: SessionRecord, message: string) => void
}

export interface ProbeTickerContext {
  sessions: Map<string, SessionRecord>
  probeTimer: NodeJS.Timeout | null
  probeCursor: number
  getProbeBusyChecker: () => ((sessionId: string) => boolean) | null
  getHandlers: () => SessionEvents | null
}

export interface LocalOpsContext {
  sessions: Map<string, SessionRecord>
  pendingSizes: Map<string, { cols: number; rows: number }>
  consumeCancelled: (sessionId: string) => boolean
  newRecord: (init: SessionRecordInit) => SessionRecord
  listShells: () => LocalShellInfo[]
  makeLocalTransport: (
    shell: LocalShellInfo,
    cwd: string | undefined,
    events: TransportEvents
  ) => Transport
  transportEvents: (record: SessionRecord) => TransportEvents
  emitStatus: (record: SessionRecord, status: ConnStatus, error?: string, phase?: ConnPhase) => void
  failRecord: (record: SessionRecord, message: string) => void
}

export interface ConnectOpsContext {
  sessions: Map<string, SessionRecord>
  reconnectState: Map<string, ReconnectEntry>
  transportEvents: (record: SessionRecord) => TransportEvents
  emitStatus: (record: SessionRecord, status: ConnStatus, error?: string, phase?: ConnPhase) => void
  failRecord: (record: SessionRecord, message: string) => void
  teardown: (record: SessionRecord, status: ConnStatus, error?: string, silent?: boolean) => void
  prewarmSftp: (sessionId: string) => Promise<void>
  ensureProbeTicker: () => void
  getOnConnected: () => ((sessionId: string, connectionId: string, isReconnect: boolean) => void) | null
}

export interface SessionRecordInit {
  id: string
  connectionId: string
  connectionName: string
  kind: ConnKind
  host: string
  username: string
  target: string
  cols: number
  rows: number
  latencyMs?: number
  serialConfig?: SerialConfig
  shell?: LocalShellInfo
}

/** 造一条会话记录（两种 kind 共用的字段初始化） */
export function createSessionRecord(init: SessionRecordInit): SessionRecord {
  return {
    id: init.id,
    connectionId: init.connectionId,
    connectionName: init.connectionName,
    kind: init.kind,
    host: init.host,
    username: init.username,
    target: init.target,
    status: 'connecting',
    createdAt: Date.now(),
    cols: init.cols,
    rows: init.rows,
    latencyMs: init.latencyMs,
    serialConfig: init.serialConfig,
    shell: init['shell'],
    pendingText: [],
    pendingRaw: [],
    flushState: createAdaptiveFlushState(),
    tail: '',
    handshakeTail: '',
    closedByUser: false,
    closed: false,
    cleaned: false
  }
}

export function toSessionInfo(s: SessionRecord): SessionInfo {
  return {
    id: s.id,
    connectionId: s.connectionId,
    connectionName: s.connectionName,
    kind: s.kind,
    host: s.host,
    username: s.username,
    target: s.target,
    title: s.connectionName,
    status: s.status,
    error: s.error,
    createdAt: s.createdAt,
    latencyMs: s.latencyMs,
    cols: s.cols,
    rows: s.rows,
    shell: s['shell'],
    cwd: s['cwd'],
    baudRate: s.serialConfig?.baudRate
  }
}
