import { create } from 'zustand'
import type { PersistedPane } from '@shared/types'
import { uid } from '@/lib/utils'
import { tNow } from '@/i18n/core'
import { useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { useToastStore } from './toastStore'
import {
  MAX_PANES,
  countLeaves,
  isLeaf,
  leafIds,
  removeLeaf,
  replaceLeaf,
  setRatio,
  type PaneDir,
  type PaneNode
} from '@/lib/paneTree'
import {
  isNestedPaneLocal,
  ownerFor,
  persist,
  persistedLeafCount,
  reindex,
  rootKeyFor
} from './splitHelpers'

/**
 * 分屏状态：一个标签 = 一棵 pane 树。
 *
 * 树按**标签自身的 sessionId**（owner）存。会话列表仍然是唯一的「有哪些终端」，
 * 树只描述「这一屏里怎么摆」。因此：
 *   - 不在任何树里的会话 = 单格标签（绝大多数情况，零额外开销）；
 *   - 树里只剩一格时直接把树删掉，那一格重新变成普通标签（不需要「折叠」这个动作）。
 *
 * 为什么不做跨连接分屏：新格是靠 session.openShell 复用**同一条 SSH 连接**开的
 * （与「新建终端（复用此连接）」完全同一条链路）。跨连接要再建一条独立连接，
 * 还要处理两套重连/延迟/断开遮罩的差异，收益远小于复杂度。
 */

interface SplitState {
  /** owner sessionId -> 树 */
  trees: Record<string, PaneNode>
  /**
   * 同步输入开关：owner sessionId -> 是否开启。
   *
   * 按**标签**存而不是按会话存：同步是「这一屏里所有格子一起收字」的临时状态，
   * 焦点在哪一格不影响它属于哪个标签。刻意不持久化 —— 下次启动的标签是新的
   * sessionId，恢复出来的开关会指向不存在的标签，等于给下一次开机埋一个
   * 「敲字进了四台机器」的惊喜。
   */
  syncByTab: Record<string, boolean>
  /** 临时最大化的窗格：owner sessionId -> 被放大的 sessionId（不持久化） */
  zoomedPaneByTab: Record<string, string | null>
  /** 同步输入临时静音：sessionId -> 是否跳过广播（不持久化） */
  syncMutedIds: Record<string, boolean>
  /**
   * 正在拖分隔条。TerminalView 的 fit 会查这个开关直接跳过 ——
   * 拖动期间每帧 fit 会让 xterm 重排整屏，画面抖得没法用。
   */
  draggingSplit: boolean
  /** 拖拽结束后自增，所有已挂载终端据此各 fit 一次 */
  refitTick: number

  splitPane: (sessionId: string, dir: PaneDir) => string | null
  closePane: (sessionId: string) => void
  closeTab: (ownerId: string) => void
  closeOtherTabs: (ownerId: string) => void
  setSplitRatio: (ownerId: string, splitId: string, ratio: number) => void
  setDragging: (dragging: boolean) => void
  /** 切换某标签的同步输入；单窗格时直接拒绝（没有「其他格子」可同步） */
  toggleSync: (ownerId: string) => void
  /** 关掉某标签的同步输入（关分屏 / 关标签时自动调用） */
  clearSync: (ownerId: string) => void
  /** 临时把某一格铺满舞台；再次调用同一格还原 */
  toggleZoomPane: (ownerId: string, sessionId: string) => void
  /** 同步广播时临时跳过某一格 */
  toggleSyncMute: (sessionId: string) => void
  /** 会话列表变了之后清掉指向已消失会话的格子 */
  reconcile: () => void
  /** 从持久化结构恢复某标签的分屏（由 App 在会话连上后调用） */
  restoreFor: (sessionId: string) => void
}

export const useSplitStore = create<SplitState>()((set, get) => ({
  trees: {},
  syncByTab: {},
  zoomedPaneByTab: {},
  syncMutedIds: {},
  draggingSplit: false,
  refitTick: 0,

  splitPane: (sessionId, dir) => {
    const { trees } = get()
    const ownerId = ownerFor(trees, sessionId) ?? sessionId
    const base = trees[ownerId] ?? { type: 'leaf', sessionId }
    if (countLeaves(base) >= MAX_PANES) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('term.split.maxTitle', { max: MAX_PANES }),
        detail: tNow('term.split.maxDetail')
      })
      return null
    }
    // 复用同一连接开新 shell；失败（未连接）会自己 toast，这里直接放弃
    const newId = useSessionStore.getState().openTerminal(sessionId)
    if (!newId) return null

    const next = replaceLeaf(base, sessionId, {
      type: 'split',
      id: uid(),
      dir,
      ratio: 0.5,
      children: [{ type: 'leaf', sessionId }, { type: 'leaf', sessionId: newId }]
    })
    const out = { ...trees, [ownerId]: next }
    reindex(out)
    set((s) => {
      const zoomedPaneByTab = { ...s.zoomedPaneByTab }
      delete zoomedPaneByTab[ownerId]
      return { trees: out, zoomedPaneByTab }
    })
    persist(out)
    return newId
  },

  closePane: (sessionId) => {
    const { trees } = get()
    const ownerId = ownerFor(trees, sessionId)
    // 不在树里 = 单格标签，等价于关标签
    if (!ownerId) {
      useSessionStore.getState().close(sessionId)
      return
    }
    const node = trees[ownerId]
    const next = removeLeaf(node, sessionId)
    /*
     * 焦点交接必须在 close() 之前判断：close() 会顺手把 activeId 挪到相邻
     * 会话上，而那可能正好是刚变成隐藏嵌套格的那一个，事后再比对永不成立。
     */
    const wasActive = useSessionStore.getState().activeId === sessionId
    useSessionStore.getState().close(sessionId)

    const out = { ...trees }
    delete out[ownerId]
    if (!next || isLeaf(next)) {
      /*
       * 缩回单窗格 = 没有「其他格子」可同步了，开关必须跟着消失。
       * 留着它会变成一颗哑弹：下次在同一标签里再分屏，用户以为自己开的是
       * 一次新的同步，实际上上一次的开启状态还在，敲的字直接进了所有窗格。
       */
      get().clearSync(ownerId)
    } else {
      const rootId = rootKeyFor(ownerId, next)
      moveSyncFlag(ownerId, rootId)
      out[rootId] = next
    }

    /*
     * 顺序很关键：先把新树写进 store 并刷新映射，再交接焦点。
     * 旧实现先 setActive 后 reindex，paneOwnerOf 在这中间读到的是旧树 ——
     * 焦点落在一个已经不存在的窗格上，下一次分屏会按错的 owner 建树。
     */
    reindex(out)
    set((s) => {
      const zoomedPaneByTab = { ...s.zoomedPaneByTab }
      const zoomed = zoomedPaneByTab[ownerId]
      if (!next || !zoomed || !leafIds(next).includes(zoomed)) delete zoomedPaneByTab[ownerId]
      const syncMutedIds = { ...s.syncMutedIds }
      delete syncMutedIds[sessionId]
      return { trees: out, zoomedPaneByTab, syncMutedIds }
    })
    persist(out)
    // 焦点接管：关掉的那格如果是焦点，交给剩下的第一格
    if (wasActive && next) {
      const fallback = leafIds(next)[0]
      if (fallback) useSessionStore.getState().setActive(fallback)
    }
  },

  closeTab: (ownerId) => {
    const { trees } = get()
    const node = trees[ownerId]
    if (!node) {
      useSessionStore.getState().close(ownerId)
      return
    }
    /*
     * 整标签一次摘掉，不能复用 closePane 逐格关。
     *
     * 逐格关时关掉第 1 格、树上还剩 1 格，persist 走「单格 = 没有分屏」分支
     * 把 settings.splitLayout[connId] 删掉 —— 用户只是关标签，下次重开这个连接
     * 就再也拿不回自己的分屏了。关整标签必须保留布局记录。
     *
     * 做法：先把树从 store 里摘掉（persist 只会看到「这个连接没有树」，
     * 而它的 session 也刚被关掉，清理循环不会碰它），再逐个关 shell。
     */
    const ids = leafIds(node)
    const out = { ...trees }
    delete out[ownerId]
    reindex(out)
    get().clearSync(ownerId)
    set((s) => {
      const zoomedPaneByTab = { ...s.zoomedPaneByTab }
      delete zoomedPaneByTab[ownerId]
      const syncMutedIds = { ...s.syncMutedIds }
      for (const id of ids) delete syncMutedIds[id]
      return { trees: out, zoomedPaneByTab, syncMutedIds }
    })
    // 每个 shell 都要单独 session.close，一次性从 sessions 里抹掉会漏掉主进程侧
    for (const id of ids) useSessionStore.getState().close(id)
    persist(out)
  },

  closeOtherTabs: (ownerId) => {
    const { trees } = get()
    const { closeTab } = get()
    const keep = new Set(trees[ownerId] ? leafIds(trees[ownerId]) : [ownerId])
    for (const s of useSessionStore.getState().sessions) {
      if (!keep.has(s.id) && !isNestedPaneLocal(trees, s.id, keep)) closeTab(s.id)
    }
  },

  setSplitRatio: (ownerId, splitId, ratio) => {
    const { trees } = get()
    const node = trees[ownerId]
    if (!node) return
    const next = setRatio(node, splitId, ratio)
    if (next === node) return
    const out = { ...trees, [ownerId]: next }
    set({ trees: out })
  },

  setDragging: (dragging) => {
    set(dragging ? { draggingSplit: true } : { draggingSplit: false, refitTick: get().refitTick + 1 })
    // 松手才落盘：拖拽期间每帧写 settings.json 是纯浪费
    if (!dragging) persist(get().trees)
  },

  toggleSync: (ownerId) => {
    const { trees, syncByTab } = get()
    const node = trees[ownerId]
    // 单窗格没有「其他格子」，开了只会让用户以为同步生效了
    if (!node || isLeaf(node)) return
    const next = { ...syncByTab }
    if (next[ownerId]) delete next[ownerId]
    else next[ownerId] = true
    set({ syncByTab: next })
  },

  clearSync: (ownerId) => {
    const { syncByTab } = get()
    if (!syncByTab[ownerId]) return
    const next = { ...syncByTab }
    delete next[ownerId]
    set({ syncByTab: next })
  },

  toggleZoomPane: (ownerId, sessionId) => {
    const { trees, zoomedPaneByTab } = get()
    const node = trees[ownerId]
    if (!node || isLeaf(node) || !leafIds(node).includes(sessionId)) return
    const next = { ...zoomedPaneByTab }
    if (next[ownerId] === sessionId) {
      delete next[ownerId]
    } else {
      next[ownerId] = sessionId
      useSessionStore.getState().setActive(sessionId)
    }
    set({ zoomedPaneByTab: next, refitTick: get().refitTick + 1 })
  },

  toggleSyncMute: (sessionId) => {
    const { syncMutedIds } = get()
    const next = { ...syncMutedIds }
    if (next[sessionId]) delete next[sessionId]
    else next[sessionId] = true
    set({ syncMutedIds: next })
  },

  reconcile: () => {
    const { trees } = get()
    const alive = new Set(useSessionStore.getState().sessions.map((s) => s.id))
    let changed = false
    const out: Record<string, PaneNode> = {}
    for (const [ownerId, node] of Object.entries(trees)) {
      let cur: PaneNode | null = node
      for (const id of leafIds(node)) {
        if (!alive.has(id)) cur = cur ? removeLeaf(cur, id) : null
      }
      if (!cur || isLeaf(cur)) {
        changed = true
        // 会话掉线后树被收缩成单格：同步开关同样失效（理由见 closePane）
        if (get().syncByTab[ownerId]) get().clearSync(ownerId)
        continue
      }
      if (cur !== node) changed = true
      /*
       * 树根可能是一格已经消失的会话（owner 自己先死了）。继续拿死 id 当键，
       * reindex 会把剩下的格子全登记成「别人的嵌套格」，TabBar / 工作区按
       * isNestedPane 过滤后整个标签从界面上消失。换到还活着的第一格。
       */
      const rootId = rootKeyFor(ownerId, cur)
      if (rootId !== ownerId) {
        changed = true
        moveSyncFlag(ownerId, rootId)
      }
      out[rootId] = cur
    }
    if (!changed) return
    reindex(out)
    set((s) => {
      const zoomedPaneByTab = { ...s.zoomedPaneByTab }
      for (const [ownerId, sessionId] of Object.entries(zoomedPaneByTab)) {
        if (!sessionId) continue
        const tree = out[ownerId]
        if (!tree || !leafIds(tree).includes(sessionId)) delete zoomedPaneByTab[ownerId]
      }
      const syncMutedIds = { ...s.syncMutedIds }
      for (const id of Object.keys(syncMutedIds)) {
        if (!alive.has(id)) delete syncMutedIds[id]
      }
      return { trees: out, zoomedPaneByTab, syncMutedIds }
    })
  },

  restoreFor: (sessionId) => {
    const { trees } = get()
    if (trees[sessionId]) return
    /*
     * 已经是别人树里的一格就直接放弃。分屏格同样会 connected、同样带
     * connectionId，放它进来就会按同一个布局再开一整棵树（s3、s4……无限）。
     */
    if (ownerFor(trees, sessionId)) return
    const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId)
    if (!session) return
    const saved = useSettingsStore.getState().settings.splitLayout?.[session.connectionId]
    if (!saved) return
    // 单格布局没有恢复价值（就是普通标签）
    if (saved.t !== 's') return

    /*
     * 按顺序补开 shell。
     * openTerminal 是同步插入会话、异步建连的，所以这里可以连续调用 ——
     * 第一格的 sessionId 直接用标签自身的，后面每格各要一个新 id。
     * 任一步返回 null（未连接/失败）就停在当前格数，不把半成品树写进 store。
     */
    const ids: string[] = [sessionId]
    const need = persistedLeafCount(saved) - 1
    for (let i = 0; i < need; i++) {
      const id = useSessionStore.getState().openTerminal(sessionId)
      if (!id) break
      ids.push(id)
    }
    if (ids.length < 2) return

    let cursor = 0
    const build = (p: PersistedPane): PaneNode | null => {
      if (p.t === 'l') {
        const id = ids[cursor++]
        return id ? { type: 'leaf', sessionId: id } : null
      }
      const a = build(p.k[0])
      const b = build(p.k[1])
      if (!a || !b) return null
      return { type: 'split', id: uid(), dir: p.d, ratio: p.r, children: [a, b] }
    }
    const node = build(saved)
    if (!node || isLeaf(node)) return
    const out = { ...trees, [sessionId]: node }
    reindex(out)
    set({ trees: out })
  }
}))

/** 树换了根键时把同步开关跟着搬过去（开关按标签存） */
function moveSyncFlag(from: string, to: string): void {
  if (from === to) return
  const { syncByTab } = useSplitStore.getState()
  if (!syncByTab[from]) return
  const next = { ...syncByTab }
  delete next[from]
  next[to] = true
  useSplitStore.setState({ syncByTab: next })
}
