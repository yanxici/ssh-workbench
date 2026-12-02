/**
 * ZMODEM 数据派发轻桥。
 *
 * 为什么不让 App.tsx 直接 import `@/lib/zmodem`：
 * `lib/zmodem.ts` 自身 53KB 且静态依赖 `zmodem.js`（122KB）。但没有任何会话挂载
 * `TerminalView` 之前，`isZmodemAttached()` 必然为 false，首屏解析这 175KB 代码纯属浪费。
 * 这里只保留两个极轻的转发函数，真正实现由 `lib/zmodem.ts` 在随终端 chunk 加载时注册进来。
 */
export interface ZmodemDispatchTarget {
  isAttached: (sessionId: string) => boolean
  feed: (sessionId: string, rawBase64?: string, fallbackText?: string) => void
}

let target: ZmodemDispatchTarget | null = null

export function registerZmodemDispatch(next: ZmodemDispatchTarget): void {
  target = next
}

export function isZmodemAttached(sessionId: string): boolean {
  return target ? target.isAttached(sessionId) : false
}

export function feedZmodem(sessionId: string, rawBase64?: string, fallbackText?: string): void {
  target?.feed(sessionId, rawBase64, fallbackText)
}
