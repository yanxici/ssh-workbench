import type * as React from 'react'
import { cn } from '@/lib/utils'

/* ------------------------------------------------------------------ *
 *  小零件
 * ------------------------------------------------------------------ */

export function SortChip({
  active,
  label,
  icon,
  onClick
}: {
  active: boolean
  label: string
  icon: React.JSX.Element
  onClick: () => void
}): React.JSX.Element {
  return (
    <button
      className={cn(
        'flex h-5 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-2xs transition-colors',
        active ? 'bg-accent/15 text-accent' : 'text-ink-3 hover:bg-hover hover:text-ink-2'
      )}
      onClick={onClick}
    >
      {icon}
      {label}
    </button>
  )
}

export function Hint({ keys, label }: { keys: string; label: string }): React.JSX.Element {
  return (
    <span className="flex items-center gap-1">
      <kbd className="kbd">{keys}</kbd>
      {label}
    </span>
  )
}
