/**
 * 会话输出总线：把「主进程推来的字节」与「xterm 是否已挂载」解耦。
 *
 * 为什么需要这一层：EVT_SESSION_DATA 是主进程主动推的，到达时机与
 * TerminalView 的挂载无关。终端还没挂载时，原实现直接
 * `writeSessionData(sessionId, undefined, data)`，而 highlightRuntime 第一行
 * `if (!term) return` —— 字节静默丢失。首屏、懒加载 chunk 下载、StrictMode
 * 双挂载都会踩到这段空窗。
 *
 * 设计要点：
 * - 每会话一条有界 FIFO，上限 256 KB；超限从头部淘汰最旧分片。
 * - 只保留已解码文本：ZMODEM 协议帧已在主进程被截走，渲染层拿到的
 *   永远是普通终端输出，不再需要 base64 原始字节。
 * - 终端就绪后才排空；排空走同一个 sink，顺序不会被打乱。
 * - 本模块不 import 任何 store / xterm，便于在 node 里直接做单元回归。
 */

export interface SessionDataFrame {
  /** 已解码文本（渲染用） */
  data: string
}

export type SessionDataSink = (sessionId: string, frame: SessionDataFrame) => void

/** 单会话缓冲上限：按字符串常驻内存估算（UTF-16 每字符 2 字节） */
export const SESSION_DATA_MAX_BYTES = 256 * 1024

interface QueuedFrame extends SessionDataFrame {
  bytes: number
}

interface ChannelState {
  queue: QueuedFrame[]
  /** 队首游标：用游标代替 shift()，避免每次出队 O(n) 搬移整个数组 */
  head: number
  bytes: number
  ready: boolean
}

const channels = new Map<string, ChannelState>()
let sink: SessionDataSink | null = null

function ensureChannel(sessionId: string): ChannelState {
  let channel = channels.get(sessionId)
  if (!channel) {
    channel = { queue: [], head: 0, bytes: 0, ready: false }
    channels.set(sessionId, channel)
  }
  return channel
}

function frameBytes(data: string): number {
  // 不逐帧 new TextEncoder：输出高峰每秒几百帧，这里估算的是常驻内存而非
  // 线路字节。UTF-16 下字符串 2 字节/字符。
  return data.length * 2
}

/*
 * 游标走过一半或累计 64 帧才真正 splice：单次搬移的代价被摊薄，
 * 同时已出队的帧不会长期挂在数组里占内存。
 */
function compact(channel: ChannelState): void {
  const { queue } = channel
  if (channel.head >= queue.length) {
    queue.length = 0
    channel.head = 0
    return
  }
  if (channel.head >= 64 || channel.head * 2 >= queue.length) {
    queue.splice(0, channel.head)
    channel.head = 0
  }
}

/**
 * 排空一个已就绪会话。先摘掉队列再逐帧派发，避免 sink 内部再次
 * push（理论上不会，但重入会让顺序错乱）。
 */
function drain(sessionId: string, channel: ChannelState): void {
  if (!sink) return
  const { queue } = channel
  // 每轮重读 length：sink 若重入 push，新帧排在末尾，仍按序派发（与原 shift 循环一致）
  while (channel.head < queue.length) {
    const frame = queue[channel.head++]
    channel.bytes -= frame.bytes
    sink(sessionId, { data: frame.data })
  }
  queue.length = 0
  channel.head = 0
  channel.bytes = 0
}

/**
 * 注册真正的派发器（App 里负责 ZMODEM 路由 + 终端写入）。
 *
 * 传入时会立刻排空所有已就绪会话：TerminalView 的 effect 先于 App 的
 * effect 执行，首帧若在 sink 注册前就绪，帧会停在队列里，这里补一次。
 */
export function setSessionDataSink(next: SessionDataSink | null): void {
  sink = next
  if (!next) return
  for (const [sessionId, channel] of channels) {
    if (channel.ready) drain(sessionId, channel)
  }
}

/** 终端已挂载：之后到达的帧直接派发，并排空积压。 */
export function markSessionReady(sessionId: string): void {
  const channel = ensureChannel(sessionId)
  channel.ready = true
  drain(sessionId, channel)
}

/** 主进程输出入口：未就绪则入队，就绪则直通。 */
export function pushSessionData(
  sessionId: string,
  frame: { data: string }
): void {
  const channel = ensureChannel(sessionId)
  if (channel.ready && sink) {
    // 快路径直接透传：调用方的 frame 形状已满足 SessionDataFrame，不再每帧多分配一个对象
    sink(sessionId, frame)
    return
  }
  const data = frame.data
  const queued: QueuedFrame = { data, bytes: frameBytes(data) }
  channel.queue.push(queued)
  channel.bytes += queued.bytes
  /*
   * 淘汰从头部开始：终端长时间不就绪时（例如 chunk 一直没下载完），
   * 保留最近的输出比保留最早的更有用；回滚缓冲本来也只保留近期内容。
   */
  const { queue } = channel
  let evicted = false
  while (channel.bytes > SESSION_DATA_MAX_BYTES && channel.head < queue.length) {
    channel.bytes -= queue[channel.head++].bytes
    evicted = true
  }
  if (evicted) compact(channel)
}

/** 会话关闭 / 终端卸载：清空状态，防止 id 复用后重放旧字节。 */
export function forgetSessionData(sessionId: string): void {
  channels.delete(sessionId)
}

/** 该会话当前积压字节数（回归脚本与诊断用） */
export function sessionDataPendingBytes(sessionId: string): number {
  return channels.get(sessionId)?.bytes ?? 0
}

export function isSessionDataReady(sessionId: string): boolean {
  return channels.get(sessionId)?.ready ?? false
}

/** 仅测试用：清空全部会话与 sink */
export function resetSessionDataBus(): void {
  channels.clear()
  sink = null
}
