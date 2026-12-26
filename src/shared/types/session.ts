import type { ConnKind, ConnPhase, ConnStatus } from './connection'

/* ------------------------------------------------------------------ *
 *  会话 / 终端
 * ------------------------------------------------------------------ */

export type LocalShellKind = 'pwsh' | 'powershell' | 'cmd' | 'git-bash' | 'wsl' | 'sh'

export interface LocalShellInfo {
  id: string
  kind: LocalShellKind
  label: string
  path: string
  args?: string[]
}

export interface OpenLocalSessionInput {
  sessionId?: string
  shellId?: string
  cwd?: string
  cols?: number
  rows?: number
}

export interface SessionInfo {
  id: string
  connectionId: string
  connectionName: string
  /** 连接类型；缺省按 'ssh' 处理 */
  kind?: ConnKind
  /**
   * SSH 主机（串口会话为空串）。
   * 与 Connection.host 同理：保持必填形状，显示一律用 target。
   */
  host: string
  username: string
  /**
   * 一行显示用的目标描述，取代渲染层到处拼 `${username}@${host}`。
   *
   * SSH 会话是 `user@host`，串口会话是 `COM3 · 115200 8N1`。
   * 以前每个面板各自拼字符串，串口接进来之后这些地方全会显示成
   * `@`（空串拼接），所以统一收到主进程算好、渲染层只负责显示。
   */
  target: string
  title: string
  status: ConnStatus
  /**
   * 连接细分阶段（仅在 status === 'connecting' 时有意义）。
   * 缺省表示未知（老数据 / 串口会话）。
   */
  phase?: ConnPhase
  error?: string
  createdAt: number
  /** 最近一次探测的往返延迟（ms） */
  latencyMs?: number
  cols: number
  rows: number
  /** 本地终端 Shell 信息（仅 kind = 'local' 时有值） */
  shell?: LocalShellInfo
  /**
   * 本地终端当前工作目录（仅 kind = 'local' 时有值）。
   * 记录最终生效的 cwd，方便前端分屏沿用和右键打开目录。
   */
  cwd?: string
  /**
   * 串口会话当前生效的波特率（SSH 会话无此字段）。
   *
   * 单独给一个字段而不是让渲染层从 target 里抠数字：target 是给人看的一整串
   * （`COM3 · 115200 8N1`），而且用户在会话中途可以改速率 —— 那时 target 与
   * 输入框都该跟着变，靠字符串解析会把「改了但显示没改」变成常态故障。
   */
  baudRate?: number
}


/* ------------------------------------------------------------------ *
 *  资源仪表盘（实时监控）
 * ------------------------------------------------------------------ */

/** 一次采样的指标快照（字段缺省 = 该设备不支持或首次基准未建立） */
export interface MetricsSample {
  ts: number
  /** CPU 使用率 %（首次采样无基准，缺省） */
  cpuPercent?: number
  memPercent?: number
  memTotalMb?: number
  memUsedMb?: number
  diskPercent?: number
  diskUsedGb?: number
  diskTotalGb?: number
  /** 网络速率 B/s，保留未舍入的差分结果 */
  netRxBps?: number
  netTxBps?: number
  /** 网络速率 KB/s（首次采样无基准，缺省） */
  netRxKbps?: number
  netTxKbps?: number
  /** 温度 ℃ */
  tempC?: number
  load1?: number
}

export interface MetricsEvent {
  sessionId: string
  /** true = 样本推送；false = 停止（error 有值说明是异常停止） */
  running: boolean
  sample?: MetricsSample
  error?: string
}

/** 自动重连的阶段 */
export type ReconnectPhase =
  /** 已安排下一次尝试（等待退避） */
  | 'scheduled'
  /** 正在连接 */
  | 'connecting'
  /** 重连成功 */
  | 'restored'
  /** 本次尝试失败，还会继续重试 */
  | 'failed'
  /** 次数用尽，放弃 */
  | 'gave-up'
  /**
   * 串口专用：设备已拔出，正在等它插回来。
   *
   * 串口不复用上面的退避重试 —— 拔掉线缆时按 1/2/4/8/16 秒去「重试打开一个
   * 不存在的设备」既没有意义，又会在插回的瞬间正好落在长间隔里，让人以为
   * 功能坏了。改成被动等热插拔事件：设备一出现就重开，与人的动作对齐。
   */
  | 'waiting-device'

export interface ReconnectEvent {
  sessionId: string
  phase: ReconnectPhase
  /** 给用户看的一句话 */
  message: string
  /** 第几次尝试（从 1 开始） */
  attempt: number
}

/* ---------- 错误日志 ---------- */

/** 一条错误记录。设计目标是「用户能看懂 + 开发能定位」，不是完整堆栈转储。 */
export interface ErrorEntry {
  id: string
  /** 记录时间 */
  at: number
  /** 严重程度：错误 / 警告 */
  level: 'error' | 'warn'
  /** 来源层：主进程 / 渲染层 / IPC 通道名 */
  source: string
  /** 人话标题，给用户看的（例如「保存连接失败」） */
  title: string
  /** 详细信息：错误消息、通道名、可能的堆栈首行 */
  detail?: string
  /** 发生次数：相同内容只记一条并累加，避免刷屏占满磁盘 */
  count: number
  /** 最近一次发生时间（首次记录时等于 at） */
  lastAt: number
  /** 应用版本，排查时能区分版本差异 */
  version?: string
}

export interface ErrorLogStats {
  total: number
  /** 按来源聚合，用于「哪个模块错得最多」 */
  bySource: Array<{ source: string; count: number }>
}

/** 有界滚动运行日志（runtime.log / runtime.prev.log）读取快照 */
export interface RuntimeLogSnapshot {
  content: string
  activeBytes: number
  prevBytes: number
  maxBytes: number
  truncated: boolean
}

/* ------------------------------------------------------------------ *
 *  会话日志录制
 * ------------------------------------------------------------------ */

/** 一次会话的日志文件：.cast（asciinema cast v2）或 .log（剥了控制码的纯文本） */
export interface SessionLogFile {
  path: string
  /** 文件名，形如 20261014-155401-A区.cast / 20261014-155401-A区.log */
  name: string
  size: number
  mtime: number
  /**
   * 格式。缺省按 'cast' 处理（V2.1.x 及更早只有这一种）。
   *
   * 'cast' 给回放器用；'log' 是给人看、给 grep 用的纯文本 —— 界面据此
   * 决定「回放」按钮能不能点（纯文本没有时间轴，回放没意义）。
   */
  format?: 'cast' | 'log'
}

/** `.cast` 索引元数据：只描述时间轴，不携带事件正文 */
export interface SessionLogMeta {
  version: number
  width: number
  height: number
  title?: string
  /** header 里的录制开始时间（秒） */
  timestamp?: number
  /** 有效事件数（坏行已跳过） */
  events: number
  /** 末尾事件时间（秒） */
  duration: number
  bytes: number
  badLines: number
  engine: 'rust' | 'js'
}

export interface SessionLogEvent {
  /** 文件内事件序号，从 0 开始 */
  index: number
  /** 距录制开始的秒数 */
  t: number
  kind: 'o' | 'i'
  data: string
}

export interface SessionLogChunk {
  events: SessionLogEvent[]
  nextIndex: number
  total: number
  done: boolean
}

export interface SessionLogSession {
  handleId: string
  meta: SessionLogMeta
}

export interface SessionLogReadRequest {
  handleId: string
  /** 事件序号分页（与 from 二选一） */
  start?: number
  /** 时间窗分页（与 start 二选一） */
  from?: number
  limit: number
}

export interface LatencyEvent {
  sessionId: string
  ms: number
}

/** 会话状态推送 */
export interface SessionStatusEvent {
  sessionId: string
  status: ConnStatus
  error?: string
  /** 连接阶段（仅 connecting 时有值） */
  phase?: ConnPhase
  /**
   * 本地终端当前工作目录（仅 kind='local'）。
   * Shell 通过 OSC 7 / OSC 9;9 上报目录变化时，主进程校验目录存在后以同一状态重发本事件。
   */
  cwd?: string
}

/** 终端数据推送（主进程 -> 渲染进程） */
export interface SessionDataEvent {
  sessionId: string
  data: string
}
