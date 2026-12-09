import type { StateCreator } from 'zustand'
import { connectionTarget } from '@shared/serialDisplay'
import { uid } from '@/lib/utils'
import { tNow } from '@/i18n/core'
import { useToastStore } from '../toastStore'
import { resetSessionCwd } from '../cwdStore'
import { terminalRegistry } from './terminalRegistry'
import type { SessionState, SessionUi } from './types'

/** 建连类动作：新开会话 / 原地重连 / 复用连接开新终端 */
export type SessionOpenSlice = Pick<SessionState, 'open' | 'reconnect' | 'openTerminal'>

export const createSessionOpenSlice: StateCreator<SessionState, [], [], SessionOpenSlice> = (
  set,
  get
) => ({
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
  }
})
