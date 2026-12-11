import { create } from 'zustand'
import { describeSerialTarget } from '@shared/serialDisplay'
import { createSessionOpenSlice } from './openSlice'
import { createSessionTabSlice } from './tabSlice'
import type { SessionState } from './types'

/**
 * 会话 store 本体：初始状态 + 轻量字段更新，建连与标签生命周期按 slice 组合进来。
 * 门面 `stores/sessionStore.ts` 只做再导出，子模块一律从这里取 store，不反向依赖门面。
 */
export const useSessionStore = create<SessionState>()((set, get, api) => ({
  sessions: [],
  activeId: null,
  latencyById: {},
  reconnectById: {},
  unreadById: {},
  tabLeftAt: {},

  ...createSessionOpenSlice(set, get, api),
  ...createSessionTabSlice(set, get, api),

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

  updateStatus: (id, status, error, phase, cwd) =>
    set((s) => ({
      sessions: s.sessions.map((x) => {
        if (x.id !== id) return x
        // 只有 connecting 阶段保留 phase：连上之后它就不再有意义，留着会让状态栏显示残留文案
        const nextPhase = status === 'connecting' ? phase : undefined
        // 当事件带有 cwd 时同步更新（仅本地终端通过 OSC 7/9;9 上报时）
        const nextCwd = cwd !== undefined ? cwd : x.cwd
        return { ...x, status, error, phase: nextPhase, cwd: nextCwd }
      })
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
    })
}))
