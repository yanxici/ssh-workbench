import type * as React from 'react'
import type { ConnStatus, TransferTask } from '@shared/types'
import type { I18nKey } from '@/i18n'

/**
 * 传输聚合。
 *
 * 为什么不能直接订阅 `s.transfers`：传输进行中主进程每 150ms 推一次进度
 * （sftpManager.ts:67 的 PROGRESS_THROTTLE_MS），每次 applyProgress 都
 * `[...s.transfers]` 重建数组（sftpStore.ts:424）。StatusBar 是常驻组件，
 * 订阅整个数组等于每秒跟着重渲染 6.7 次，而且 filter + 两次 reduce 跑在
 * 渲染函数体里，每次重渲染都要重算。
 *
 * 解法：把 filter/reduce 移进 selector，只返回渲染真正用到的四个标量，
 * 用 useShallow 比较。进度推进时如果这四项没变（例如只有 speedBps 变了），
 * 引用不变 → 不重渲染。传输结束、状态切换、百分比变化时才重渲染。
 *
 * 为什么保留 activeCount / activePct 两个派生值而不是订阅原始数组：
 * 渲染只用到 `active.length`、`active[0].direction`、`activePct`，
 * 数组本身从头到尾没被渲染 —— 订阅它就是纯浪费。
 */
export interface TransferSummary {
  activeCount: number
  activePct: number
  /** 第一个活动任务的传输方向，决定状态栏图标 */
  firstDirection: TransferTask['direction'] | null
}

export const IDLE: TransferSummary = { activeCount: 0, activePct: 0, firstDirection: null }

export function summarizeTransfers(list: TransferTask[]): TransferSummary {
  let activeCount = 0
  let knownTotal = 0
  let knownDone = 0
  let ratioSum = 0
  let firstDirection: TransferTask['direction'] | null = null

  for (const t of list) {
    if (t.status !== 'running' && t.status !== 'pending' && t.status !== 'paused') continue
    if (activeCount === 0) firstDirection = t.direction
    activeCount++
    if (t.total > 0) {
      knownTotal += t.total
      knownDone += Math.min(t.transferred, t.total)
      ratioSum += Math.min(t.transferred / t.total, 1)
    }
  }

  let activePct = 0
  if (knownTotal > 0) activePct = Math.round((knownDone / knownTotal) * 100)
  else if (activeCount > 0) activePct = Math.round((ratioSum / activeCount) * 100)

  return { activeCount, activePct, firstDirection }
}

export const STATUS_TEXT_KEY: Record<ConnStatus, I18nKey> = {
  connecting: 'common.status.connecting',
  connected: 'common.status.connected',
  disconnected: 'common.status.disconnected',
  error: 'common.status.error'
}

/*
 * 连接中阶段的细分文案。
 *
 * 为什么值得区分：用户看到「连接中」卡住时，下一步动作完全取决于卡在哪 ——
 * tcp 未通要查网络/防火墙，auth 卡住要查凭据或键盘交互，jump 卡住要查跳板机。
 * 只说「连接中」等于什么都没说。
 */
export const PHASE_LABEL_KEY: Record<string, I18nKey> = {
  tcp: 'common.status.phase.tcp',
  handshake: 'common.status.phase.handshake',
  auth: 'common.status.phase.auth',
  jump: 'common.status.phase.jump',
  shell: 'common.status.phase.shell'
}

export const STATUS_DOT: Record<ConnStatus, string> = {
  connecting: 'bg-warning animate-pulse-soft',
  connected: 'bg-success',
  disconnected: 'bg-ink-3',
  error: 'bg-danger'
}

export const LATENCY_CLS = {
  none: 'text-ink-3',
  good: 'text-success',
  fair: 'text-warning',
  bad: 'text-danger'
} as const

/**
 * 状态栏分隔符。
 *
 * 原来写的是 `<span className="text-edge">|</span>` —— 用文字竖线假装分割线。
 * 问题是这个字符在字体的中线偏上、宽度随字号变化，相邻项一多就出现
 * 高低不齐的「锯齿」。改成 1px×12px 的纯色方块，垂直居中由 flex 保证。
 */
export function Sep(): React.JSX.Element {
  return <span className="h-3 w-px shrink-0 bg-edge" />
}
