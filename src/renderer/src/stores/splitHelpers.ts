import type { PersistedPane, SplitLayoutMap } from '@shared/types'
import { useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { resetPaneIndex, setPaneOwner } from '@/lib/paneRegistry'
import { isLeaf, leafIds, type PaneNode } from '@/lib/paneTree'

/**
 * splitStore 的纯辅助逻辑与持久化编码。
 * 只依赖 sessionStore / settingsStore，不得反向 import splitStore（保持 DAG）。
 */

/** 把树里所有叶子重新登记到共享索引（每次 set 之后调一次） */
export function reindex(trees: Record<string, PaneNode>): void {
  resetPaneIndex()
  for (const [ownerId, node] of Object.entries(trees)) {
    for (const id of leafIds(node)) setPaneOwner(id, ownerId)
  }
}

export function ownerFor(trees: Record<string, PaneNode>, sessionId: string): string | null {
  for (const [ownerId, node] of Object.entries(trees)) {
    if (leafIds(node).includes(sessionId)) return ownerId
  }
  return null
}

/* ------------------------------------------------------------------ *
 *  持久化：树里存 connectionId，不存 sessionId
 * ------------------------------------------------------------------ */

/**
 * 为什么存 connectionId：sessionId 每次启动都是新的（uid()），存它下次启动
 * 一个都对不上。connectionId 是用户资产，跨启动稳定。
 * 代价是恢复时要把 connectionId 换回「这次启动新建的会话」——
 * 由于分屏只在同一连接内，恢复顺序是确定的：第一个叶子复用标签自身的会话，
 * 其余按顺序各开一个 shell。
 */
function encodeTree(node: PaneNode, connOf: (sessionId: string) => string | null): PersistedPane | null {
  if (isLeaf(node)) {
    const c = connOf(node.sessionId)
    return c ? { t: 'l', c } : null
  }
  const a = encodeTree(node.children[0], connOf)
  const b = encodeTree(node.children[1], connOf)
  if (!a || !b) return null
  return { t: 's', d: node.dir, r: node.ratio, k: [a, b] }
}

function persistedOwnerConnection(ownerId: string): string | null {
  const conn = useSessionStore.getState().sessions.find((s) => s.id === ownerId)?.connectionId
  return conn ?? null
}

/** 把当前全部树写回设置（合并：只覆盖本次有树的连接，其余保持原样） */
export function persist(trees: Record<string, PaneNode>): void {
  const { sessions } = useSessionStore.getState()
  const connOf = (sessionId: string): string | null =>
    sessions.find((s) => s.id === sessionId)?.connectionId ?? null

  /*
   * 在**已有**布局上合并，不要用当前打开的树整张覆盖：
   * 用户这一刻只开了 A 连接的分屏，B/C 的分屏记录不该因为「没打开」就被抹掉。
   * 反过来，某连接当前是单格（没有树）时必须把它那条删掉，否则把分屏合回去
   * 之后重启又会按旧记录重新裂开。
   */
  const layout: SplitLayoutMap = { ...(useSettingsStore.getState().settings.splitLayout ?? {}) }
  const splitConns = new Set<string>()
  /*
   * 注意下面收集 splitConns 时**也要算上副窗格所属的连接**：
   * 删旧记录的判据是「当前没有树」，而分屏的另一半（connB 开成 connA 里的
   * 副窗格）本来就没有自己的树 —— 旧实现会把它的记录一起删掉，
   * 用户把 connB 从分屏里拆出来后，它曾经的分屏布局已经凭空没了。
   */
  for (const [ownerId, node] of Object.entries(trees)) {
    const conn = persistedOwnerConnection(ownerId)
    if (!conn) continue
    const enc = encodeTree(node, connOf)
    if (enc) {
      layout[conn] = enc
      splitConns.add(conn)
      // 副窗格所属的连接也算「有分屏记录」，别被下面的清理误删
      for (const id of leafIds(node)) {
        const leafConn = connOf(id)
        if (leafConn) splitConns.add(leafConn)
      }
    }
  }
  for (const s of sessions) {
    if (!splitConns.has(s.connectionId)) delete layout[s.connectionId]
  }
  /*
   * 先同步乐观更新内存里的 settings，再发异步 IPC。
   *
   * 这条顺序是必须的：update() 要等主进程回包才 set，期间 settings.splitLayout
   * 还是旧值。关掉 2 格分屏里的一格后，React 立刻提交 sessions=[s2] 的那一帧，
   * App 的恢复 effect 读到的 layout 仍是那份 2 格记录、trees[s2] 又已被删掉，
   * 于是当场 restoreFor(s2) 把刚关掉的分屏再裂一遍 —— 窗格「复活」。
   * 自己写第一手，读到的就永远是最新意图。
   */
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, splitLayout: layout } }))
  /*
   * 只有树（多格）才有必要存；单格标签下次照常由 lastOpenSessions 恢复。
   * 这里刻意不 await：拖拽松手时落盘不能卡住 UI。
   */
  void useSettingsStore.getState().update({ splitLayout: layout })
}

export function persistedLeafCount(p: PersistedPane): number {
  if (p.t === 'l') return 1
  return persistedLeafCount(p.k[0]) + persistedLeafCount(p.k[1])
}

/**
 * 树根的键必须是这一屏里还活着的一格。
 * 关掉原来的标签（树根那格）后，剩下的 split 子树不能继续挂在死 id 下 ——
 * 否则所有叶子都会被登记成「别人的分屏格」而被界面过滤掉。
 */
export function rootKeyFor(ownerId: string, node: PaneNode): string {
  const ids = leafIds(node)
  if (ids.includes(ownerId)) return ownerId
  return ids[0] ?? ownerId
}

/** closeOtherTabs 内部用：判断某会话是否在「要保留的格子集合」里 */
export function isNestedPaneLocal(
  trees: Record<string, PaneNode>,
  sessionId: string,
  keep: Set<string>
): boolean {
  if (keep.has(sessionId)) return true
  for (const node of Object.values(trees)) {
    if (leafIds(node).includes(sessionId) && leafIds(node).every((id) => keep.has(id))) return true
  }
  return false
}
