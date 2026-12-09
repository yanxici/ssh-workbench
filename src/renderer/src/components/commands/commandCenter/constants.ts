/**
 * 按钮墙的列数。
 * 键盘 ↑↓ 的步长必须等于它，否则光标会跳到相邻列而不是相邻行。
 */
export const WALL_COLS = 3

/**
 * 模块级空数组哨兵：`?? []` 每次渲染都是新引用，会让下游 useMemo 永不命中缓存。
 * 由 react-hooks/exhaustive-deps 抓出。
 */
export const EMPTY_IDS: string[] = []
export const EMPTY_GROUPS: string[] = []
