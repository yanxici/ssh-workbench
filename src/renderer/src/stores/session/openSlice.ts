import type { StateCreator, StoreApi } from 'zustand'
import type { SessionInfo } from '@shared/types'
import { connectionTarget } from '@shared/serialDisplay'
import { uid } from '@/lib/utils'
import { tNow } from '@/i18n/core'
import { useToastStore } from '../toastStore'
import { resetSessionCwd } from '../cwdStore'
import { terminalRegistry } from './terminalRegistry'
import type { SessionState, SessionUi } from './types'

/** 建连类动作：新开会话 / 原地重连 / 复用连接开新终端 / 本地终端 */
export type SessionOpenSlice = Pick<
  SessionState,
  'open' | 'reconnect' | 'openTerminal' | 'openLocal'
>

type SetFn = StoreApi<SessionState>['setState']
type GetFn = () => SessionState

interface LocalStartOpts {
  shellId?: string
  cwd?: string
  cols?: number
  rows?: number
  /** 新标签插到这个下标之后；缺省追加到末尾 */
  afterIdx?: number
}

/**
 * 起一个本地终端：先同步插入占位标签，再异步让主进程拉起 PTY。
 *
 * 为什么 id 要同步给出：splitStore 通过 openTerminal 拿新 id 立刻放进分屏格，
 * 等 Promise 回来再给 id 的话，本地会话就没法「向右分屏」。
 * sessionId 由渲染层生成并传给主进程：主进程在 resolve 之前就会广播 connecting /
 * connected，占位标签已在 store 里，这两次状态事件才有地方落。
 */
function startLocal(
  set: SetFn,
  get: GetFn,
  opts: LocalStartOpts
): { id: string; done: Promise<string | null> } {
  const id = uid()
  const cols = opts.cols ?? 80
  const rows = opts.rows ?? 24
  const label = tNow('term.local.title')
  const session: SessionUi = {
    id,
    connectionId: opts.shellId ? `local:${opts.shellId}` : 'local',
    connectionName: label,
    host: '',
    username: '',
    kind: 'local',
    target: label,
    title: label,
    status: 'connecting',
    cols,
    rows,
    createdAt: Date.now()
  }
  set((s) => {
    const next = [...s.sessions]
    const at = opts.afterIdx === undefined ? next.length : opts.afterIdx + 1
    next.splice(at, 0, session)
    return { sessions: next, activeId: id }
  })

  const fail = (reason: string): null => {
    // 用户在打开途中已经关了这个标签：主进程报的「会话已关闭」不必再弹
    if (!get().sessions.some((x) => x.id === id)) return null
    // 打开失败的本地标签没有可「重连」的东西，留着只是一块死屏，直接收掉
    get().close(id)
    useToastStore.getState().push({
      kind: 'error',
      title: tNow('term.local.openFailed'),
      detail: reason
    })
    return null
  }

  const apply = (info: SessionInfo): string | null => {
    if (!get().sessions.some((x) => x.id === id)) return null
    set((s) => ({
      sessions: s.sessions.map((x) =>
        x.id === id
          ? {
              ...x,
              connectionId: info.connectionId,
              connectionName: info.connectionName,
              target: info.target,
              title: info.title || info.connectionName,
              shell: info.shell,
              // 以主进程回报为准：传入的 cwd 可能无效被回退到默认目录 / 家目录
              cwd: info.cwd
            }
          : x
      )
    }))
    return id
  }

  // 同 open()：preload 是裸 invoke，必须 catch，否则 rejected promise 漏成 unhandledrejection
  const done = window.api.session
    .openLocal({ sessionId: id, shellId: opts.shellId, cwd: opts.cwd, cols, rows })
    .then((res) => (res.ok ? apply(res.data) : fail(res.error)))
    .catch((e: unknown) => fail(e instanceof Error ? e.message : String(e)))
  return { id, done }
}

export const createSessionOpenSlice: StateCreator<SessionState, [], [], SessionOpenSlice> = (
  set,
  get
) => ({
  openLocal: (shellId, cwd) => startLocal(set, get, { shellId, cwd }).done,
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
    /*
     * 本地 Shell 退出后没有「原地重连」：PTY 进程已经没了，同 id 再开主进程会直接
     * 返回旧记录。走 SSH 的 session.open 更糟 —— connectionId 是 local:xxx，必报错。
     * 断开遮罩里的「重新打开」按钮会新开一个本地标签；这里（含断开后按回车）一律不动。
     */
    if (s.kind === 'local') return
    resetSessionCwd(id)
    get().updateStatus(id, 'connecting')
    terminalRegistry
      .get(id)
      ?.term.write(`\r\n\x1b[90m${tNow('term.session.reconnectingBanner')}\x1b[0m\r\n`)
    // 复用同一 sessionId：xterm 实例、滚动内容、文件树都保留；先取消在途自动重连避免双定时器并发
    void window.api.session
      .reconnectCancel(id)
      .catch(() => undefined)
      .then(() => {
        const cur = get().sessions.find((x) => x.id === id)
        if (!cur || cur.status !== 'connecting') return
        return window.api.session.open({
          sessionId: id,
          connectionId: s.connectionId,
          cols: cur.cols,
          rows: cur.rows
        })
      })
      .then((res) => {
        if (!res) return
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
    /*
     * 本地会话「再开一个终端」= 用同一个 Shell、同一个起始目录再起一个 PTY，与原标签
     * 是否还活着无关，所以放在 connected 判断之前。id 同步返回，分屏能直接用。
     * 原标签还没等到主进程回报时 shell / cwd 为空，交给主进程按设置默认值兜底。
     */
    if (host.kind === 'local') {
      return startLocal(set, get, {
        shellId: host.shell?.id,
        cwd: host.cwd,
        cols: host.cols,
        rows: host.rows,
        afterIdx: hostIdx
      }).id
    }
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
  }
})
