/**
 * TerminalView（及其 xterm 依赖）的按需加载入口。
 *
 * xterm 6 压缩后约 478 KB，是首包里最大的一块。它只服务「已经打开会话」的
 * 场景，启动页/连接管理/命令面板都不需要。拆出去之后首包只保留外壳，
 * 终端在首个会话打开时（或启动空闲时）再拉。
 *
 * 数据不丢的保障在 sessionDataBus：chunk 下载期间到达的字节先入每会话
 * 有界 FIFO，TerminalView 完成 registry.set + ensureZmodem 后统一排空。
 */
import { lazy } from 'react'

const load = (): Promise<unknown> => import('@/components/terminal/TerminalView')

let inflight: Promise<unknown> | null = null

/** 幂等预热：多个入口同时调用只发一次请求。 */
export function loadTerminalChunk(): Promise<unknown> {
  if (!inflight) {
    inflight = load().catch(() => {
      // 偶发加载失败后必须清掉，否则永久缓存一个 resolved 的 Promise，
      // 后续 lazy() 再试也不会重新拉取（与 panelPrefetch 保持一致）。
      inflight = null
      return undefined
    })
  }
  return inflight
}

export const LazyTerminalView = lazy(async () => {
  const mod = await import('@/components/terminal/TerminalView')
  return { default: mod.TerminalView }
})

/**
 * 启动空闲时预热终端 chunk。
 *
 * 不阻塞首屏：requestIdleCallback（不支持时退回 1s setTimeout）。
 * 返回取消函数，组件卸载时调用；已经发出的 import 无法撤回，
 * 但模块缓存保证会话真正打开时不会重复下载。
 */
export function prefetchTerminalChunkIdle(): () => void {
  const ric: (cb: () => void) => number =
    typeof requestIdleCallback === 'function'
      ? (cb) => requestIdleCallback(cb, { timeout: 3000 })
      : (cb) => setTimeout(cb, 1000) as unknown as number
  let cancelled = false
  const handle = ric(() => {
    if (!cancelled) void loadTerminalChunk()
  })
  return () => {
    cancelled = true
    if (typeof cancelIdleCallback === 'function') cancelIdleCallback(handle)
    else clearTimeout(handle)
  }
}
