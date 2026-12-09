import type * as React from 'react'
import type { ReactNode } from 'react'
import { CheckCircle2, Circle, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'

export type StepStatus = 'todo' | 'doing' | 'done' | 'warn'

/** 通用步骤卡片：序号徽标 + 标题/提示 + 状态图标 + 内容区 */
export function StepCard({
  index,
  title,
  hint,
  status,
  children
}: {
  index: number
  title: string
  hint?: string
  status: StepStatus
  children: ReactNode
}): React.JSX.Element {
  return (
    <div className="rounded-lg border border-edge-soft bg-panel">
      <div className="flex items-center gap-2 border-b border-edge-soft px-3 py-2">
        <span
          className={cn(
            'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border text-3xs',
            status === 'done'
              ? 'border-success/50 bg-success/10 text-success'
              : status === 'doing'
                ? 'border-accent/60 bg-accent/15 text-accent'
                : status === 'warn'
                  ? 'border-warning/60 bg-warning/10 text-warning'
                  : 'border-edge text-ink-3'
          )}
        >
          {status === 'done' ? <CheckCircle2 size={12} /> : index}
        </span>
        <span className="text-xs font-semibold text-ink">{title}</span>
        {hint && <span className="truncate text-2xs text-ink-3">{hint}</span>}
        <span className="flex-1" />
        {status === 'doing' && <Loader2 size={12} className="animate-spin text-accent" />}
        {status === 'todo' && <Circle size={10} className="text-ink-3/50" />}
      </div>
      <div className="p-3">{children}</div>
    </div>
  )
}
