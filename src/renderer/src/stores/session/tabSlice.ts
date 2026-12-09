import type { StateCreator } from 'zustand'
import { isNestedPane, paneOwnerOf } from '@/lib/paneRegistry'
import { forgetCwd } from '../cwdStore'
import { forgetSession as forgetHighlight } from '@/lib/highlightRuntime'
import { invalidateDir } from '@/lib/dirCache'
import { forgetUploadDir } from '@/lib/uploadDir'
import { forgetSessionData } from '@/lib/sessionDataBus'
import { emitSessionClosed } from '@/lib/sessionLifecycle'
import type { SessionState } from './types'

/** 标签生命周期：关闭 / 切换焦点 / 未读圆点 / Ctrl+Tab 轮转 */
export type SessionTabSlice = Pick<
  SessionState,
  'close' | 'closeOthers' | 'setActive' | 'markUnread' | 'clearUnread' | 'cycle'
>

export const createSessionTabSlice: StateCreator<SessionState, [], [], SessionTabSlice> = (
  set,
  get
) => ({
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
})
