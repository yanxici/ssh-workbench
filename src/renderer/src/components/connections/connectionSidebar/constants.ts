/** 分组色标候选：和连接色标同一套语义色，深浅都够辨识 */
export const GROUP_PALETTE = [
  '#ef4444',
  '#f97316',
  '#f59e0b',
  '#84cc16',
  '#22c55e',
  '#14b8a6',
  '#06b6d4',
  '#3b82f6',
  '#6366f1',
  '#8b5cf6',
  '#a855f7',
  '#ec4899'
]

/** 拖动连接时 dataTransfer 的 MIME，和分组拖拽排序（拖分组名）区分开 */
export const CONN_MIME = 'application/x-ssh-conn-ids'

/**
 * 每个分组默认先渲染多少条（滚动到「还有 N 条」按钮时再追加）。
 * 配合 .conn-row-cv（content-visibility），视口外的行不再产生布局/绘制开销，
 * 单批可以放大到 200 —— 减少「继续展开」的点击次数，同时不会拖慢滚动。
 */
export const PAGE_SIZE = 200
/** 超过这个数的分组默认折叠，避免一次铺出几千行 */
export const LARGE_GROUP = 200
/** 避免 selector 在设置尚未加载完成时每次返回新空对象导致无意义重渲染 */
export const EMPTY_COLLAPSED: Record<string, boolean> = {}
