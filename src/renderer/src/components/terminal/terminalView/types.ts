/**
 * 可写 ref 的最小结构类型。
 *
 * 不直接用 React.MutableRefObject / RefObject：前者在 React 19 类型里已标记弃用，
 * 后者在 React 18 里 current 是只读的 —— 双栈共享代码只能用结构类型兜住两边。
 */
export interface MutableRef<T> {
  current: T
}

/** 只读 ref（容器 DOM 节点），React 18 的 RefObject 与 React 19 的 RefObject 都可赋值 */
export interface ReadonlyRef<T> {
  readonly current: T
}

export interface SearchCount {
  index: number
  count: number
}
