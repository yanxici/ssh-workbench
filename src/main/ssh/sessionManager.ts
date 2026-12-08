import type { Client, ConnectConfig } from 'ssh2'
import type {
  AppSettings,
  ConnKind,
  ConnStatus,
  Connection,
  ReconnectEvent,
  SerialConfig,
  SerialPortInfo,
  SessionInfo,
  ConnPhase,
  ZmodemConfirmEvent,
  ZmodemStateEvent
} from '@shared/types'
import type { Transport, TransportEvents } from '../transport/types'
import { SshTransport } from '../transport/sshTransport'
import { SerialTransport } from '../transport/serialTransport'
import { resolveSerialPath } from '../transport/serialResolve'
import { listSerialPorts } from '../transport/serialPorts'
// 显示名格式只留 shared 那一份：标签栏要立刻显示（主进程还没回话），
// 主进程 list() 也要给同一个名字，两处各写必然漂移。
import { describeSerialTarget } from '@shared/serialDisplay'
import {
  getConnection,
  getSettings,
  markSerialPathPending,
  touchConnection
} from '../store/repository'
import { recorder } from './recorder'
import { recordError } from '../store/errorLog'
import {
  createAdaptiveFlushState,
  onAdaptiveFeed,
  onAdaptiveFlush,
  type AdaptiveFlushState
} from '../util/adaptiveFlush'
import {
  keepTrzszTail,
  reassembleTrzszHandshake,
  looksLikeTrzszFrame,
  looksLikeTrzszMissing,
  stripTrzszHandshake,
  trzszManager,
  type TrzszBridgeHooks,
  type TrzszSession,
  type TrzszState
} from './trzszBridge'
import { upsertRecord } from '../store/transferRecord'
import { pickTrzszSaveDirectory, pickTrzszSendFiles } from './trzszDialogs'
import { zmodemManager, type ZmodemBridgeHooks } from './zmodemBridge'
import { pickZmodemSaveDirectory, pickZmodemSendFiles } from './zmodemDialogs'
import { getSecret } from '../store/vault'
import {
  buildConnectConfig,
  connectClient,
  connectWithOptionalProxy,
  forwardThrough,
  humanizeConnectError,
  takeHostKeyMismatch
} from './connectConfig'

/**
 * SSH 会话管理 —— 全部 SSH 行为都发生在主进程（Node 侧），渲染进程零直连。
 *
 * 关键设计：
 * - 多跳 ProxyJump：逐跳 forwardOut + sock 串联；
 * - 主机指纹校验：首次连接记录，后续不一致时拒绝（可在设置中放开）；
 * - 输出合帧：8ms 窗口内的数据合并为一条 IPC 消息，减少高频输出时的 IPC 次数；
 *   StringDecoder 保证跨帧的多字节 UTF-8 字符不被切断；
 * - 延迟探测：每 5s 执行一次 `echo` 轻命令测往返（可在设置中关闭）。
 */

export interface SessionEvents {
  onData: (sessionId: string, data: string) => void
  onStatus: (sessionId: string, status: ConnStatus, error?: string, phase?: ConnPhase) => void
  onLatency: (sessionId: string, ms: number) => void
  /**
   * trzsz 传输状态（可选：主进程启动早期可能还没接上）。
   *
   * 为什么不用 push 到 onData 里当普通文本：状态条要的是「有没有在传、传哪个文件、多少」，
   * 而进度条文本每 200ms 重绘一次、还要从里面正则抠，渲染层不该重复解析。
   */
  onTrzszState?: (sessionId: string, state: TrzszState) => void
  onZmodemState?: (state: ZmodemStateEvent) => void
  onZmodemConfirm?: (event: ZmodemConfirmEvent) => void
}

interface SessionRecord {
  id: string
  connectionId: string
  connectionName: string
  /** 会话类型：决定界面显示什么、哪些子系统可用 */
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
  /**
   * 统一的数据通道。收发、窗口、关闭全部走它，本类不再直接碰 ssh2 的 channel。
   * 解码也下沉到传输层内部：SSH 固定 UTF-8，串口按连接配置的 charset。
   *
   * open 期间可能为 undefined：SSH 要等连接建好才知道 client，串口要等端口
   * 解析完才知道真实 COM 号。这段时间渲染层已经在发 resize / write 了，
   * 所以类型必须诚实地允许空值，而不是塞一个占位实现假装能用。
   */
  transport?: Transport
  /**
   * 底层 SSH 连接，仅 kind='ssh' 时有值。
   * SFTP 挂载、延迟探测、端口转发这些 SSH 专有能力仍需要它 ——
   * 把它们也塞进 Transport 接口会让接口变成 ssh2 的镜像，得不偿失。
   */
  client?: Client
  /** 跳板链上所有中间连接，关闭时一并清理 */
  jumpClients: Client[]
  /**
   * 串口参数快照，仅 kind='serial' 时有值。
   * 断开后要按 USB 身份把同一台设备找回来，不能只靠 connectionId 重读配置 ——
   * 期间用户可能改了连接、也可能删了连接，恢复时用的是当时打开的参数。
   */
  serialConfig?: SerialConfig
  /** 输出合帧缓冲（已解码文本，原始字节单独暂存给 ZMODEM） */
  pendingText: string[]
  pendingRaw: Buffer[]
  flushState: AdaptiveFlushState
  flushTimer?: NodeJS.Timeout
  /** 串行化异步 flush，防止 ZMODEM AsyncTask 挂起期间后续输出超车乱序 */
  flushing?: boolean
  /**
   * 最近一段输出尾巴（截断保留），专供跨帧握手识别。
   * 握手串可能被 TCP 分片切成两帧，只看单帧永远匹配不到；
   * 又不能为它把整个会话输出都缓存下来，所以只留握手串长度 - 1 的前缀余量。
   */
  tail: string
  /** 上一帧的尾巴快照（跨帧握手重组用），由 trzszFor 写入、flush 读取 */
  handshakeTail: string
  /** 最近一次探测的时刻 / 是否正在进行，供全局轮转探针调度 */
  probedAt?: number
  probing?: boolean
  closedByUser: boolean
  /** 同一 SSH 连接上的终端（shell）共享的引用计数：归零才真正断开连接 */
  shared: { refs: number }
  /** 已拆除：client 的 close/error 可能在 shell close 之后再触发，防止重复 teardown */
  closed: boolean
  /** cleanup 已执行（失败路径与 teardown 都会调用，需幂等） */
  cleaned: boolean
  /** 解绑本记录挂在共享 client 上的监听 */
  offClient?: () => void
}

/**
 * 延迟探测：全局一个节拍器，每 1 秒探一个会话并轮转。
 * 旧实现是每个会话各挂一个 5s 定时器，N 个会话就是每 5 秒 N 次 exec，
 * 连接一多直接把链路和主进程压满。
 */
const PROBE_TICK_MS = 1000
/** 同一会话的最小探测间隔：会话少时给出 5s 级别的新鲜度，会话多时自然被拉长 */
const PROBE_MIN_GAP_MS = 5000
/** 等待会话就绪的默认上限（连接握手未完成的挂起请求） */
const READY_TIMEOUT_MS = 30_000

/** 跳板机指纹冲突消息的前缀：describeError 靠它避免再套一层目标机的措辞 */
const HOSTKEY_MESSAGE_PREFIX = '跳板机主机指纹已变化'

/**
 * 指纹冲突的统一措辞。
 *
 * isJump 决定主语是「跳板机」还是「目标机」：两者都走同一段文案，
 * 但用户要核对的机器完全不同 —— 旧实现一律说成目标机，
 * 于是跳板机的指纹冲突被归咎到了目标主机上。
 */
function hostKeyMismatchMessage(
  conn: { host: string; port: number },
  mismatch: { actual: string; known: string | null },
  isJump: boolean
): string {
  const who = isJump ? HOSTKEY_MESSAGE_PREFIX : '主机指纹已变化'
  const where = isJump ? '跳板机' : '设备'
  const tip = isJump
    ? '请到 设置 → 已知主机指纹 找到这台跳板机，确认新指纹后再连接。'
    : '若设备确实重装系统或升级过固件，请到 设置 → 已知主机指纹 点该记录上的指纹按钮确认更新。'
  return (
    `${who}（${conn.host}:${conn.port}）\n` +
    `记录中：${mismatch.known ?? '（无）'}\n` +
    `${where}当前：${mismatch.actual}\n` +
    tip
  )
}

/** 就绪等待者：会话进入 connected 时 resolve，失败/断开/超时时 reject */
interface ReadyWaiter {
  resolve: () => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

class SessionManager {
  private sessions = new Map<string, SessionRecord>()
  /**
   * SFTP 预挂载回调。
   *
   * 不能在这里直接 import sftpManager —— sftpManager 已经 import 了本模块，
   * 互相 import 会让其中一方在初始化阶段拿到 undefined。
   * 改由 main 入口注入，回调未注入时静默跳过（预热只是优化）。
   */
  private sftpPrewarm: ((sessionId: string) => Promise<void>) | null = null
  /** 自动重连进度回调，由 main 转发到渲染层 */
  private onReconnect:
    | ((e: ReconnectEvent) => void)
    | null = null

  setReconnectHandler(fn: (e: ReconnectEvent) => void): void {
    this.onReconnect = fn
  }
  /**
   * 每个会话的自动重连进度。
   * 用 sessionId 索引而不是挂在 SessionRecord 上：teardown 会把 record 从
   * sessions 里删掉，重连期间我们需要独立于旧 record 保存"重试到第几次了"。
   */
  private reconnectState = new Map<
    string,
    {
      attempt: number
      timer?: NodeJS.Timeout
      /** 重连时复用的会话信息（record 已被 teardown 删除，只能靠快照） */
      connectionId: string
      title: string
      cols: number
      rows: number
    }
  >()
  /**
   * 重连作废计数：每次 cancelReconnect 递增一次。
   *
   * scheduleReconnect / scheduleReconnectFromState 都要先 await getSettings()，
   * 这期间用户完全可能已经关掉标签。旧实现 await 回来后照旧写 reconnectState
   * 并排定时器 —— 用户看到的是「我刚关掉的标签自己又弹回来了」。
   * 进入时记下计数、await 回来后比对，变了就说明这次重连已经被作废。
   * 每条会话只留一个数字，随进程退出一起消失。
   */
  private reconnectEpoch = new Map<string, number>()
  /**
   * 「即将重连」的即时标记（R-C2 坑 C）。
   *
   * scheduleReconnect 里要先 await getSettings() 才往 reconnectState 写记录，
   * 这中间存在一个窗口：teardown 已经把 record 删了，statusOf() 返回 undefined，
   * 而 isReconnecting() 还是 false。下游（SFTP 断点续传的 recoverChannel）正是
   * 在这个窗口里判定「会话已关闭且不会再重连」，于是断线第一轮轮询就放弃任务。
   * 所以在 teardown 判定 willReconnect 的那一刻就同步打标记，等 reconnectState
   * 接棒后再摘掉。两者任一存在即视为「正在重连」。
   */
  private pendingReconnect = new Set<string>()
  /** resumeSerialSessions 的重入锁：热插拔事件常成对到来 */
  private resumingSerial = false
  /**
   * 重入期间又来了插拔通知（R-H16）。
   *
   * 旧实现第二次直接 return，把那一次通知连同它带来新插回的设备一起丢了 ——
   * 用户看到的是「设备插回去了但标签还是断的，得再拔插一次」。
   * 现在只打一个标记，等当前这轮结束后合并重跑一遍。
   */
  private resumeSerialQueued = false
  /**
   * 串口会话「等设备插回」的挂起表。
   *
   * 与 reconnectState 分开而不是复用：SSH 的重连是定时器驱动的退避重试，
   * 串口是事件驱动的（等热插拔通知）。硬塞进同一个 Map 会让每个读取点
   * 都要先判断「这条记录到底有没有 timer」，不如两张表各自表达一种机制。
   */
  private serialWaiting = new Map<
    string,
    {
      connectionId: string
      title: string
      cols: number
      rows: number
      /**
       * 断开那一刻的串口参数快照。
       *
       * 必须在挂起时抄一份：用户在串口工具条上在线改过波特率后，新速率只写进了
       * 这条会话记录的 serialConfig，连接配置里还是旧值。恢复走 open() 会重新
       * 从连接库读配置 —— 不带上快照就会用旧速率重开，表现为「改完波特率拔插
       * 一次又跳回原来那个」。
       */
      serialConfig?: SerialConfig
    }
  >()
  private handlers: SessionEvents | null = null
  /**
   * 会话关闭钩子（供 SFTP / 隧道等模块清理挂在会话上的资源）。
   *
   * reason 必须由这里同步判定后传出去，不能让下游自己去看 record：
   * teardown 之后 record 已从 sessions 删除、重连状态也随时会变，
   * 下游（如隧道）在事件回调里再判断「会不会重连」只会读到过期信息 ——
   * 「等重连自动恢复」与「隧道已停止」的差别就在这一拍。
   */
  private onClosed:
    | ((sessionId: string, reason: { byUser: boolean; willReconnect: boolean }) => void)
    | null = null
  /** 会话连上钩子（含自动重连成功），隧道据此恢复挂起与随连自启 */
  private onConnected:
    | ((sessionId: string, connectionId: string, isReconnect: boolean) => void)
    | null = null
  /** 重连彻底放弃钩子（次数用尽或用户取消），隧道据此清理挂起的临时转发 */
  private onReconnectGaveUp: ((sessionId: string) => void) | null = null
  /**
   * 最近一次读到的「自动重连是否开启」。
   *
   * teardown 是同步路径，读不了异步配置，而它恰好是判断「要不要挂起隧道」的
   * 唯一时机。缓存在这里，值由每次 open / 排重连时读到的配置刷新。
   */
  private autoReconnectEnabled = true
  /** 「等待就绪」挂起队列（SFTP/隧道等子系统在握手完成后才能挂载） */
  private readyWaiters = new Map<string, Set<ReadyWaiter>>()
  /** open() 尚未登记会话（还在读连接/凭据）的 id */
  private opening = new Set<string>()
  /** 登记前就被关闭的 id：open() 读完配置后直接放弃 */
  private cancelled = new Set<string>()
  /**
   * 尚未登记进 sessions 的会话最新尺寸（opening 读配置期 / pendingReconnect 过渡期）。
   *
   * 渲染层 open() 传的是占位 80×24，首帧 fit 往往在 16ms 内算出真实尺寸并发来
   * SESSION_RESIZE，而主进程此时还在 await getConnection/getSecret/getSettings ——
   * sessions 里还查不到这条记录。不暂存就会直接丢掉，导致远端 PTY 永远停在 80×24。
   */
  private pendingSizes = new Map<string, { cols: number; rows: number }>()
  /**
   * 串口传输层工厂（测试注入点）。
   *
   * 生产环境为 null，走真实的 SerialTransport。测试里换成内存假实现，
   * 就能在没有物理串口、没有 com0com 的 CI 机器上跑完整的「打开 → 收发 →
   * 拔线 → 等设备 → 插回 → 自动恢复」链路。
   *
   * 用注入而不是在 SerialTransport 内部做 if (process.env.TEST)：
   * 后者会把测试分支留在生产代码里，且测试只能验到「分支走对了」，
   * 验不到真实实现的行为。
   */
  private serialTransportFactory: ((cfg: SerialConfig, events: TransportEvents) => Transport) | null =
    null

  /** 注入串口传输层工厂（仅测试使用；传 null 恢复真实实现） */
  setSerialTransportFactory(
    factory: ((cfg: SerialConfig, events: TransportEvents) => Transport) | null
  ): void {
    this.serialTransportFactory = factory
  }

  /** 造一个串口传输层：优先用注入的工厂，否则用真实的 SerialTransport */
  private makeSerialTransport(cfg: SerialConfig, events: TransportEvents): Transport {
    return this.serialTransportFactory
      ? this.serialTransportFactory(cfg, events)
      : new SerialTransport({ config: cfg }, events)
  }

  /**
   * 串口端口枚举器（测试注入点）。
   *
   * 与上面的工厂同一个理由：CI 机器上没有串口，真实的 listSerialPorts()
   * 返回空数组，openSerial 会在「端口不存在」这一步就失败，后面
   * 「按 USB 身份找回设备」的逻辑一条都跑不到。注入假枚举器才能在
   * 测试里模拟「拔掉 → 列表空了 → 插回 → 同 serialNumber 换了 COM 号」。
   */
  private serialPortLister: (() => Promise<SerialPortInfo[]>) | null = null

  /** 注入串口枚举器（仅测试使用；传 null 恢复真实实现） */
  setSerialPortLister(lister: (() => Promise<SerialPortInfo[]>) | null): void {
    this.serialPortLister = lister
  }

  private listPorts(): Promise<SerialPortInfo[]> {
    return this.serialPortLister ? this.serialPortLister() : listSerialPorts()
  }

  setHandlers(handlers: SessionEvents): void {
    this.handlers = handlers
  }

  setOnClosed(
    cb: (sessionId: string, reason: { byUser: boolean; willReconnect: boolean }) => void
  ): void {
    this.onClosed = cb
  }

  /** 注入「会话连上」钩子：SSH 建连成功（含自动重连成功）时触发 */
  setOnConnected(
    cb: (sessionId: string, connectionId: string, isReconnect: boolean) => void
  ): void {
    this.onConnected = cb
  }

  /** 注入「重连放弃」钩子：次数用尽、配置关闭自动重连、或用户取消时触发 */
  setOnReconnectGaveUp(cb: (sessionId: string) => void): void {
    this.onReconnectGaveUp = cb
  }

  list(): SessionInfo[] {
    return [...this.sessions.values()].map((s) => ({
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
      // 串口当前波特率：界面要显示「现在跑在多少」，而 target 是给标签栏看的
      // 一长串描述，让渲染层去正则里抠数字属于自找麻烦。
      baudRate: s.serialConfig?.baudRate
    }))
  }

  /** 供 SFTP 模块在已建立的连接上挂载 SFTP 子系统（仅 SSH 会话有值） */
  getClient(sessionId: string): Client | undefined {
    return this.sessions.get(sessionId)?.client
  }

  /** 会话当前连接状态；不存在时返回 undefined（SFTP 断线续传要靠它判断链路是否回来） */
  statusOf(sessionId: string): ConnStatus | undefined {
    return this.sessions.get(sessionId)?.status
  }

  /** 会话类型；不存在时返回 undefined */
  kindOf(sessionId: string): ConnKind | undefined {
    return this.sessions.get(sessionId)?.kind
  }

  /**
   * 断言会话是 SSH 类型。
   *
   * SFTP、隧道、端口转发、批量执行、诊断、指标、固件这七个子系统全部建立在
   * ssh2 的 Client 之上，串口会话上它们没有意义。与其让每个调用方各自判断
   * 「getClient 返回 undefined 怎么办」，不如在这里给出统一、可读的错误。
   */
  requireSshClient(sessionId: string): Client {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error('会话不存在或已断开，请先打开连接')
    if (record.kind !== 'ssh') throw new Error('该功能仅支持 SSH 会话，串口会话不提供')
    if (!record.client) throw new Error('SSH 连接尚未就绪，请稍后重试')
    return record.client
  }

  /* ------------------------------------------------------------------ *
   *  会话就绪等待
   * ------------------------------------------------------------------ */

  /**
   * 等待会话完成握手进入 connected 状态（SFTP/隧道等子系统只能在其后挂载）。
   *
   * 修复背景：会话记录在创建瞬间就进入 Map 并广播 connecting，此时其中的
   * client 还是未连接的占位对象。若此刻直接在它上面挂载 SFTP 会立即失败，
   * 且调用方（文件树）不会再重试 —— 表现为「无法获取远端目录」。
   */
  waitUntilReady(sessionId: string, timeoutMs = READY_TIMEOUT_MS): Promise<void> {
    const record = this.sessions.get(sessionId)
    if (!record) return Promise.reject(new Error('会话不存在或已断开，请先打开 SSH 连接'))
    if (record.status === 'connected') return Promise.resolve()
    if (record.status === 'error') return Promise.reject(new Error(record.error ?? '会话连接失败'))
    if (record.status === 'disconnected') return Promise.reject(new Error('会话已断开'))

    return new Promise<void>((resolve, reject) => {
      const waiter: ReadyWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this.removeReadyWaiter(sessionId, waiter)
          reject(new Error('等待会话就绪超时，设备响应较慢，请稍后重试'))
        }, timeoutMs)
      }
      const set = this.readyWaiters.get(sessionId) ?? new Set<ReadyWaiter>()
      set.add(waiter)
      this.readyWaiters.set(sessionId, set)
    })
  }

  /** 状态变化时结算挂起的等待者（connected 放行；error/disconnected 拒绝） */
  private settleReadyWaiters(sessionId: string, status: ConnStatus, error?: string): void {
    const set = this.readyWaiters.get(sessionId)
    if (!set || set.size === 0) return
    if (status !== 'connected' && status !== 'error' && status !== 'disconnected') return
    this.readyWaiters.delete(sessionId)
    for (const waiter of set) {
      clearTimeout(waiter.timer)
      if (status === 'connected') {
        waiter.resolve()
      } else {
        waiter.reject(new Error(error ?? (status === 'error' ? '会话连接失败' : '会话已断开')))
      }
    }
  }

  private removeReadyWaiter(sessionId: string, waiter: ReadyWaiter): void {
    const set = this.readyWaiters.get(sessionId)
    if (!set) return
    set.delete(waiter)
    if (set.size === 0) this.readyWaiters.delete(sessionId)
  }

  /* ------------------------------------------------------------------ *
   *  打开会话
   * ------------------------------------------------------------------ */

  /**
   * @param serialOverride 串口参数快照（热插拔恢复时带上，见 serialWaiting.serialConfig）
   */
  async open(
    sessionId: string,
    connectionId: string,
    cols: number,
    rows: number,
    serialOverride?: SerialConfig
  ): Promise<void> {
    if (this.sessions.has(sessionId) || this.opening.has(sessionId)) return

    // 读连接/凭据期间会话还没登记，这时到达的 close 记到 cancelled 里，resize 记到 pendingSizes 里
    this.opening.add(sessionId)
    let conn: Connection | undefined
    let secret: Awaited<ReturnType<typeof getSecret>>
    let settings: AppSettings
    let pendingSize: { cols: number; rows: number } | undefined
    try {
      conn = await getConnection(connectionId)
      if (!conn) throw new Error('连接不存在，可能已被删除')
      secret = await getSecret(connectionId)
      settings = await getSettings()
      // teardown 同步路径要用这个开关判断「断线后还值不值得挂起隧道」
      this.autoReconnectEnabled = settings.autoReconnect !== false
    } finally {
      this.opening.delete(sessionId)
      pendingSize = this.pendingSizes.get(sessionId)
      this.pendingSizes.delete(sessionId)
    }
    if (this.cancelled.delete(sessionId)) return

    const initCols = pendingSize?.cols ?? cols
    const initRows = pendingSize?.rows ?? rows

    // 串口与 SSH 的连接建立过程毫无共同点（一边是 TCP+握手+认证+跳板，
    // 一边是打开本地设备文件），只共享外层的「登记 → 广播 → 失败处理」。
    if (conn.kind === 'serial') {
      await this.openSerial(sessionId, connectionId, conn, settings, initCols, initRows, serialOverride)
      return
    }

    const record = this.newRecord({
      id: sessionId,
      connectionId,
      connectionName: conn.name,
      kind: 'ssh',
      host: conn.host,
      username: conn.username,
      target: `${conn.username}@${conn.host}`,
      cols: initCols,
      rows: initRows
    })
    // 占位传输层：真正的 SshTransport 要等连接建立后才构造（它需要 client）。
    // 先放一个不可用的实现，保证 open 返回前到达的 write/resize 有地方落。
    this.sessions.set(sessionId, record)
    this.emitStatus(record, 'connecting', undefined, 'tcp')

    try {
      const cfg = await buildConnectConfig(conn, secret, settings)

      this.emitStatus(record, 'connecting', undefined, 'handshake')
      // ---- 建立连接（含跳板链；SOCKS5/HTTP 代理作用于第一条 socket）----
      /*
       * 阶段广播的诚实边界：ssh2 的 `connect()` 把「握手 + 认证」合成一次异步调用，
       * 主进程拿不到两者之间的分界点，所以这里只有 tcp / handshake / jump / shell 四个
       * 可观测阶段。类型里保留 'auth' 是为了将来换成分步握手时能直接用，
       * 但**当前不会发出** —— 与其编一个假的 auth 状态，不如不显示。
       */
      const useJump = conn.proxyJump && conn.proxyJump.length > 0
      if (useJump) this.emitStatus(record, 'connecting', undefined, 'jump')
      const client =
        useJump
          ? await this.connectThroughJumps(record, conn, cfg, settings, secret.proxyPassword)
          : await connectWithOptionalProxy(cfg, {
              host: conn.host,
              port: conn.port,
              proxy: conn.proxy,
              proxyPassword: secret.proxyPassword
            })

      // 连接建立期间用户已关闭标签：释放刚建好的连接，避免泄漏
      if (record.closed) {
        this.endQuietly(client, record.jumpClients)
        record.jumpClients = []
        return
      }

      // 多个终端共用此连接，每个终端各挂一组监听
      client.setMaxListeners(0)
      record.client = client
      this.wireClientEvents(record)
      this.emitStatus(record, 'connecting', undefined, 'shell')

      // ---- 打开交互式 shell ----
      const transport = new SshTransport({ getClient: () => Promise.resolve(client) }, this.transportEvents(record))
      record.transport = transport
      await transport.open({ cols: record.cols, rows: record.rows })
      // shell 打开完才算真正可用；这一步的 status 仍应是 connecting（有 phase=shell）
      this.emitStatus(record, 'connected')
      /*
       * 交互式提示符绝对优先：SFTP 子系统握手会和 PTY shell 抢同一条
       * 连接的通道与远端 CPU。等 connected 广播出去、再让出 300ms 后
       * 才在后台预热，首次打开文件面板仍能命中缓存。
       */
      const prewarmTimer = setTimeout(() => {
        if (!record.closed) void this.prewarmSftp(record.id)
      }, 300)
      prewarmTimer.unref?.()
      /*
       * 重连标志必须在 open 返回前取：runReconnect 一 await 完就删 reconnectState，
       * 下游再问 isReconnecting() 永远是 false。
       */
      this.onConnected?.(record.id, connectionId, this.reconnectState.has(record.id))

      await touchConnection(connectionId)
      /*
       * touchConnection 会写库/走 IPC，同样是 await 窗口（R-H24）。
       * 这期间关标签的话 teardown 已经跑完，再往下就会给一条已关闭的会话
       * 拉起录制器，落一个永远没人 stop 的 cast 文件。
       */
      if (record.closed) return
      // 延迟探测：起全局节拍器即可，单会话不再各自挂定时器
      if (settings.latencyProbe) this.ensureProbeTicker()

      // 会话日志录制（asciinema cast 格式，可在「会话日志」面板回放）
      if (settings.autoLog) {
        void recorder
          .start(sessionId, conn.name, record.cols, record.rows, {
            plainText: settings.logPlainText,
            timestamp: settings.logTimestamp
          })
          .catch(() => {})
      }
    } catch (err) {
      const message = this.describeError(err, conn)
      /*
       * 已被关闭 / 拆除（如连接中途关掉标签）：状态已广播过，不再覆盖成 error。
       *
       * 但资源必须在这里兜底释放。cleanup 早就跑完了（它只在 record.closed
       * 那一刻执行一次），那时 record.client 还没赋值；若这里直接 throw，
       * 已经建好的主连接和整条跳板链就没人再管它们了 —— 它们带着 keepalive
       * 定时器活到进程退出。teardown 的 cleanup 是「先到先得」的，所以
       * throw 之前必须把这一批补上。
       */
      if (record.closed) {
        this.endQuietly(record.client, record.jumpClients)
        record.client = undefined
        record.jumpClients = []
        throw new Error(message)
      }
      this.failRecord(record, message)
      throw new Error(message)
    }
  }

  /** 串口会话：解析端口 → 打开 → 广播 connected。没有握手，成功与否在一次 open 内定论 */
  private async openSerial(
    sessionId: string,
    connectionId: string,
    conn: Connection,
    settings: AppSettings,
    cols: number,
    rows: number,
    override?: SerialConfig
  ): Promise<void> {
    /*
     * 快照优先：热插拔恢复时要沿用断开前在线改过的波特率，而不是连接库里的旧值。
     *
     * 必须浅拷贝：下面解析端口时会把 resolved.path 写回 cfg.path（真实 COM 号
     * 可能与保存值不同）。直接写 override / conn.serial 会就地改掉 store 里的
     * 连接对象 —— 本次会话没保存却被"记住"了新端口，下次连别的设备也可能撞上。
     */
    const cfg = override ? { ...override } : conn.serial ? { ...conn.serial } : undefined
    const record = this.newRecord({
      id: sessionId,
      connectionId,
      connectionName: conn.name,
      kind: 'serial',
      host: '',
      username: '',
      target: '',
      cols,
      rows,
      // 存快照：断开后要按 USB 身份把同一台设备找回来，
      // 期间用户可能改了连接或删了连接，恢复时用当时打开的参数。
      serialConfig: cfg ? { ...cfg } : undefined
    })
    /*
     * 这里不预先造 transport：参数校验与端口解析都可能在 open 之前失败，
     * 预先造一个没 open 过的 SerialTransport 只会让 cleanup 去 close 一个
     * 从未打开的句柄。真正需要时才在解析成功后创建（见下方）。
     */
    this.sessions.set(sessionId, record)
    this.emitStatus(record, 'connecting')

    try {
      if (!cfg) throw new Error('串口连接缺少参数配置')
      if (!cfg.path) throw new Error('未选择串口端口，请先在连接设置里选择')

      /*
       * 端口重解析：保存的 COM 号可能已经失效（拔插、换 USB 口、系统重排）。
       * 有 USB 身份时按身份找回同一台设备；找不到就明确报错并置 pathPending，
       * 由界面提示用户重选 —— 而不是拿旧 COM 号去开一台别的设备。
       */
      const ports = await this.listPorts()
      const resolved = resolveSerialPath(cfg, ports)
      if (!resolved.ok) {
        cfg.pathPending = true
        /*
         * 必须落盘：这个标记的唯一用途就是下次启动时提示「端口没了，重选一个」。
         * cfg 是浅拷贝（见上面注释），只改它等于什么都没告诉用户。
         * 失败也不能挡住真正要报的那条错 —— 用户至少还能看到「端口不存在」。
         */
        await markSerialPathPending(connectionId).catch(() => {})
        throw new Error(
          resolved.reason === 'ambiguous'
            ? `有 ${resolved.candidates.length} 个串口匹配同一台设备（${resolved.candidates.map((c) => c.path).join(' / ')}），请重新选择端口`
            : `串口 ${cfg.path} 当前不存在，设备可能已拔出或端口号已变化，请重新选择端口`
        )
      }
      // 端口号变了就更新到自己这份快照与记录上：界面显示与后续写入都要用真实端口。
      // record.serialConfig 是更早的副本，不同步的话重连恢复仍会去开旧端口。
      if (resolved.path !== cfg.path) {
        cfg.path = resolved.path
        if (record.serialConfig) record.serialConfig.path = resolved.path
      }

      /*
       * 解析端口期间用户可能已经关了标签：此时 cleanup 早就跑过了，
       * 下面新建的传输层没人会去 close —— 句柄一旦打开就永久占着 COM 口。
       */
      if (record.closed) return

      record.target = describeSerialTarget(cfg)
      // 传输层用的是构造时的 config 快照，端口解析后需要重建
      const transport = this.makeSerialTransport(cfg, this.transportEvents(record))
      record.transport = transport
      await transport.open({ cols, rows })

      if (record.closed) return

      await touchConnection(connectionId)
      /*
       * 同 open()：touchConnection 是 await 窗口，这期间关标签的话
       * teardown 已跑完并广播过 disconnected，再往下就会补发一条
       * connected 把已关闭的会话又"点亮"（R-H24）。
       */
      if (record.closed) return
      if (settings.autoLog) {
        void recorder
          .start(sessionId, conn.name, record.cols, record.rows, {
            plainText: settings.logPlainText,
            timestamp: settings.logTimestamp
          })
          .catch(() => {})
      }
      // 打开了就说明不需要再等设备（手动重连、热插拔恢复都走这里）
      this.serialWaiting.delete(sessionId)
      this.emitStatus(record, 'connected')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (record.closed) throw new Error(message)
      this.failRecord(record, message)
      throw new Error(message)
    }
  }

  /** 造一条会话记录（两种 kind 共用的字段初始化） */
  private newRecord(init: {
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
  }): SessionRecord {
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
      // 真正的传输层要等建连/端口解析完成后才构造（见 open 与 openSerial）
      jumpClients: [],
      serialConfig: init.serialConfig,
      pendingText: [],
      pendingRaw: [],
      flushState: createAdaptiveFlushState(),
      tail: '',
    handshakeTail: '',
      closedByUser: false,
      shared: { refs: 1 },
      closed: false,
      cleaned: false
    }
  }

  /**
   * 传输层事件 → 会话层事件。
   *
   * 传输层交出的是「原始字节 + 已解码文本」，解码已在各实现内部完成
   * （SSH 固定 UTF-8、串口按 charset）。这里只做合帧与录制。
   */
  private transportEvents(record: SessionRecord): {
    onData: (raw: Buffer, text: string) => void
    onClose: (error?: Error) => void
  } {
    return {
      onData: (raw: Buffer, text: string) => this.feed(record, raw, text),
      onClose: (error?: Error) => {
        if (record.closedByUser) return
        this.teardown(record, error ? 'error' : 'disconnected', error?.message)
      }
    }
  }

  /**
   * 会话内新建终端：在 hostSessionId 已建立的 SSH 连接上再开一个 shell，免重新登录。
   * 新终端拥有独立的 sessionId（输入输出、录制、关闭互不影响），共享底层连接。
   */
  async openShell(
    sessionId: string,
    connectionId: string,
    hostSessionId: string,
    cols: number,
    rows: number
  ): Promise<void> {
    if (this.sessions.has(sessionId)) return
    const host = this.sessions.get(hostSessionId)
    if (!host || host.status !== 'connected' || host.closed) {
      throw new Error('所属会话未连接，无法在其上新建终端')
    }
    if (host.connectionId !== connectionId) throw new Error('终端与所属会话的连接不一致')
    // 串口是一条独占的设备通道，不支持在同一端口上再开一个终端
    if (host.kind !== 'ssh' || !host.client) {
      throw new Error('串口会话不支持多终端，请直接使用当前终端')
    }

    const record = this.newRecord({
      id: sessionId,
      connectionId: host.connectionId,
      connectionName: host.connectionName,
      kind: 'ssh',
      host: host.host,
      username: host.username,
      target: host.target,
      cols,
      rows,
      latencyMs: host.latencyMs
    })
    record.client = host.client
    // 与宿主共享同一跳板链数组，最后一个终端关闭时统一断开
    record.jumpClients = host.jumpClients
    record.shared = host.shared
    record.shared.refs++
    // 先登记再 await：期间到达的 resize 能记到 record 上，shell 以真实尺寸打开
    this.sessions.set(sessionId, record)
    this.emitStatus(record, 'connecting')

    try {
      this.wireClientEvents(record)
      const client = host.client
      const transport = new SshTransport({ getClient: () => Promise.resolve(client) }, this.transportEvents(record))
      record.transport = transport
      await transport.open({ cols: record.cols, rows: record.rows })
      this.emitStatus(record, 'connected')
      void this.prewarmSftp(record.id)

      const settings = await getSettings()
      if (settings.autoLog && !record.closed) {
        void recorder
          .start(sessionId, record.connectionName, record.cols, record.rows, {
            plainText: settings.logPlainText,
            timestamp: settings.logTimestamp
          })
          .catch(() => {})
      }
    } catch (err) {
      const message = humanizeConnectError(err instanceof Error ? err.message : String(err))
      if (record.closed) throw new Error(message)
      this.failRecord(record, message)
      throw new Error(message)
    }
  }

  /** 打开失败：广播 error 并释放资源（只处理仍属于本记录的 Map 项） */
  private failRecord(record: SessionRecord, message: string): void {
    record.closed = true
    record.status = 'error'
    record.error = message
    this.emitStatus(record, 'error', message)
    this.cleanup(record)
    if (this.sessions.get(record.id) === record) this.sessions.delete(record.id)
  }

  /**
   * 关掉主连接与整条跳板链。
   * client 允许为空：跳到一半失败时 record.client 还是 undefined，
   * 但 jumpClients 里已经有连上的跳板机，必须照样关掉。
   */
  private endQuietly(client: Client | null | undefined, jumps: Client[]): void {
    for (const c of [...(client ? [client] : []), ...jumps]) {
      try {
        /*
         * end() 之后 ssh2 仍可能派发迟到的 'error'（关闭期 RST、keepalive 超时），
         * 监听器为 0 时 EventEmitter 会把它变成 uncaughtException 直接崩主进程。
         * 建连路径都经过 connectClient（已常驻兜底），这里再兜一次是为
         * 跳板链半途失败与 testConnection 这类没走 onReady 的 Client 留底。
         */
        if (c.listenerCount('error') === 0) c.on('error', () => {})
        c.end()
      } catch {
        /* ignore */
      }
    }
  }

  /** 逐跳建立 ProxyJump 链，返回最终到目标主机的连接 */
  private async connectThroughJumps(
    record: SessionRecord,
    target: Connection,
    targetCfg: ConnectConfig,
    settings: AppSettings,
    targetProxyPassword?: string
  ): Promise<Client> {
    let prev: Client | null = null

    for (const jumpId of target.proxyJump ?? []) {
      /*
       * 每一跳开始前先看标签还在不在（R-H16）。
       * 建一跳要过查配置 → 取凭据 → 建链 → 转发四个 await，用户完全可能在
       * 第 1 跳慢的时候就把标签关了；旧实现照样把剩下的跳全部建完，
       * 只在最后一刻的 open() 里检查——中途那些 Client 会连同它们的
       * keepalive 定时器一起活到进程退出。
       */
      if (record.closed) throw new Error('会话已关闭')
      const jumpConn = await getConnection(jumpId)
      if (!jumpConn) throw new Error(`跳板机连接不存在（id: ${jumpId}）`)
      const jumpSecret = await getSecret(jumpId)
      const jumpCfg = await buildConnectConfig(jumpConn, jumpSecret, settings)

      let client: Client
      try {
        if (!prev) {
          // 第一跳：目标连接配置的代理作用于它（后续跳走 SSH 隧道）
          client = await connectWithOptionalProxy(jumpCfg, {
            host: jumpConn.host,
            port: jumpConn.port,
            proxy: target.proxy,
            proxyPassword: targetProxyPassword
          })
        } else {
          const tunnel = await forwardThrough(prev, jumpConn.host, jumpConn.port)
          client = await connectClient(jumpCfg, tunnel)
        }
      } catch (err) {
        /*
         * 指纹冲突发生在跳板机上，不是目标主机上。
         * 上层 describeError 只拿得到目标机 conn，按它查冲突表必然查不到，
         * 于是同一条错误被说成「目标机指纹校验未通过」—— 用户跑去核对目标机，
         * 而真正需要确认的是中间那台跳板机。这里就地判定并用明确措辞抛出。
         */
        /*
         * 冲突表是按 host:port 记的，60 秒内的旧记录会一直躺着。
         * 跳板机这次其实是密码错 / 超时 / 拒连时，如果照旧查表，
         * 用户会看到「跳板机指纹变了」，跑去核对指纹，而真因在别处。
         * 所以先看错误文本像不像主机密钥校验失败，再查表（对齐 describeError）。
         */
        const raw = err instanceof Error ? err.message : String(err)
        if (/host key|verif|Host denied/i.test(raw)) {
          const hint = takeHostKeyMismatch(jumpConn.host, jumpConn.port)
          if (hint) {
            throw new Error(hostKeyMismatchMessage(jumpConn, hint, true))
          }
        }
        throw err
      }
      /*
       * 跳板机 Client 必须绑 'error'：它从建链到销毁都不经过 wireClientEvents，
       * 一旦网络抖动/RST/keepalive 超时，ssh2 的 emit('error') 没有监听就是
       * 主进程级未捕获异常（R-C4）。这里只记日志，真正的清理交给 'close'。
       */
      client.on('error', (err: Error) => {
        void recordError({
          level: 'warn',
          source: 'session',
          title: `跳板机 ${jumpConn.host}:${jumpConn.port} 连接异常`,
          detail: err.message
        })
      })
      client.on('close', () => {
        /*
         * 只报「意外掉线」。
         *
         * 用户关标签时 teardown 会 endQuietly 主动断开跳板机，这一下也走
         * 'close' —— 旧实现在这里无条件记一条红色 error，于是每关一次
         * ProxyJump 标签，错误面板就多一条假故障，把真问题淹了。
         * 判据：用户主动关（closedByUser）或会话已 teardown（closed）都是正常收尾；
         * 剩下的才是连接自己掉了，而且只降级成 warn。
         */
        if (record.closedByUser || record.closed) return
        void recordError({
          level: 'warn',
          source: 'session',
          title: `跳板机 ${jumpConn.host}:${jumpConn.port} 连接已关闭`
        })
      })
      // 这一跳的建链本身也是 await：回来后会话可能已经被关掉了
      if (record.closed) {
        this.endQuietly(client, [])
        throw new Error('会话已关闭')
      }
      record.jumpClients.push(client)
      prev = client
    }

    if (!prev) {
      return connectWithOptionalProxy(targetCfg, {
        host: target.host,
        port: target.port,
        proxy: target.proxy,
        proxyPassword: targetProxyPassword
      })
    }
    const tunnel = await forwardThrough(prev, target.host, target.port)
    return connectClient(targetCfg, tunnel)
  }

  /** 连接建立后的掉线处理 */
  private wireClientEvents(record: SessionRecord): void {
    const client = record.client
    if (!client) return
    const onClose = (): void => {
      if (!record.closedByUser) this.teardown(record, 'disconnected')
    }
    const onError = (err: Error): void => {
      if (!record.closedByUser) this.teardown(record, 'error', err.message)
    }
    client.on('close', onClose)
    client.on('error', onError)
    record.offClient = () => {
      client.off('close', onClose)
      client.off('error', onError)
    }
  }

  private describeError(err: unknown, conn: Connection): string {
    const raw = err instanceof Error ? err.message : String(err)
    // 跳板机指纹冲突已在 connectThroughJumps 里成文，别再套一层目标机的措辞
    if (raw.startsWith(HOSTKEY_MESSAGE_PREFIX)) return raw
    if (/host key|verif|Host denied/i.test(raw)) {
      const mismatch = takeHostKeyMismatch(conn.host, conn.port)
      if (mismatch) {
        return hostKeyMismatchMessage(conn, mismatch, false)
      }
      return `主机指纹校验未通过（${conn.host}:${conn.port}）。若设备已重装或固件升级导致密钥变化，请在 设置 → 已知主机 中更新该记录后重试。`
    }
    return humanizeConnectError(raw)
  }

  /* ------------------------------------------------------------------ *
   *  数据写入 / 窗口
   * ------------------------------------------------------------------ */

  write(sessionId: string, data: string): void {
    const rec = this.sessions.get(sessionId)
    if (!rec || rec.status !== 'connected') return
    /*
     * ZMODEM 接管期间终端只剩一个有效按键：Ctrl-C。
     * 其余输入若继续发往远端，会被对端当成文件数据的一部分，直接把帧打坏。
     */
    if (rec.kind === 'ssh' && zmodemManager.interceptInput(sessionId, data)) return
    /*
     * trzsz 已接管这个会话时，输入必须先过过滤器：
     * 传输中它只放行 Ctrl-C（用来中断），其余按键一律吞掉 ——
     * 否则用户误敲的字符会被当成协议数据塞进远端，传输直接错帧。
     * 非传输态下 processTerminalInput 就是原样转发，等于没有额外开销。
     */
    const trzsz = trzszManager.get(sessionId)
    if (trzsz) trzsz.processInput(data)
    // 换行转换、字符编码全部在传输层内部完成：串口按连接的 charset/newline，
    // SSH 原样透传（远端 locale 由服务端决定）
    else rec.transport?.write(data)
    recorder.appendInput(sessionId, data)
  }

  /**
   * 写入原始字节（ZMODEM 等二进制协议用）。
   * 不能走 write()：串口实现会按配置改写换行符，二进制帧会被破坏；
   * SSH 侧的 string 则会被按 UTF-8 编码，>127 的字节失真。
   * 二进制内容也不写进会话录制，避免污染日志。
   */
  writeBytes(sessionId: string, data: Buffer): { ok: boolean; reason?: string } {
    const rec = this.sessions.get(sessionId)
    if (!rec || rec.status !== 'connected') return { ok: false, reason: '会话未连接' }
    // 传输中不接受二进制：ZMODEM 与 trzsz 不会同时进行，
    // 把 ZMODEM 的帧写进 trzsz 的 base64 流里只会两边都坏掉。
    if (trzszManager.get(sessionId)?.active) return { ok: false, reason: 'trzsz 传输进行中' }
    rec.transport?.writeBytes(data)
    return { ok: true }
  }

  /* ------------------------------------------------------------------ *
   *  串口专有操作：在线切波特率 / BREAK
   * ------------------------------------------------------------------ */

  /**
   * 取出这个会话的串口传输层。
   *
   * 不走 requireSshClient 的反面（没有 requireSerialTransport 的现成实现）：
   * 串口专有能力只有 SerialTransport 有，而 Transport 接口是两种 kind 的共同
   * 最小面（见 transport/types.ts 的设计约束）。这里用能力探测而不是
   * instanceof —— 测试里注入的假传输层只要实现了同名方法就能被驱动。
   */
  private requireSerialTransport(sessionId: string): {
    setBaudRate?: (baud: number) => Promise<number>
    sendBreak?: (ms?: number) => Promise<void>
  } {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error('会话不存在或已断开，请先打开连接')
    if (record.kind !== 'serial') throw new Error('只有串口会话可以切换波特率或发 BREAK')
    const transport = record.transport as unknown as {
      setBaudRate?: (baud: number) => Promise<number>
      sendBreak?: (ms?: number) => Promise<void>
    }
    if (!transport) throw new Error('串口尚未打开，请稍后重试')
    return transport
  }

  /**
   * 在线切换波特率。
   *
   * 为什么值得做：设备的两个阶段跑不同速率（U-Boot 57600 → 系统 115200，
   * ESP ROM 74880 → 应用 115200）。旧流程是断开 → 改连接配置 → 重连，
   * 中间几秒的输出全丢，而启动日志恰恰是最值钱的那几秒。
   *
   * 成功后把新速率写回 serialConfig 快照并重算显示名：拔插恢复时用最后生效的
   * 速率重开，标签栏也不会继续显示旧值。返回实际生效值，界面据此纠正输入框。
   */
  async setSerialBaudRate(sessionId: string, baudRate: number): Promise<number> {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error('会话不存在或已断开，请先打开连接')
    if (record.status !== 'connected') throw new Error('串口尚未连接，请先打开会话')
    const transport = this.requireSerialTransport(sessionId)
    if (typeof transport.setBaudRate !== 'function') {
      throw new Error('当前串口传输层不支持在线改波特率')
    }
    const applied = await transport.setBaudRate(baudRate)
    if (record.serialConfig) {
      record.serialConfig.baudRate = applied
      record.target = describeSerialTarget(record.serialConfig)
    }
    return applied
  }

  /**
   * 发 BREAK。时长由界面给（默认 250ms），传输层负责夹到 50..2000。
   */
  async sendSerialBreak(sessionId: string, durationMs?: number): Promise<void> {
    const record = this.sessions.get(sessionId)
    if (!record) throw new Error('会话不存在或已断开，请先打开连接')
    if (record.status !== 'connected') throw new Error('串口尚未连接，请先打开会话')
    const transport = this.requireSerialTransport(sessionId)
    if (typeof transport.sendBreak !== 'function') {
      throw new Error('当前串口传输层不支持发送 BREAK')
    }
    await transport.sendBreak(durationMs)
  }

  resize(sessionId: string, cols: number, rows: number): void {
    if (!Number.isFinite(cols) || !Number.isFinite(rows) || cols <= 0 || rows <= 0) return
    const nextCols = Math.floor(cols)
    const nextRows = Math.floor(rows)
    const rec = this.sessions.get(sessionId)
    if (!rec) {
      // 断线自动重连 / 串口等设备期间窗口改了尺寸，要把快照一并刷新，否则恢复后会用旧尺寸开 shell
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
      // open() 还在读配置/凭据或 teardown 正过渡到 reconnectState：先暂存，避免静默丢弃
      if (this.opening.has(sessionId) || this.pendingReconnect.has(sessionId)) {
        this.pendingSizes.set(sessionId, { cols: nextCols, rows: nextRows })
      }
      return
    }
    rec.cols = nextCols
    rec.rows = nextRows
    // 进度条按列宽排版（trzsz 内部按中文双宽算），窗口变了要同步过去
    trzszManager.get(sessionId)?.setColumns(nextCols)
    /*
     * 传输层可能还没建好（SSH 握手期），也可能正处于 client.shell() 异步往返期；
     * 前者由 open() 用 record.cols/rows 开 shell，后者由 SshTransport.pendingSize
     * 在 shell 就绪瞬间补发 setWindow，两段窗口都不丢尺寸。
     */
    rec.transport?.resize(nextCols, nextRows)
  }

  /** 广播输入：多个会话同时写入 */
  broadcast(sessionIds: string[], data: string): void {
    for (const id of sessionIds) this.write(id, data)
  }

  /* ------------------------------------------------------------------ *
   *  关闭 / 清理
   * ------------------------------------------------------------------ */

  close(sessionId: string, silent = false): void {
    // 等待设备插回的串口会话已不在 sessions 里（record 随 teardown 删除），
    // 但它还挂在 serialWaiting 上等热插拔事件 —— 用户关标签必须把这条挂起也撤掉，
    // 否则设备插回时会把已经关掉的会话又拉起来。
    this.serialWaiting.delete(sessionId)
    this.pendingSizes.delete(sessionId)
    /*
     * 已关闭的标签不该再被任何在途的重连拉起。
     *
     * 走 cancelReconnect 而不是只加 epoch：它除了作废在途重连，还会给挂起的
     * 隧道/暂停中的传输一个终态。旧实现在这里手写 epoch+1，若此时
     * reconnectState 里正躺着一个等重启的定时器，它既不会被清掉也不会
     * 通知下游 —— 渲染层那边 cancelReconnect 走一次、这里再走一次也无害
     * （第二次没有状态，只是 epoch 再 +1）。
     */
    this.cancelReconnect(sessionId)
    const rec = this.sessions.get(sessionId)
    if (!rec) {
      if (this.opening.has(sessionId)) this.cancelled.add(sessionId)
      return
    }
    rec.closedByUser = true
    this.teardown(rec, 'disconnected', undefined, silent)
  }

  /**
   * 关闭所有会话，连同「已经不在 sessions 里、但仍活着」的几种挂起态。
   *
   * 退出时必须走这里而不是遍历 list()：list() 只覆盖 sessions，而等设备插回的
   * 串口（serialWaiting）、等着重试的标签（reconnectState / pendingReconnect）
   * 以及还卡在读配置的 open()（opening / cancelled）都各自握着定时器、句柄和
   * 远端连接。它们随进程一起消失，但退出路径上仍会有人回写状态、发 IPC。
   */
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
    // 保留 close() 为在途 open() 写下的 cancelled 标记，由 open() 自身在恢复与 finally 时清理 opening/cancelled
  }

  private teardown(
    record: SessionRecord,
    status: ConnStatus,
    error?: string,
    silent = false
  ): void {
    // shell close 与 client close 会先后触发，只处理第一次；
    // 否则重连复用同一 sessionId 后，旧记录的迟到事件会误删新会话
    if (record.closed) return
    record.closed = true
    void this.flush(record)
    // 断开即丢弃过滤器：远端那边的 trz/tsz 也跟着会话一起没了，
    // 留着只会在下一轮握手时用旧的 columns / 旧的目录记忆
    trzszManager.drop(record.id)
    recorder.stop(record.id)
    this.cleanup(record)
    if (this.sessions.get(record.id) === record) this.sessions.delete(record.id)
    // 静默关闭（如用户主动关闭）不会 emitStatus，也要拒绝挂起的等待者
    this.settleReadyWaiters(record.id, status, error)
    /*
     * reason 在这里一次算定：byUser 看 closedByUser，willReconnect 复用下面
     * 启动自动重连的同一组条件（再加上缓存的配置开关）。下游拿到的必须是
     * 一个已经定死的结论 —— 它读不到 record，也读不到稍后才写的重连状态。
     */
    const willReconnect =
      !record.closedByUser &&
      record.kind !== 'serial' &&
      (status === 'disconnected' || status === 'error') &&
      this.autoReconnectEnabled
    if (willReconnect) this.pendingReconnect.add(record.id)
    this.onClosed?.(record.id, { byUser: record.closedByUser, willReconnect })
    if (!silent) this.emitStatus(record, status, error)

    /*
     * 自动重连：只在「非用户主动关闭」且状态是 disconnected/error 时启动。
     * 用户点了关闭标签（closedByUser）或程序退出时不重连 —— 那是主动行为，
     * 重连会让用户觉得"关不掉"。
     *
     * 串口走另一条路：拔线时按秒级退避去重开一个不存在的设备没有意义，
     * 而且插回的瞬间往往正好落在长间隔里。改为挂起等热插拔事件。
     */
    if (!record.closedByUser && (status === 'disconnected' || status === 'error')) {
      if (record.kind === 'serial') {
        this.waitForDevice(record)
      } else {
        void this.scheduleReconnect(record)
      }
    }
  }

  /**
   * 串口断开后挂起，等设备插回来。
   *
   * 只登记、不重试：真正拉起重开的是 serialDeviceArrived()，由热插拔监听调用。
   * 这样「插上」这个动作与「重连」这个结果之间没有延迟，也不会在设备没插时
   * 反复打开失败的句柄。
   */
  private waitForDevice(record: SessionRecord): void {
    const cfg = record.serialConfig
    this.serialWaiting.set(record.id, {
      connectionId: record.connectionId,
      title: record.connectionName,
      cols: record.cols,
      rows: record.rows,
      serialConfig: cfg ? { ...cfg } : undefined
    })
    const hint = cfg?.path ? `请检查 ${cfg.path} 的连接线` : '请检查设备连接线'
    this.onReconnect?.({
      sessionId: record.id,
      phase: 'waiting-device',
      message: `串口已断开，${hint}；设备插回后会自动重连`,
      attempt: 0
    })
  }

  /**
   * 热插拔监听回调：有新设备出现时尝试恢复挂起的串口会话。
   *
   * 不判断「新出现的端口是不是这台设备的」—— 交给 open 里的
   * resolveSerialPath 按 serialNumber/pnpId 匹配。这里多写一份匹配逻辑
   * 只会让两处判定慢慢分叉。
   */
  async resumeSerialSessions(): Promise<void> {
    /*
     * 重入锁：Windows 的插拔通知常常连着来两次（设备 + 其复合端点各一次）。
     * 第二次进来时第一次还卡在 open() 的 await 上，两边都读到同一份
     * serialWaiting，第二次会因为 opening 里已有这个会话而提前返回 ——
     * 却照样把它从 serialWaiting 删掉并广播「已恢复」，恢复项就此丢失。
     */
    if (this.resumingSerial) {
      this.resumeSerialQueued = true
      return
    }
    if (this.serialWaiting.size === 0) return
    this.resumingSerial = true
    try {
      // 合并重跑：这轮开始之后才插回的设备，必须在本轮结束后再扫一遍
      do {
        this.resumeSerialQueued = false
        await this.resumeSerialSessionsLocked()
      } while (this.resumeSerialQueued && this.serialWaiting.size > 0)
    } finally {
      this.resumingSerial = false
    }
  }

  private async resumeSerialSessionsLocked(): Promise<void> {
    const pending = [...this.serialWaiting.keys()]
    for (const sessionId of pending) {
      const st = this.serialWaiting.get(sessionId)
      if (!st) continue
      // 用户可能已经关掉这个标签
      if (this.cancelled.delete(sessionId)) {
        this.serialWaiting.delete(sessionId)
        continue
      }
      this.onReconnect?.({
        sessionId,
        phase: 'connecting',
        message: '检测到设备，正在恢复串口…',
        attempt: 0
      })
      try {
        await this.open(sessionId, st.connectionId, st.cols, st.rows, st.serialConfig)
        // open 可能因为并发（用户手动重连）直接返回而没真正建立会话：
        // 那种情况不算恢复成功，继续留在挂起表里等下一次插拔
        if (this.sessions.get(sessionId)?.status !== 'connected') continue
        this.serialWaiting.delete(sessionId)
        this.onReconnect?.({
          sessionId,
          phase: 'restored',
          message: '串口已自动恢复',
          attempt: 0
        })
        // 硬回车唤醒：很多设备的串口控制台在长时间无输入后会停止回显，
        // 补一个回车能把提示符重新唤出来，用户立刻就知道连接活着。
        this.write(sessionId, '\r')
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        // 打开失败（比如端口被别的程序占用）：留在挂起表里等下次插拔，
        // 不进入退避重试 —— 占用通常要人手动处理。
        this.onReconnect?.({
          sessionId,
          phase: 'failed',
          message: `恢复串口失败：${message}`,
          attempt: 0
        })
      }
    }
  }

  /** 是否在等串口设备插回（供测试/诊断） */
  isWaitingDevice(sessionId: string): boolean {
    return this.serialWaiting.has(sessionId)
  }

  /**
   * 安排一次自动重连（指数退避）。
   *
   * 退避序列（秒）：1, 2, 4, 8, 16 —— 上限 30s，默认最多 5 次。
   * 为什么退避：服务器重启或网络中断时，立刻重试只会连续撞墙，
   * 既刷日志又给对方增加无谓负担。退避能让短抖动（1~2 秒）快速恢复，
   * 长中断则慢慢重试直到放弃。
   *
   * 放弃条件：次数用尽，或用户主动关闭该标签。
   */
  private async scheduleReconnect(record: SessionRecord): Promise<void> {
    const existing = this.reconnectState.get(record.id)
    const attempt = (existing?.attempt ?? 0) + 1
    const epoch = this.reconnectEpoch.get(record.id) ?? 0

    let settings: AppSettings
    try {
      settings = await getSettings()
    } catch {
      /*
       * 读配置失败不能就这么 return：pendingReconnect 已由 teardown 打上，
       * 谁都不会再来清它 —— isReconnecting() 永远返回 true，隧道永远挂在
       * reconnecting，SFTP 断点续传也一直以为「马上会恢复」而不收尾。
       * 这是「不会再自动恢复」的终局之一，必须清状态并给下游一个结局。
       * （epoch 变了说明用户已经关标签/手动重连，那时 cancelReconnect 已处理过）
       */
      if ((this.reconnectEpoch.get(record.id) ?? 0) === epoch) {
        this.reconnectState.delete(record.id)
        this.pendingReconnect.delete(record.id)
        this.pendingSizes.delete(record.id)
        this.onReconnectGaveUp?.(record.id)
      }
      return
    }
    /*
     * await 期间用户关了标签：这次重连作废，别在后台把会话拉回来。
     * 只清自己的残留标记，**不再**调 onReconnectGaveUp —— cancelReconnect
     * 已经同步通知过一次了。迟到第二次会把用户刚手动重连好的同 id 会话
     * 的 SFTP 当成「重连放弃」杀掉。
     */
    if ((this.reconnectEpoch.get(record.id) ?? 0) !== epoch) {
      this.pendingReconnect.delete(record.id)
      this.pendingSizes.delete(record.id)
      this.reconnectState.delete(record.id)
      return
    }
    if (settings.autoReconnect === false) {
      /*
       * 配置里关了自动重连：这里就是「不会再恢复」的判定点。
       * 必须通知一次，否则挂起的隧道（reconnecting）永远等不到结局，
       * 界面上会一直转圈，临时转发的端口也已经释放却还被当成活的。
       */
      this.pendingReconnect.delete(record.id)
      this.pendingSizes.delete(record.id)
      this.onReconnectGaveUp?.(record.id)
      return
    }

    const max = Math.max(1, Math.min(settings.autoReconnectMax ?? 5, 20))
    if (attempt > max) {
      this.reconnectState.delete(record.id)
      this.pendingReconnect.delete(record.id)
      this.pendingSizes.delete(record.id)
      this.onReconnectGaveUp?.(record.id)
      this.onReconnect?.({
        sessionId: record.id,
        phase: 'gave-up',
        message: `已自动重试 ${max} 次仍未成功，请检查网络或手动重连`,
        attempt: attempt - 1
      })
      return
    }

    /*
     * 记录重连所需的全部信息。
     * teardown 后 record 已从 sessions 移除，重连必须靠这份快照，
     * 尤其是 connectionId（open 要它去查连接配置和凭据）。
     */
    const connectionId = record.connectionId
    const title = record.connectionName
    const pendingSize = this.pendingSizes.get(record.id)
    this.pendingSizes.delete(record.id)
    const cols = pendingSize?.cols ?? record.cols
    const rows = pendingSize?.rows ?? record.rows

    const delaySec = Math.min(2 ** (attempt - 1), 30)
    this.reconnectState.set(record.id, {
      attempt,
      connectionId,
      title,
      cols,
      rows
    })
    // reconnectState 已接棒，isReconnecting 从这一刻起靠它，标记可以摘了
    this.pendingReconnect.delete(record.id)

    this.onReconnect?.({
      sessionId: record.id,
      phase: 'scheduled',
      message: `连接已断开，${delaySec} 秒后自动重连（第 ${attempt}/${max} 次）`,
      attempt
    })

    const timer = setTimeout(() => {
      void this.runReconnect(record.id)
    }, delaySec * 1000)
    timer.unref?.()
    const st = this.reconnectState.get(record.id)
    if (st) st.timer = timer
  }

  /** 真正执行一次重连；成功后清空状态，失败则排下一次 */
  private async runReconnect(sessionId: string): Promise<void> {
    const st = this.reconnectState.get(sessionId)
    if (!st) return
    /*
     * 记下进入时的作废计数。open() 里有多次 await（查凭据、建链、touch），
     * 这期间用户完全可能已经关掉标签并在同一个 sessionId 上又开了一条新会话。
     * 旧实现不校验，回来就无条件删状态并广播「已自动重连」—— 用户看到的是
     * 自己关掉的标签复活，或者一条刚手动连好的会话被标成重连结果。
     */
    const epoch = this.reconnectEpoch.get(sessionId) ?? 0

    this.onReconnect?.({
      sessionId,
      phase: 'connecting',
      message: `正在重连（第 ${st.attempt} 次）…`,
      attempt: st.attempt
    })

    try {
      // open 内部会在 sessions 里重新登记 record，走完整流程（跳板/代理/shell）
      await this.open(sessionId, st.connectionId, st.cols, st.rows)
      if ((this.reconnectEpoch.get(sessionId) ?? 0) !== epoch) return
      // open 可能因并发（用户手动重连）提前返回而没真正建立会话
      if (this.statusOf(sessionId) !== 'connected') return
      this.reconnectState.delete(sessionId)
      this.onReconnect?.({
        sessionId,
        phase: 'restored',
        message: '已自动重连',
        attempt: st.attempt
      })
      return
    } catch (err) {
      if ((this.reconnectEpoch.get(sessionId) ?? 0) !== epoch) return
      const message = err instanceof Error ? err.message : String(err)
      this.onReconnect?.({
        sessionId,
        phase: 'failed',
        message: `重连失败：${message}`,
        attempt: st.attempt
      })
      // 失败后继续按退避排下一次（次数 +1，用快照而不是 record）
      await this.scheduleReconnectFromState(sessionId)
    }
  }

  /**
   * record 已销毁时用快照继续排重试。
   * 与 scheduleReconnect 的差别：后者从 record 读快照，这里从 reconnectState 读。
   */
  private async scheduleReconnectFromState(sessionId: string): Promise<void> {
    const st = this.reconnectState.get(sessionId)
    if (!st) return
    const epoch = this.reconnectEpoch.get(sessionId) ?? 0

    let settings: AppSettings
    try {
      settings = await getSettings()
    } catch {
      // 同 scheduleReconnect：读配置失败是终局，不清状态就永久泄漏
      if ((this.reconnectEpoch.get(sessionId) ?? 0) === epoch) {
        this.reconnectState.delete(sessionId)
        this.pendingReconnect.delete(sessionId)
        this.onReconnectGaveUp?.(sessionId)
      }
      return
    }
    /*
     * await 期间被取消：状态已被 cancelReconnect 清掉、结局也已通知过一次，
     * 这里只收手，绝不重复 onReconnectGaveUp。
     */
    if ((this.reconnectEpoch.get(sessionId) ?? 0) !== epoch) return
    if (!this.reconnectState.has(sessionId)) return
    if (settings.autoReconnect === false) {
      this.reconnectState.delete(sessionId)
      this.pendingReconnect.delete(sessionId)
      this.onReconnectGaveUp?.(sessionId)
      return
    }

    const max = Math.max(1, Math.min(settings.autoReconnectMax ?? 5, 20))
    const attempt = st.attempt + 1
    if (attempt > max) {
      this.reconnectState.delete(sessionId)
      this.pendingReconnect.delete(sessionId)
      this.onReconnectGaveUp?.(sessionId)
      this.onReconnect?.({
        sessionId,
        phase: 'gave-up',
        message: `已自动重试 ${max} 次仍未成功，请检查网络或手动重连`,
        attempt: st.attempt
      })
      return
    }

    const delaySec = Math.min(2 ** (attempt - 1), 30)
    this.reconnectState.set(sessionId, { ...st, attempt, timer: undefined })
    this.onReconnect?.({
      sessionId,
      phase: 'scheduled',
      message: `${delaySec} 秒后重试（第 ${attempt}/${max} 次）`,
      attempt
    })

    const timer = setTimeout(() => void this.runReconnect(sessionId), delaySec * 1000)
    timer.unref?.()
    const cur = this.reconnectState.get(sessionId)
    if (cur) cur.timer = timer
  }

  /** 取消自动重连（用户主动关闭标签、手动点重连、或连接成功时调用） */
  cancelReconnect(sessionId: string): void {
    // 无论当前有没有重连状态都递增作废计数：正在 await getSettings() 的那次
    // 重连可能还没写入 reconnectState，靠 get() 判断会漏掉它
    this.reconnectEpoch.set(sessionId, (this.reconnectEpoch.get(sessionId) ?? 0) + 1)
    // 只打了 pendingReconnect 标记（还卡在 getSettings 里）的那次重连也必须给结局，
    // 否则挂起的隧道永远等不到下文 —— 见下面 st 存在时的同一段说明
    const hadPending = this.pendingReconnect.delete(sessionId)
    this.pendingSizes.delete(sessionId)
    const st = this.reconnectState.get(sessionId)
    if (!st) {
      if (hadPending) this.onReconnectGaveUp?.(sessionId)
      return
    }
    if (st.timer) clearTimeout(st.timer)
    this.reconnectState.delete(sessionId)
    /*
     * 用户关标签时渲染层会先调 cancelReconnect 再 close：这条会话的隧道
     * 已经挂在 reconnecting 上等重连，而重连永远不会再来 —— 必须给它们一个
     * 结局（清理临时转发、持久隧道落 error），否则临时转发的监听会跟着
     * 应用活到下次启动以外的时间里再也没人收尸。
     */
    this.onReconnectGaveUp?.(sessionId)
  }

  /** 是否有会话正在自动重连（供测试/诊断） */
  isReconnecting(sessionId: string): boolean {
    return this.reconnectState.has(sessionId) || this.pendingReconnect.has(sessionId)
  }

  private cleanup(record: SessionRecord): void {
    if (record.cleaned) return
    record.cleaned = true
    // 协议句柄与后台回调必须先于传输层释放，避免关闭途中仍往已断开的连接写字节
    zmodemManager.drop(record.id)
    trzszManager.drop(record.id)
    if (record.flushTimer) clearTimeout(record.flushTimer)
    record.flushTimer = undefined
    record.probedAt = undefined
    record.probing = false
    // 没有可探测的会话时把节拍器停掉，避免空转
    // （cleanup 早于 sessions.delete 执行，所以要按「未关闭」计数）
    let live = 0
    for (const r of this.sessions.values()) if (!r.closed) live++
    if (live === 0) this.stopProbeTicker()

    // 关闭传输层：SSH 实现只 end shell，串口实现释放端口
    record.transport?.close()

    record.shared.refs--
    if (record.shared.refs > 0) {
      // 连接上还有别的终端：只摘掉本终端的监听，连接保留
      record.offClient?.()
    } else {
      // 最后一个终端：断开连接。监听保留（teardown 已幂等），
      // 避免 end 之后迟到的 error 事件因无监听而变成未捕获异常
      /*
       * 不能以 record.client 是否存在为前提：跳到第 2 跳或目标主机失败时
       * record.client 仍为空，而 jumpClients 里已经是真实连上的会话。
       * 原来那条 if 直接跳过，每次失败都在跳板机上漏一条带 15s keepalive 的连接。
       */
      this.endQuietly(record.client, record.jumpClients)
      record.jumpClients.length = 0
    }
    record.jumpClients = []
  }

  /* ------------------------------------------------------------------ *
   *  输出合帧
   * ------------------------------------------------------------------ */

  private feed(record: SessionRecord, raw: Buffer, text: string): void {
    if (record.closed) return
    record.pendingRaw.push(raw)
    if (text) record.pendingText.push(text)
    const bytes = raw.length > 0 ? raw.length : Buffer.byteLength(text, 'utf8')
    const decision = onAdaptiveFeed(record.flushState, bytes)
    if (decision.flushNow) {
      if (record.flushTimer) {
        clearTimeout(record.flushTimer)
        record.flushTimer = undefined
      }
      void this.flush(record)
      return
    }
    if (record.flushTimer) return
    record.flushTimer = setTimeout(() => {
      record.flushTimer = undefined
      void this.flush(record)
    }, decision.delayMs)
  }

  private async flush(record: SessionRecord): Promise<void> {
    if (record.flushing || record.pendingRaw.length === 0) return
    record.flushing = true
    try {
      while (record.pendingRaw.length > 0) {
        await this.flushOnce(record)
      }
    } finally {
      record.flushing = false
    }
  }

  private async flushOnce(record: SessionRecord): Promise<void> {
    if (record.pendingRaw.length === 0) return
    // 原始字节：ZMODEM 等二进制协议必须基于未解码的字节流解析，
    // 因此除文本外再把合并后的原始缓冲一并交给上层。
    const raw = Buffer.concat(record.pendingRaw)
    const text = record.pendingText.join('')
    record.pendingRaw = []
    record.pendingText = []
    onAdaptiveFlush(
      record.flushState,
      raw.length > 0 ? raw.length : Buffer.byteLength(text, 'utf8')
    )
    /*
     * 已经接管的 ZMODEM 会话只喂原始字节：text 是按 UTF-8 解码的产物，
     * 二进制帧里的非 UTF-8 字节早被替换成 U+FFFD，再交给协议只会错帧。
     */
    if (record.kind === 'ssh' && zmodemManager.isActive(record.id)) {
      const zm = await zmodemManager.feed(record.id, raw, this.zmodemHooks(record))
      if (zm.passthrough.length > 0) {
        const shown = zm.passthrough.toString('utf8')
        this.handlers?.onData(record.id, shown)
        recorder.appendOutput(record.id, shown)
      }
      return
    }
    /*
     * trzsz 分流。
     *
     * 只在文本里出现 ::TRZSZ:TRANSFER: 握手串时才为这个会话创建过滤器；
     * 创建之前一个字节都不碰，普通终端与 ZMODEM 的行为完全不变。
     * 一旦存在，本会话的文本全部改由过滤器产出（它会把非传输态的文本原样吐回）。
     *
     * 握手那一帧的 raw 不再下发给渲染层：trzsz 走的是文本协议，
     * 让渲染层的 ZMODEM Sentry 看到这串反而会误判成二进制头。
     *
     * 传输中则反过来：只喂原始字节，一个文本字符都不喂。
     * processServerOutput 收到字符串会先转回字节，而 text 是 UTF-8 解码产物 ——
     * 二进制块里的非 UTF-8 字节早被替换成 U+FFFD，远端校验必败
     * （这正是 `sz -b` 大文件必坏、纯文本文件偶尔能过的原因）。
     */
    const live = record.kind === 'ssh' ? trzszManager.get(record.id) : undefined
    if (live?.active && raw.length > 0) {
      /*
       * 进传输态就把跨帧尾巴清掉：那段里可能还压着握手串，而过滤器传完之后
       * 还会缓存 30 秒，之后任何一帧都会把它重新拼回来再喂一遍 ——
       * 表现为每按一个键就重放一次握手（满屏乱码 + 反复弹原生文件框）。
       */
      record.tail = ''
      const shown = live.processServerBytes(raw)
      if (shown) this.handlers?.onData(record.id, shown)
      return
    }
    const trzsz = record.kind === 'ssh' ? this.trzszFor(record, text) : undefined
    if (trzsz) {
      /*
       * 握手被切成两帧时，过滤器在本帧里看不到完整串（它不做跨帧缓存）。
       * 这里把完整握手补齐，并且只认「严格跨越两帧」的情况；
       * 补齐的前缀上一帧已经显示过，要从本帧输出里剔掉，否则终端双倍回显。
       */
      const re = reassembleTrzszHandshake(record.handshakeTail, text)
      // 命中完整握手后，尾巴只留握手之后的内容；否则交给 trzszFor 常规滚动
      if (re.rest !== undefined) record.tail = keepTrzszTail('', re.rest)
      const shown = trzsz.processServerOutput(re.feed)
      const visible = re.shownSkip > 0 ? shown.slice(re.shownSkip) : shown
      if (visible) this.handlers?.onData(record.id, visible)
      // 录制：握手整行剔掉（回放时那是一屏乱码），其余照常
      const recorded = stripTrzszHandshake(text.slice(re.recordSkip))
      if (recorded) recorder.appendOutput(record.id, recorded)
      return
    }

    /*
     * 没有过滤器时也认一次「远端没装 trz/tsz」。
     *
     * 用户手敲 trz 时我们不会创建过滤器（只在看到握手才建），
     * 于是上面那条分支根本没人看输出 —— 提示就永远出不来。
     * 这里只做一次正则匹配，命中才发一条状态事件，不产生任何分配。
     */
    if (record.kind === 'ssh' && text && looksLikeTrzszMissing(text)) {
      this.handlers?.onTrzszState?.(record.id, { active: false, notice: 'no-remote-trz' })
    }
    /*
     * ZMODEM 嗅探放在 trzsz 之后：Sentry 未命中时完全透明，
     * 只会在帧头真正成形的那一帧接管；命中后本帧不再下发文本。
     */
    if (record.kind === 'ssh' && raw.length > 0) {
      const zm = await zmodemManager.feed(record.id, raw, this.zmodemHooks(record))
      /*
       * handled=true 表示这一帧的输出已经由桥接层裁好（命中、跨帧扣留，
       * 或疑似帧头但尚未确认）。此时绝不能再把原始 text 整帧吐出去 ——
       * 那正是跨帧 `**` 被显示到终端、以及握手后重复回显的根因。
       */
      if (zm.handled) {
        record.tail = ''
        if (zm.passthrough.length > 0) {
          const shown = zm.passthrough.toString('utf8')
          this.handlers?.onData(record.id, shown)
          recorder.appendOutput(record.id, shown)
        }
        return
      }
    }
    if (text || raw.length) {
      this.handlers?.onData(record.id, text)
      if (text) recorder.appendOutput(record.id, text)
    }
  }

  /* ------------------------------------------------------------------ *
   *  trzsz（trz / tsz）
   * ------------------------------------------------------------------ */

  /** 已存在就复用；只有文本里出现握手串才新建 */
  private trzszFor(record: SessionRecord, text: string): TrzszSession | undefined {
    // 先滚动尾巴再判断：握手串被切口切成两帧时，只有拼上上一帧才认得出
    const tail = record.tail
    // 供 flush 里跨帧重组用：keepTrzszTail 之后 tail 就滚走了
    record.handshakeTail = tail
    record.tail = keepTrzszTail(tail, text)
    const existing = trzszManager.get(record.id)
    if (existing) return existing
    if (!text || !looksLikeTrzszFrame(tail, text)) return undefined
    return trzszManager.ensure(record.id, this.trzszHooks(record), record.cols)
  }

  /**
   * 给渲染层用：主动上传（拖文件进终端 / 右键「发送文件」）。
   *
   * 这里会「无条件先建过滤器」—— 用户拖文件时还没出现过握手串，
   * 但 uploadFiles 本身就会先发 Ctrl-C 再发 trz 把远端拉进接收态。
   * 非 SSH 会话或未连接时返回 undefined，由调用方给出提示。
   */
  ensureTrzsz(sessionId: string): TrzszSession | undefined {
    const rec = this.sessions.get(sessionId)
    if (!rec || rec.kind !== 'ssh' || rec.status !== 'connected') return undefined
    return trzszManager.ensure(rec.id, this.trzszHooks(rec), rec.cols)
  }

  private trzszHooks(record: SessionRecord): TrzszBridgeHooks {
    return {
      // 控制帧是文本，数据块是原始字节 —— 后者必须走 writeBytes，
      // 否则 UTF-8 编码会把非法字节改成 U+FFFD，远端校验必败。
      // 都不录制（录制里出现一串 base64 对回放没有意义，还会把行撑爆）。
      sendToServer: (data: string | Uint8Array) => {
        const rec = this.sessions.get(record.id)
        if (!rec || rec.status !== 'connected') return
        if (typeof data === 'string') rec.transport?.write(data)
        else rec.transport?.writeBytes(Buffer.from(data.buffer, data.byteOffset, data.byteLength))
      },
      // 进度条、Saved 文案都由 trzsz 自己拼好，当普通会话数据下发，
      // 于是回滚、搜索、会话录制全都自动生效
      emitText: (text: string) => {
        if (!text) return
        this.handlers?.onData(record.id, text)
        recorder.appendOutput(record.id, text)
      },
      emitState: (state: TrzszState) => this.handlers?.onTrzszState?.(record.id, state),
      /*
       * 记录身份在这里补齐：桥接层不认识会话表（依赖方向反过来才是错），
       * 而 connectionId / connectionName / target 只有 SessionRecord 有。
       * 与 SFTP 侧一致：快照下来，之后会话关掉也不会变成「未知连接」。
       */
      recordTransfer: (rec) => {
        void upsertRecord({
          ...rec,
          connectionId: record.connectionId,
          connectionName: record.connectionName,
          target: record.target,
          // 回查实时进度用；身份仍是上面三个快照字段
          sessionId: record.id
        })
      },
      pickSaveDirectory: pickTrzszSaveDirectory,
      pickSendFiles: pickTrzszSendFiles
    }
  }

  private zmodemHooks(record: SessionRecord): ZmodemBridgeHooks {
    return {
      sendToServer: (bytes: Buffer) => {
        const rec = this.sessions.get(record.id)
        if (!rec || rec.status !== 'connected') return
        rec.transport?.writeBytes(bytes)
      },
      emitState: (state: ZmodemStateEvent) => this.handlers?.onZmodemState?.(state),
      emitConfirm: (event: ZmodemConfirmEvent) => this.handlers?.onZmodemConfirm?.(event),
      emitBytes: (bytes: Buffer) => {
        const shown = bytes.toString('utf8')
        if (!shown) return
        this.handlers?.onData(record.id, shown)
        recorder.appendOutput(record.id, shown)
      },
      pickSaveDirectory: pickZmodemSaveDirectory,
      pickSendFiles: pickZmodemSendFiles,
      identity: () => ({
        connectionId: record.connectionId,
        connectionName: record.connectionName,
        target: record.target
      })
    }
  }

  /* ------------------------------------------------------------------ *
   *  延迟探测
   * ------------------------------------------------------------------ */

  /**
   * 全局轮转探针。
   *
   * 旧实现是「每个会话一个 setInterval」，连接一多就变成每 5 秒 × N 条
   * `exec('echo')` 同时压到各条链路上，CPU 与网络往返都翻倍，是卡顿主因之一。
   * 现在改成单一节拍器：每秒只探一个会话，按会话列表轮转。
   * 会话越多，单个会话的刷新间隔越长，但总负载恒定。
   */
  private probeTimer: NodeJS.Timeout | null = null
  private probeCursor = 0
  private probeBusyChecker: ((sessionId: string) => boolean) | null = null

  private ensureProbeTicker(): void {
    if (this.probeTimer) return
    this.probeTimer = setInterval(() => this.probeTick(), PROBE_TICK_MS)
  }

  private stopProbeTicker(): void {
    if (!this.probeTimer) return
    clearInterval(this.probeTimer)
    this.probeTimer = null
    this.probeCursor = 0
  }

  private probeTick(): void {
    // 只剩需要探测的会话才走节拍，避免空转
    const live = [...this.sessions.values()]
    if (live.length === 0) {
      this.stopProbeTicker()
      return
    }
    this.probeCursor = (this.probeCursor + 1) % live.length
    const record = live[this.probeCursor]
    if (!record || record.closed || record.status !== 'connected') return
    if (Date.now() - (record.probedAt ?? 0) < PROBE_MIN_GAP_MS) return
    if (this.probeBusyChecker?.(record.id)) return
    this.probeOne(record)
  }

  private probeOne(record: SessionRecord): void {
    // busy 标记避免一次没回来又发下一次（慢设备上会出现请求堆积）
    if (record.probing) return
    record.probing = true
    record.probedAt = Date.now()
    const t0 = record.probedAt
    const finish = (): void => {
      record.probing = false
    }
    try {
      const client = record.client
      if (!client) {
        finish()
        return
      }
      client.exec('echo', (err, stream) => {
        if (err || !stream) {
          finish()
          return
        }
        let done = false
        const complete = (): void => {
          if (done) return
          done = true
          clearTimeout(guard)
          const ms = Date.now() - t0
          record.latencyMs = ms
          this.handlers?.onLatency(record.id, ms)
          finish()
        }
        // 部分设备 exec 不返回 close：3s 后主动收尾，只丢弃本次结果
        const guard = setTimeout(() => {
          done = true
          try {
            stream.close()
          } catch {
            /* ignore */
          }
          finish()
        }, 3000)

        stream.on('data', () => {})
        stream.stderr.on('data', () => {})
        stream.on('close', complete)
      })
    } catch {
      // 连接瞬断时忽略本次探测
      finish()
    }
  }

  /** 注入 SFTP 预挂载实现（见 sftpPrewarm 字段说明） */
  setSftpPrewarm(fn: (sessionId: string) => Promise<void>): void {
    this.sftpPrewarm = fn
  }

  /** 注入会话繁忙检查：编辑器大文件流式拉取期间跳过延迟探针，避免争抢 exec 槽位 */
  setProbeBusyChecker(fn: (sessionId: string) => boolean): void {
    this.probeBusyChecker = fn
  }

  /**
   * 后台预热 SFTP。失败不抛：预热只是把延迟提前吃掉，
   * 预热不了（服务器禁 SFTP、连接已断）时后续按需挂载照常工作。
   */
  private async prewarmSftp(sessionId: string): Promise<void> {
    const fn = this.sftpPrewarm
    if (!fn) return
    try {
      await fn(sessionId)
    } catch {
      /* 静默：见方法注释 */
    }
  }

  private emitStatus(record: SessionRecord, status: ConnStatus, error?: string, phase?: ConnPhase): void {
    record.status = status
    record.phase = status === 'connecting' ? phase : undefined
    record.error = error
    // 同一 sessionId 已被新记录（重连）占用：旧记录的状态不再外发
    const current = this.sessions.get(record.id)
    if (current && current !== record) return
    this.settleReadyWaiters(record.id, status, error)
    this.handlers?.onStatus(record.id, status, error, record.phase)
  }
}

export const sessionManager = new SessionManager()
