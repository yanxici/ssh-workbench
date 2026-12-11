import type * as React from 'react'
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/* ------------------------------------------------------------------ *
 *  表单零件
 * ------------------------------------------------------------------ */

export function Field({
  label,
  hint,
  children,
  className
}: {
  label: string
  hint?: string
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return (
    <div className={cn('field min-w-0', className)}>
      <div className="field-label">
        {label}
        {hint && <span className="ml-1.5 font-normal text-ink-3/80">{hint}</span>}
      </div>
      {children}
    </div>
  )
}

/**
 * 并排两个 Field：标签行与控件行分别对齐（subgrid）。
 *
 * 两栏的 hint 长度不同时，一边标签折两行、一边一行，控件就会上下错位。
 * 用 FieldRow 包起来后，两栏共享「标签行高 = 较高者」，控件永远落在同一条线上。
 * 必须放在外层 grid-cols-2 里（自身占满两列）。
 */
export function FieldRow({
  children,
  className
}: {
  children: ReactNode
  className?: string
}): React.JSX.Element {
  return <div className={cn('field-grid col-span-2', className)}>{children}</div>
}

/**
 * 分段选择器（单选按钮组）。
 *
 * 固定 h-7，所以文字绝不允许换行：truncate（自带 overflow-hidden + ellipsis + whitespace-nowrap），
 * 放不下时显示省略号并用 title 补全 —— 宁可截断也不能撑破按钮。
 * 真放不下时应该给它更宽的容器（col-span-2），而不是让文字折行。
 */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
  disabled,
  className
}: {
  options: ReadonlyArray<{ value: T; label: string; title?: string }>
  value: T
  onChange: (next: T) => void
  disabled?: boolean
  className?: string
}): React.JSX.Element {
  return (
    <div className={cn('flex gap-1', className)} role="radiogroup">
      {options.map((opt) => {
        const active = opt.value === value
        return (
          <button
            key={String(opt.value)}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            title={opt.title ?? opt.label}
            onClick={() => onChange(opt.value)}
            className={cn(
              'h-7 min-w-0 flex-1 truncate rounded-md border px-2 text-xs transition-colors',
              active
                ? 'border-accent/60 bg-accent/15 text-accent'
                : 'border-edge bg-raised text-ink-3 hover:text-ink-2',
              disabled && 'cursor-not-allowed opacity-60'
            )}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
}

export function Toggle({
  checked,
  onChange,
  disabled
}: {
  checked: boolean
  onChange: (next: boolean) => void
  disabled?: boolean
}): React.JSX.Element {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        'relative inline-block h-5 w-9 shrink-0 rounded-full border p-0 align-middle transition-colors duration-fast',
        checked ? 'border-accent/60 bg-accent/90' : 'border-edge bg-edge/70 dark:bg-raised',
        disabled && 'pointer-events-none opacity-45'
      )}
    >
      {/*
       * 轨道 20×36（内径 18×34），旋钮 16×16 留 1px 四周内距，
       * 行程恰好 16px（translate-x-4），走 GPU 合成通道避免重排。
       */}
      <span
        className={cn(
          'absolute left-px top-px h-4 w-4 rounded-full bg-knob shadow-xs transition-transform duration-fast',
          checked ? 'translate-x-4' : 'translate-x-0'
        )}
      />
    </button>
  )
}

/* ------------------------------------------------------------------ *
 *  空状态
 * ------------------------------------------------------------------ */

export function EmptyState({
  icon,
  title,
  hint,
  action
}: {
  icon: ReactNode
  title: string
  hint?: string
  action?: ReactNode
}): React.JSX.Element {
  /*
   * 空态观感取舍：
   * 原来图标外面套了一个 56px 圆角描边方块（border + bg-panel），远看像个
   * 加载骨架占位，而且描边色与周围边框叠在一起，整块显得「有一团脏东西」。
   * 现在把图标本身降到 45% 透明直接放出去，靠留白和字号层级建立秩序 ——
   * 空态是「没有内容」的状态，不该比有内容时更抢眼。
   */
  return (
    <div className="flex h-full flex-col items-center justify-center gap-2 px-8 text-center">
      <span className="mb-1 text-ink-3/45">{icon}</span>
      <div className="text-sm font-medium text-ink-2">{title}</div>
      {hint && <div className="max-w-[340px] text-xs leading-relaxed text-ink-3">{hint}</div>}
      {action && <div className="mt-1.5">{action}</div>}
    </div>
  )
}
