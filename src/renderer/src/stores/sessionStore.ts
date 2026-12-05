import { useMemo } from 'react'
import { create } from 'zustand'
import type { ConnKind, ConnPhase, ConnStatus, Connection, ReconnectEvent } from '@shared/types'
import { connectionTarget, describeSerialTarget } from '@shared/serialDisplay'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import { uid } from '@/lib/utils'
import { tNow } from '@/i18n/core'
import { isNestedPane, paneOwnerOf } from '@/lib/paneRegistry'
import { useToastStore } from './toastStore'
import { forgetCwd, resetSessionCwd } from './cwdStore'
import { forgetSession as forgetHighlight } from '@/lib/highlightRuntime'
import { invalidateDir } from '@/lib/dirCache'
import { forgetUploadDir } from '@/lib/uploadDir'
import { forgetSessionData } from '@/lib/sessionDataBus'
import { emitSessionClosed } from '@/lib/sessionLifecycle'

/**
 * 终端实例注册表：TerminalView 挂载时注册，卸载时注销。
 * 会话事件（EVT_SESSION_DATA）到达时按 sessionId 直接写入对应 xterm。
 */
export interface TerminalEntry {
  term: Terminal
  fit: FitAddon
  search: SearchAddon
}

export const terminalRegistry = new Map<string, TerminalEntry>()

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
}

/**
 * 侧栏视图的旧类型别名。
 * 布局状态已迁到 `stores/layoutStore.ts`（那里叫 ActivityView），
 * 这里保留别名是为了不让历史引用一次性全红；新代码请直接用 ActivityView。
 */
export type SidebarView = 'connections' | 'files' | 'history' | 'logs' | 'tunnels'

interface SessionState {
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
  updateStatus: (id: string, status: ConnStatus, error?: string, phase?: ConnPhase) => void
  updateLatency: (id: string, ms: number) => void
  setSize: (id: string, cols: number, rows: number) => void
  reorder: (from: number, to: number) => void
  cycle: (delta: 1 | -1) => void
  /** 取某会话的延迟（ms）；未探测到返回 undefined */
  latencyOf: (id: string) => number | undefined
}

export const useSessionStore = create<SessionState>()((set, get) => ({
  sessions: [],
  activeId: null,
  latencyById: {},
  reconnectById: {},
  unreadById: {},
  tabLeftAt: {},

  applyReconnect: (e) =>
    set((s) => {
      const next = { ...s.reconnectById }
      // 重连成功或彻底放弃后不再需要显示，清掉
      if (e.phase === 'restored' || e.phase === 'gave-up') delete next[e.sessionId]
      else next[e.sessionId] = e
      return { reconnectById: next }
    }),

  cancelReconnect: (id) => {
    void window.api.session.reconnectCancel(id)
    set((s) => {
      const next = { ...s.reconnectById }
      delete next[id]
      return { reconnectById: next }
    })
  },

  open: (conn) => {
    const id = uid()
    const session: SessionUi = {
      id,
      connectionId: conn.id,
      connectionName: conn.name,
      host: conn.host,
      username: conn.username,
      kind: conn.kind,
      target: connectionTarget(conn),
      title: conn.name,
      status: 'connecting',
      cols: 80,
      rows: 24,
      createdAt: Date.now(),
      serialConfig: conn.kind === 'serial' && conn.serial ? { ...conn.serial } : undefined
    }
    // 会话打开不再抢占左侧栏视图。
    // 旧行为是「连接成功就自动展开文件树」，那是在文件树独占左栏的年代；
    // 现在文件只是活动栏的一个视图，自动切过去会把用户正在看的连接列表顶掉，
    // 而用户此刻最想看的恰恰是「我点的那台机器连上了没有」。
    set((s) => ({ sessions: [...s.sessions, session], activeId: id }))

    // 后台建立连接；终端挂载后会把真实尺寸通过 resize 同步过去
    /*
     * 必须带 catch：session.open 走的是 preload 里的裸 ipcRenderer.invoke，
     * 不经过渲染层的 call() 包装。主进程 handler 抛异常或窗口已销毁时
     * 返回的是 rejected promise，只写 .then 会漏成 unhandledrejection ——
     * 用户看到的只是「一直转圈」，状态停在 connecting。
     */
    void window.api.session
      .open({ sessionId: id, connectionId: conn.id, cols: 80, rows: 24 })
      .then((res) => {
        if (!res.ok) {
          get().updateStatus(id, 'error', res.error)
          useToastStore.getState().push({
            kind: 'error',
            title: tNow('term.session.connectFailed', { name: conn.name }),
            detail: res.error
          })
        }
      })
      .catch((e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e)
        get().updateStatus(id, 'error', reason)
        useToastStore.getState().push({
          kind: 'error',
          title: tNow('term.session.connectFailed', { name: conn.name }),
          detail: reason
        })
      })

    return id
  },

  reconnect: (id) => {
    const s = get().sessions.find((x) => x.id === id)
    if (!s || s.status === 'connecting' || s.status === 'connected') return
    resetSessionCwd(id)
    get().updateStatus(id, 'connecting')
    terminalRegistry
      .get(id)
      ?.term.write(`\r\n\x1b[90m${tNow('term.session.reconnectingBanner')}\x1b[0m\r\n`)
    // 复用同一 sessionId：xterm 实例、滚动内容、文件树都保留
    void window.api.session
      .open({ sessionId: id, connectionId: s.connectionId, cols: s.cols, rows: s.rows })
      .then((res) => {
        if (!res.ok) {
          get().updateStatus(id, 'error', res.error)
          useToastStore.getState().push({
            kind: 'error',
            title: tNow('term.session.reconnectFailed', { name: s.connectionName }),
            detail: res.error
          })
        }
      })
      .catch((e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e)
        get().updateStatus(id, 'error', reason)
        useToastStore.getState().push({
          kind: 'error',
          title: tNow('term.session.reconnectFailed', { name: s.connectionName }),
          detail: reason
        })
      })
  },

  openTerminal: (hostId) => {
    const { sessions } = get()
    const hostIdx = sessions.findIndex((x) => x.id === hostId)
    const host = sessions[hostIdx]
    if (!host) return null
    if (host.status !== 'connected') {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('term.session.notConnectedTitle'),
        detail: tNow('term.session.notConnectedDetail')
      })
      return null
    }
    /*
     * 串口没有「再开一个 shell」这回事：所谓新终端只会复用一个物理串口，
     * 两条界面争同一份字节流。UI 上的按钮已经禁用了，但 Ctrl+Shift+T
     * 直接调这个函数，绕过了 disabled。
     */
    if (host.kind === 'serial') {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('term.session.serialNoMulti')
      })
      return null
    }
    const id = uid()
    const n = sessions.filter((x) => x.connectionId === host.connectionId).length + 1
    const session: SessionUi = {
      id,
      connectionId: host.connectionId,
      connectionName: host.connectionName,
      host: host.host,
      username: host.username,
      kind: host.kind,
      target: host.target,
      title: `${host.connectionName} (${n})`,
      status: 'connecting',
      cols: host.cols,
      rows: host.rows,
      createdAt: Date.now()
    }
    // 新标签紧跟在所属会话后面
    const next = [...sessions]
    next.splice(hostIdx + 1, 0, session)
    set({ sessions: next, activeId: id })

    void window.api.session
      .openShell({
        sessionId: id,
        connectionId: host.connectionId,
        hostSessionId: hostId,
        cols: host.cols,
        rows: host.rows
      })
      .then((res) => {
        if (!res.ok) {
          get().updateStatus(id, 'error', res.error)
          useToastStore.getState().push({
            kind: 'error',
            title: tNow('term.session.newTerminalFailed'),
            detail: res.error
          })
        }
      })
      .catch((e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e)
        get().updateStatus(id, 'error', reason)
        useToastStore.getState().push({
          kind: 'error',
          title: tNow('term.session.newTerminalFailed'),
          detail: reason
        })
      })
    return id
  },

  close: (id) => {
    // 用户主动关闭：必须取消自动重连，否则标签关了还会被"重连"拉回来
    void window.api.session.reconnectCancel(id)
    void window.api.session.close(id)
    const { sessions, activeId } = get()
    const idx = sessions.findIndex((s) => s.id === id)
    const next = sessions.filter((s) => s.id !== id)
    let nextActive = activeId
    if (activeId === id) {
      nextActive = next[Math.min(idx, next.length - 1)]?.id ?? null
    }
    set({ sessions: next, activeId: nextActive })
    // 会话用完即弃：cwd / 输入追踪器 / home 缓存都跟着走，否则 id 复用
    // （重连沿用同一个 id）时会带着上一台机器的目录跳过去。
    forgetCwd(id)
    // 高亮同理：半行缓冲 + 已挂的装饰都必须跟着会话一起消失，否则 id 复用
    // 会把上一台机器的半行拼到新会话的第一行前面，染色位置全错。
    forgetHighlight(id)
    // 输出总线同理：id 复用时残留的积压帧会被新会话重放，必须一起清掉
    forgetSessionData(id)
    /*
     * 这几项原来跟着会话一起泄漏（id 复用后还会串味）：
     * - 目录缓存：不失效的话新会话进同一路径直接看到上一台机器的列表；
     * - 上次上传目录：会默认传到对端不存在的路径；
     * - 延迟/重连进度：新会话一上线就顶着一个旧数字。
     */
    invalidateDir(id)
    forgetUploadDir(id)
    // 未读与「离开时刻」同理：id 复用后残留的 true 会让新标签一出生就带个圆点
    const { unreadById, tabLeftAt, latencyById, reconnectById } = get()
    const patch: Partial<SessionState> = {}
    if (unreadById[id] || tabLeftAt[id] !== undefined) {
      const nextUnread = { ...unreadById }
      const nextLeft = { ...tabLeftAt }
      delete nextUnread[id]
      delete nextLeft[id]
      patch.unreadById = nextUnread
      patch.tabLeftAt = nextLeft
    }
    // 延迟与重连进度同样按会话记账，关会话必须带走
    if (latencyById[id] !== undefined) {
      const next = { ...latencyById }
      delete next[id]
      patch.latencyById = next
    }
    if (reconnectById[id] !== undefined) {
      const next = { ...reconnectById }
      delete next[id]
      patch.reconnectById = next
    }
    if (Object.keys(patch).length > 0) set(patch)
    /*
     * 跨 store 清理走订阅，而不是在 sessionStore 里反向 import 四个 store。
     * 订阅者在各自模块初始化时注册（trzsz / sftp / batch / tunnel），
     * 这里只管在「本会话的本地状态都清完」之后广播一次。
     */
    emitSessionClosed(id)
  },

  closeOthers: (id) => {
    const { sessions, close } = get()
    for (const s of sessions) {
      if (s.id !== id) close(s.id)
    }
  },

  setActive: (id) => {
    const { sessions, activeId, tabLeftAt, unreadById } = get()
    if (!sessions.some((s) => s.id === id)) return
    /*
     * 切标签时记下「离开上一屏」的时刻，并顺手把要切进去那屏的未读清掉。
     * 按**标签**（pane owner）而不是按会话记账：同一屏里的几格是一起看见的，
     * 焦点在 A 格时 B 格的输出同样属于「用户正看着这一屏」。
     */
    const prevOwner = activeId ? paneOwnerOf(activeId) : null
    const nextOwner = paneOwnerOf(id)
    const patch: Partial<SessionState> = { activeId: id }
    if (prevOwner && prevOwner !== nextOwner) {
      patch.tabLeftAt = { ...tabLeftAt, [prevOwner]: Date.now() }
    }
    if (unreadById[nextOwner]) {
      const fresh = { ...unreadById }
      delete fresh[nextOwner]
      patch.unreadById = fresh
    }
    set(patch)
  },

  markUnread: (ownerId) =>
    // 已经亮着就不写 state：输出事件很密，无谓的 set 会让标签条持续重渲染
    set((s) => (s.unreadById[ownerId] ? {} : { unreadById: { ...s.unreadById, [ownerId]: true } })),

  clearUnread: (ownerId) =>
    set((s) => {
      if (!s.unreadById[ownerId]) return {}
      const next = { ...s.unreadById }
      delete next[ownerId]
      return { unreadById: next }
    }),

  setTitle: (id, title) =>
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === id ? { ...x, title } : x))
    })),

  applySerialBaud: (id, baudRate) =>
    set((s) => ({
      sessions: s.sessions.map((x) => {
        if (x.id !== id) return x
        if (!x.serialConfig) return { ...x, serialConfig: undefined }
        const serialConfig = { ...x.serialConfig, baudRate }
        return { ...x, serialConfig, target: describeSerialTarget(serialConfig) }
      })
    })),

  updateStatus: (id, status, error, phase) =>
    set((s) => ({
      sessions: s.sessions.map((x) =>
        // 只有 connecting 阶段保留 phase：连上之后它就不再有意义，留着会让状态栏显示残留文案
        (x.id === id ? { ...x, status, error, phase: status === 'connecting' ? phase : undefined } : x)
      )
    })),

  /**
   * 延迟更新只碰 latencyById，不再重建 sessions 数组。
   * 旧实现每次探测都 map 一遍 sessions，App 层的 sessions 订阅随之重渲染，
   * 连带所有 TerminalView 一起重跑（终端一多，每 5 秒就卡一下）。
   */
  updateLatency: (id, ms) =>
    set((s) => {
      if (s.latencyById[id] === ms) return {}
      return { latencyById: { ...s.latencyById, [id]: ms } }
    }),

  latencyOf: (id) => get().latencyById[id],

  setSize: (id, cols, rows) =>
    set((s) => {
      /*
       * 值没变就不重建数组。
       * doFit 跟着 ResizeObserver 每帧跑一次（TerminalView 里有合帧），
       * 但 fit 出来的 cols/rows 大多数帧是一样的 —— 原来无条件 map 重建
       * sessions，导致 App / TabBar / ConnectionSidebar 在拖动窗口期间
       * 每帧全量重渲染。短路之后只有真正发生尺寸变化的帧才重建。
       * （彻底的做法是像 latencyById 那样把尺寸拆成独立 store，
       *   但 cols/rows 还被重连链路读取，先做零风险的短路。）
       */
      const target = s.sessions.find((x) => x.id === id)
      if (!target || (target.cols === cols && target.rows === rows)) return s
      return {
        sessions: s.sessions.map((x) => (x.id === id ? { ...x, cols, rows } : x))
      }
    }),

  reorder: (from, to) =>
    set((s) => {
      if (from === to || from < 0 || to < 0 || from >= s.sessions.length || to >= s.sessions.length) {
        return {}
      }
      const next = [...s.sessions]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return { sessions: next }
    }),

  cycle: (delta) => {
    const { sessions, activeId } = get()
    /*
     * 跳过嵌套分屏格。
     *
     * Ctrl+Tab 是「切标签」，而同一屏里的格子不是标签 —— 把它们也算进来，
     * 用户在一个分屏标签里按 Ctrl+Tab 会看到焦点在两格之间来回横跳、
     * 标签条毫无变化，像卡住了。真正的「标签」= 不属于任何树（或是树主人）。
     * 分屏内部的焦点移动由 Ctrl+Alt+方向键负责。
     */
    const tabs = sessions.filter((s) => !isNestedPane(s.id))
    if (tabs.length < 2) return
    /*
     * 按标签（pane owner）定位当前位次，不是按 activeId 本身：
     * 焦点在子窗格里时 activeId 是 s3 这种嵌套 id，tabs 里根本找不到，
     * idx 永远 -1 → base 永远 0 → 每次都跳到第 2 个标签。
     */
    const owner = activeId ? paneOwnerOf(activeId) : null
    const idx = owner ? tabs.findIndex((s) => s.id === owner) : -1
    const base = idx >= 0 ? idx : 0
    const next = tabs[(base + delta + tabs.length) % tabs.length]
    // 必须走 setActive：直接 set({activeId}) 不清未读圆点、不记离开时刻
    if (next) get().setActive(next.id)
  }
}))

/** 取当前活动会话（非 hook，供事件处理使用） */
export function activeSession(): SessionUi | null {
  const s = useSessionStore.getState()
  return s.sessions.find((x) => x.id === s.activeId) ?? null
}

/**
 * 按 id 取会话的 hook。
 *
 * 为什么不用 useSessionStore((s) => s.sessions.find(...))：
 * 那个 selector 会在**任意会话**变化时重新执行 find —— 包括每 5 秒一次的
 * 延迟探测、任意终端的输出。StatusBar / SideNav / TabBar 是常驻组件，
 * 多标签时每次都要线性扫一遍；TabBar 里每个标签还各扫一次，是 O(n²)。
 *
 * 这里只订阅「这个 id 对应的会话对象」，其余会话变化不会触发重渲染。
 * 返回的也是原引用（不是新对象），符合 zustand 的相等性判断。
 */
export function useSessionById(id: string | null): SessionUi | null {
  return useSessionStore((s) => (id ? (s.sessions.find((x) => x.id === id) ?? null) : null))
}

/**
 * 为 SSH 专属面板（诊断/监控/备份/固件/隧道）挑选在线会话。
 *
 * 串口会话也是 connected，但上面没有 shell：面板拿它去跑 ps/git/rsync
 * 只会得到一串报错，还会把错误日志刷满。所以一律排除 kind === 'serial'。
 */
export function pickSshSession(): SessionUi | null {
  const { sessions, activeId } = useSessionStore.getState()
  const online = sessions.filter((s) => s.status === 'connected' && s.kind !== 'serial')
  return online.find((s) => s.id === activeId) ?? online[0] ?? null
}

/** 会话 id -> 会话对象的索引，供需要遍历多个会话的场景（如侧栏状态点） */
export function useSessionIndex(): Map<string, SessionUi> {
  const sessions = useSessionStore((s) => s.sessions)
  return useMemo(() => new Map(sessions.map((x) => [x.id, x])), [sessions])
}

/*
 * 同步按 id 取会话，给「事件回调」用 —— 那里不能调 hook。
 *
 * 为什么不直接 getState().sessions.find(...)：App.tsx 的终端数据回调每收到一帧
 * 都会取两次会话对象（一次判未读状态、一次判是否串口），而 sessions 是数组，
 * 每帧两次 O(n) 扫描。终端狂刷输出时这段在每个帧上都要跑一遍，多标签时是
 * 可观察到的主线程开销。
 *
 * 索引按「sessions 数组引用」缓存：store 每次改都是换新数组（map 出新的），
 * 所以引用没变就等于内容没变，不必重建 Map。
 */
let indexSource: SessionUi[] | null = null
let indexMap = new Map<string, SessionUi>()

export function getSessionById(id: string): SessionUi | null {
  const sessions = useSessionStore.getState().sessions
  if (sessions !== indexSource) {
    indexSource = sessions
    indexMap = new Map(sessions.map((x) => [x.id, x]))
  }
  return indexMap.get(id) ?? null
}

/** 会话是否为 SSH 类型（串口会话缺省不算） */
export function isSshSession(s: Pick<SessionUi, 'kind'>): boolean {
  return s.kind !== 'serial'
}

/**
 * 只取 SSH 会话。
 *
 * 为什么要有这个 selector：指标、诊断、固件、配置备份、批量执行这些功能
 * 全都建立在「对远端跑一条命令」上（主进程侧统一走 sessionManager.getClient
 * 拿 ssh2 Client 再 execCollect）。串口没有 client，让它出现在这些面板的
 * 设备下拉里，用户选了只会拿到一句「该功能仅支持 SSH 会话」—— 那不如根本
 * 不列出来。串口在 V2.0.0 的定位就是 Console 救急，不是万能终端。
 *
 * 注意这里按「是否串口」判，不是按「是否 connected」判：状态过滤各面板自己
 * 已经在做了，混在一起会让两处规则互相盖住。
 */
export function useSshSessions(): SessionUi[] {
  const sessions = useSessionStore((s) => s.sessions)
  return useMemo(() => sessions.filter(isSshSession), [sessions])
}

/**
 * 当前活动会话的连接类型（用于命令面板的「适用环境」过滤）。
 *
 * 返回 undefined 表示没有活动会话 —— 此时命令面板不做环境过滤，
 * 让人在没连接的时候也能翻看全部命令，而不是打开面板看到一片空白。
 * 只订阅 kind 一个字段，切换标签以外的状态变化（延迟探测、输出）不会触发重渲染。
 */
export function useActiveEnv(): ConnKind | undefined {
  return useSessionStore((s) => {
    const active = s.sessions.find((x) => x.id === s.activeId)
    return active?.kind
  })
}
