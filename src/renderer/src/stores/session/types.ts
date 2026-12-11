import type {
  ConnKind,
  ConnPhase,
  ConnStatus,
  Connection,
  LocalShellInfo,
  ReconnectEvent
} from '@shared/types'

export interface SessionUi {
  id: string
  connectionId: string
  connectionName: string
  host: string
  username: string
  /**
   * 连接类型。缺省按 'ssh'（V1.x 会话没有这个字段）。
   * 串口会话的 host/username 是空串，凡是要展示地址的地方都不能自己拼。
   */
  kind?: ConnKind
  /**
   * 统一显示名：SSH 为 `user@host`，串口为 `COM3 · 115200 8N1`。
   *
   * 打开标签时本地先用 shared/serialDisplay 算一遍（标签要立刻有名字，
   * 等主进程回话就有一帧空白），主进程 list() 里给的是同一个函数的结果。
   */
  target: string
  title: string
  status: ConnStatus
  /** 连接阶段（仅 connecting 时有值），用于状态栏分阶段提示 */
  phase?: ConnPhase
  error?: string
  latencyMs?: number
  cols: number
  rows: number
  createdAt: number
  /**
   * 串口参数快照（SSH 会话没有）。
   *
   * 存下来是为了「会话中途改波特率」能就地重算 target ——
   * 只改波特率一个字段，显示名却是由端口 + 速率 + 帧格式拼出来的，
   * 不存配置就只能拿字符串硬替换，迟早换成 `COM3120000` 这种鬼东西。
   */
  serialConfig?: Connection['serial']
  /** 本地终端所用 Shell（仅 kind === 'local'），「重新打开 / 新终端」靠它选回同一个 Shell */
  shell?: LocalShellInfo
  /**
   * 本地终端打开时主进程最终生效的绝对目录（仅 kind === 'local'）。
   * 分屏 / 新终端沿用它，右键「在资源管理器中打开目录」也靠它。
   * 只记打开时刻的值：本地 Shell 里 cd 之后不会回传，这里不假装跟随。
   */
  cwd?: string
}

/**
 * 侧栏视图的旧类型别名。
 * 布局状态已迁到 `stores/layoutStore.ts`（那里叫 ActivityView），
 * 这里保留别名是为了不让历史引用一次性全红；新代码请直接用 ActivityView。
 */
export type SidebarView = 'connections' | 'files' | 'history' | 'logs' | 'tunnels'

export interface SessionState {
  sessions: SessionUi[]
  activeId: string | null
  /**
   * 延迟单独存放，不塞进 sessions。
   * 原因：App 层订阅的是 `s.sessions`，一旦为了更新延迟而重建整个数组，
   * 每 5 秒（探测周期）× 每个会话都会触发一次全量重渲染，终端数量一多就卡。
   * 拆出来后只有真正读延迟的 StatusBar 会重渲染。
   */
  latencyById: Record<string, number>
  /**
   * 自动重连进度：sessionId -> 事件。
   * 与 latencyById 同理拆出来，避免每次重连进度变化都重建 sessions 数组
   * 导致所有终端跟着重渲染。
   */
  reconnectById: Record<string, ReconnectEvent>
  /**
   * 后台标签的未读标记：标签 id -> 有没有没看过的输出。
   * 与 latencyById 同理由单独存放：终端输出每秒可能来上百次，塞进 sessions
   * 就得重建数组，App 层订阅者随之重渲染，连带所有 xterm 一起重跑。
   */
  unreadById: Record<string, boolean>
  /**
   * 离开某个标签的时刻：标签 id -> 时间戳。
   * 专供「离开不足 500ms 不点亮圆点」这条通融规则 —— Ctrl+Tab 快速扫过一串
   * 标签时，每个标签都会收到几帧输出，那不是「后台在跑东西」。
   */
  tabLeftAt: Record<string, number>

  /** 收到主进程的重连事件 */
  applyReconnect: (e: ReconnectEvent) => void
  /** 取消自动重连（用户主动关闭标签时） */
  cancelReconnect: (id: string) => void

  open: (conn: {
    id: string
    name: string
    host: string
    username: string
    kind?: ConnKind
    serial?: Connection['serial']
  }) => string
  /** 断开 / 失败的会话原地重连（同一标签、保留终端内容） */
  reconnect: (id: string) => void
  /** 在指定会话的 SSH 连接上新建一个终端标签（免重新登录），返回新会话 id */
  openTerminal: (hostId: string) => string | null
  /**
   * 打开一个本地终端标签并切为活跃；shellId 缺省由主进程选默认 Shell。
   * 返回新会话 id，打开失败返回 null（错误已 toast）。
   */
  openLocal: (shellId?: string, cwd?: string) => Promise<string | null>
  close: (id: string) => void
  closeOthers: (id: string) => void
  setActive: (id: string) => void
  /** 记一个未读（后台标签收到可见输出时由 App 调用） */
  markUnread: (ownerId: string) => void
  /** 清掉未读（切回该标签、或该标签被关掉时） */
  clearUnread: (ownerId: string) => void
  setTitle: (id: string, title: string) => void
  /**
   * 串口会话改了波特率：更新配置快照并重算 target。
   * 由 SerialBootBar 在切换成功后调用 —— 主进程是唯一权威，这里只跟随。
   */
  applySerialBaud: (id: string, baudRate: number) => void
  updateStatus: (id: string, status: ConnStatus, error?: string, phase?: ConnPhase, cwd?: string) => void
  updateLatency: (id: string, ms: number) => void
  setSize: (id: string, cols: number, rows: number) => void
  reorder: (from: number, to: number) => void
  cycle: (delta: 1 | -1) => void
  /** 取某会话的延迟（ms）；未探测到返回 undefined */
  latencyOf: (id: string) => number | undefined
}
