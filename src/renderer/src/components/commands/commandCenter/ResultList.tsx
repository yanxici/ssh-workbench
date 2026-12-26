import type * as React from 'react'
import type { MouseEvent } from 'react'
import { CornerDownLeft, Pin } from 'lucide-react'
import type { Command } from '@shared/types'
import type { RankedCommand } from '@/lib/commandSearch'
import { DynamicIcon } from '@/lib/icons'
import { commandPreviewText, nonEmptySteps } from '@/lib/commandMacro'
import { cn, formatRelativeTime } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { Highlight } from '../Highlight'

/* ---------- 列表：有搜索词时按相关度排序 ---------- */
export function ResultList({
  results,
  cursor,
  pinnedIds,
  onHover,
  onRun,
  onContextMenu,
  onTogglePin
}: {
  results: RankedCommand[]
  cursor: number
  pinnedIds: string[]
  onHover: (index: number) => void
  onRun: (c: Command) => void
  onContextMenu: (e: MouseEvent, c: Command) => void
  onTogglePin: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      {results.map((r, i) => {
        const c = r.command
        const selected = i === cursor
        const pinned = pinnedIds.includes(c.id)
        return (
          <div
            key={c.id}
            data-active={selected}
            data-result-row=""
            className={cn(
              'group flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 transition-colors',
              selected ? 'bg-accent/15' : 'hover:bg-hover'
            )}
            onMouseMove={() => onHover(i)}
            onClick={() => onRun(c)}
            onContextMenu={(e) => onContextMenu(e, c)}
          >
            <span
              className={cn(
                'flex h-6 w-6 shrink-0 items-center justify-center rounded-md border',
                selected
                  ? 'border-accent/40 bg-accent/10 text-accent'
                  : 'border-edge-soft bg-raised text-ink-3'
              )}
            >
              <DynamicIcon name={c.icon ?? 'Terminal'} size={12} />
            </span>

            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <span className="truncate text-xs font-medium text-ink">
                  <Highlight text={c.name} indices={r.nameIndices} />
                </span>
                {nonEmptySteps(c.steps).length > 0 && (
                  <span
                    data-macro-badge=""
                    className="shrink-0 rounded-sm bg-warning/15 px-1 text-3xs font-medium leading-4 text-warning"
                  >
                    {t('cmd.macro.badge', { count: nonEmptySteps(c.steps).length })}
                  </span>
                )}
                {r.contextMatched && (
                  <span
                    data-context-badge=""
                    className="shrink-0 rounded-sm bg-accent/15 px-1 text-3xs font-medium leading-4 text-accent"
                  >
                    {t('cmd.context.badge')}
                  </span>
                )}
                {pinned && <Pin size={10} className="shrink-0 text-warning" />}
                {r.via && (
                  <span
                    className="shrink-0 rounded-sm border border-edge-soft px-1 text-3xs leading-4 text-ink-3"
                    title={t('cmd.center.viaAlias', { via: r.via })}
                  >
                    ≈{r.via}
                  </span>
                )}
                {c.confirmRequired && (
                  <span className="shrink-0 rounded-sm border border-warning/40 px-1 text-3xs leading-4 text-warning/90">
                    {t('cmd.center.dangerBadge')}
                  </span>
                )}
              </div>
              <div className="truncate font-mono text-2xs text-ink-3">
                <Highlight text={commandPreviewText(c)} indices={r.cmdIndices} />
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <span className="hidden shrink-0 text-2xs text-ink-3 group-hover:inline">
                {c.group || t('cmd.defaultGroup')}
              </span>
              {c.useCount > 0 && (
                <span
                  className="shrink-0 font-mono text-2xs text-ink-3"
                  title={t('cmd.tip.usedCount', { count: c.useCount })}
                >
                  ×{c.useCount}
                </span>
              )}
              {c.lastUsedAt && (
                <span className="hidden shrink-0 text-2xs text-ink-3 sm:inline">
                  {formatRelativeTime(c.lastUsedAt)}
                </span>
              )}
              <button
                className={cn(
                  'btn-icon h-6 w-6 shrink-0',
                  pinned ? 'opacity-100 text-warning' : 'opacity-0 group-hover:opacity-100'
                )}
                title={pinned ? t('cmd.card.unpin') : t('cmd.card.pin')}
                onClick={(e) => {
                  e.stopPropagation()
                  onTogglePin(c.id)
                }}
              >
                <Pin size={11} />
              </button>
              {selected && (
                <kbd className="kbd shrink-0">
                  <CornerDownLeft size={9} className="inline" />
                </kbd>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
}
