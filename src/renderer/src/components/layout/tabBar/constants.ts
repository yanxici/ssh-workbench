import type { ConnStatus, WorkspaceSnapshot } from '@shared/types'
import { countLeaves, leafIds, type PaneNode } from '@/lib/paneTree'

/** 「刚跑完」的标签高亮持续时间。0.6s 的动画 + 一次停顿，太短会看不见 */
export const FLASH_MS = 1200

export const STATUS_DOT: Record<ConnStatus, string> = {
  connecting: 'bg-warning animate-pulse-soft',
  connected: 'bg-success',
  disconnected: 'bg-ink-3',
  error: 'bg-danger'
}

/** 横向滚动条滑块最小宽度（px）。太窄会点不中，24 是能用鼠标拖住的下限。 */
export const MIN_THUMB = 24

/*
 * 标签硬上限（阶段 3，Q11=a）。
 *
 * 会话标签此前无上限：开 40 个 SSH 会话就挂 40 个标签节点，每个都带闭包、
 * 拖拽监听与状态订阅，且标签条本身横向滚动 —— 这是「打开很多会话后 UI 变钝」
 * 的来源之一。20 是「同时比对多台现场设备」的常见上限。
 *
 * 超出的会话不会被「丢掉」：它们仍在侧栏连接列表里，只是不占标签位；
 * 标签条会提示还有几个未显示，避免「标签凭空消失」的困惑。
 */
export const MAX_TABS = 20

export const EMPTY_SNAPSHOTS: WorkspaceSnapshot[] = []

/** 标签/编辑器文件名：取路径最后一段，根路径等取不到时退回整串 */
export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1) || path
}

/** 该标签的分屏格数；1 = 没分屏 */
export function paneCountOf(trees: Record<string, PaneNode>, id: string): number {
  return trees[id] ? countLeaves(trees[id]) : 1
}

/** 右键的目标可能是一个嵌套格（从终端右键进来的场景）；分屏一律按标签主人算 */
export function ownerOfPane(trees: Record<string, PaneNode>, id: string): string {
  for (const [ownerId, node] of Object.entries(trees)) {
    if (leafIds(node).includes(id)) return ownerId
  }
  return id
}
