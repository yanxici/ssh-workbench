/**
 * 挂在 DOM 元素 `ref=` 上、由自定义 hook 返回的只读引用类型，React 18 / 19 双栈通用。
 *
 * 为什么不直接用 RefObject：
 * - React 18 的 `RefObject<T>` 自带 `current: T | null`，写成 `RefObject<T | null>` 时
 *   TS 按泛型方差比较，赋不给 `LegacyRef<T>`（typecheck:web 直接报错）；
 * - React 19 的 `useRef<T>(null)` 返回 `RefObject<T | null>`，`RefObject<T>` 的 current 又不含 null，
 *   写回 `RefObject<T>` 会在实验库报错。
 * 结构类型不是同一个泛型的实例，TS 只做结构比较，两边的 useRef 结果与 `ref=` 都能对上。
 * 只用于「读 .current + 交给 ref=」的场景；需要手动写 current 的仍用 useRef 原生返回值。
 */
export interface DomRef<T extends Element> {
  readonly current: T | null
}
