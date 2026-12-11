import type * as React from 'react'
import { clampPercent } from '@/lib/progress'
import { cn } from '@/lib/utils'

/*
 * 进度条唯一出口。
 *
 * 之前 11 处各写一遍「轨道 + 填充」，高矮（h-0.5 / h-1 / h-1.5）、圆角、
 * 轨道底色（bg-raised / bg-edge / bg-edge-soft）全都不一样，同一版界面上
 * 并排放着就像来自三个产品。
 *
 * 填充用 scaleX 而不是改 width：宽度是布局属性，每来一个进度事件就重排
 * 整条轨道；scaleX 只走合成器，不碰布局。轨道仍然 overflow-hidden +
 * 圆角，100% 时与轨道完全重合，视觉上等价。
 * 视觉铁律禁的是「交互动效里的 transform 缩放」（按钮按下缩到 0.97 那种），
 * 进度条是数据驱动的等比拉伸，不受该条限制。
 */

export type ProgressTone = 'accent' | 'success' | 'danger' | 'muted'

/** 高度：2xs 用于极窄的顶条，xs 用于列表行，sm 用于独立卡片里的主进度。 */
export type ProgressSize = '2xs' | 'xs' | 'sm'

const TONE_CLASS: Record<ProgressTone, string> = {
  accent: 'bg-accent',
  success: 'bg-success',
  danger: 'bg-danger',
  muted: 'bg-ink-3'
}

const SIZE_CLASS: Record<ProgressSize, string> = {
  '2xs': 'h-0.5',
  xs: 'h-1',
  sm: 'h-1.5'
}

export function ProgressBar({
  value,
  tone = 'accent',
  size = 'xs',
  rounded = true,
  pulse = false,
  label,
  className
}: {
  value: number
  tone?: ProgressTone
  size?: ProgressSize
  /** 贴边使用的进度条（顶在最外侧）不需要圆角 */
  rounded?: boolean
  /** 等待中（还没有字节流动）时让填充呼吸，表示"在等"而不是"卡死" */
  pulse?: boolean
  /** 无障碍名；不传视为纯装饰，避免读屏念一串无名进度条 */
  label?: string
  className?: string
}): React.JSX.Element {
  const pct = clampPercent(value)
  return (
    <div
      className={cn(
        'w-full bg-raised',
        SIZE_CLASS[size],
        rounded && 'overflow-hidden rounded-full',
        className
      )}
      role={label ? 'progressbar' : undefined}
      aria-label={label}
      aria-valuenow={label ? Math.round(pct) : undefined}
      aria-valuemin={label ? 0 : undefined}
      aria-valuemax={label ? 100 : undefined}
      aria-hidden={label ? undefined : true}
    >
      <div
        className={cn(
          'h-full origin-left transition-transform duration-fast ease-out-expo',
          rounded && 'rounded-full',
          TONE_CLASS[tone],
          pulse && 'animate-pulse-soft'
        )}
        style={{ transform: `scaleX(${pct / 100})` }}
      />
    </div>
  )
}
