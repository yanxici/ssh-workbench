import type * as React from 'react'
import type { ConnStatus } from '@shared/types'
import { cn } from '@/lib/utils'

/*
 * 状态点唯一出口。
 *
 * 之前 8 处各写一遍 h-1.5 w-1.5 rounded-full + 一串三元色，同一个「连接中」
 * 有的用原生 animate-pulse（Tailwind 默认 2s 淡到 0.5）、有的用 animate-pulse-soft
 * （1.6s 淡到 0.35），两个呼吸节奏并排出现在的同一屏里。
 * 这里只保留 pulse-soft 一套：脉动是同一个语义，节奏也该一致。
 */

/** idle 是「有这个东西但没连上」的淡灰，muted 是「确定断开」的实灰。 */
export type StatusTone = 'success' | 'warning' | 'danger' | 'idle' | 'muted'

/** 连接状态到状态点语义档的唯一映射；呼吸节奏交给 StatusDot 的 pulse */
export const STATUS_TONE: Record<ConnStatus, StatusTone> = {
  connecting: 'warning',
  connected: 'success',
  disconnected: 'muted',
  error: 'danger'
}

const TONE_CLASS: Record<StatusTone, string> = {
  success: 'bg-success',
  warning: 'bg-warning',
  danger: 'bg-danger',
  idle: 'bg-ink-3/40',
  muted: 'bg-ink-3'
}

export function StatusDot({
  tone,
  pulse = false,
  title,
  className
}: {
  tone: StatusTone
  /** 只在「进行中」的态上开：呼吸表示还在等，停下就是卡死 */
  pulse?: boolean
  /** 悬停提示，通常传当前状态的文案；不传视为纯装饰 */
  title?: string
  className?: string
}): React.JSX.Element {
  return (
    <span
      className={cn(
        'h-1.5 w-1.5 shrink-0 rounded-full',
        TONE_CLASS[tone],
        pulse && 'animate-pulse-soft',
        className
      )}
      title={title}
      aria-hidden={title ? undefined : true}
    />
  )
}
