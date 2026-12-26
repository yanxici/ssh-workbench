import type * as React from 'react'
import type { MouseEvent } from 'react'
import { AlertTriangle, Braces, Folder, Pin } from 'lucide-react'
import type { Command } from '@shared/types'
import { DynamicIcon } from '@/lib/icons'
import { commandPreviewText, nonEmptySteps } from '@/lib/commandMacro'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { WALL_COLS } from './constants'
import type { WallGroup } from './useCenterResults'

/* ---------- 按钮墙：一屏铺开，用眼睛扫而不是靠搜 ---------- */
export function WallView({
  wall,
  resultIndexById,
  cursor,
  pinnedIds,
  onHover,
  onRun,
  onContextMenu,
  onTogglePin
}: {
  wall: WallGroup[]
  resultIndexById: Map<string, number>
  cursor: number
  pinnedIds: string[]
  onHover: (index: number) => void
  onRun: (c: Command) => void
  onContextMenu: (e: MouseEvent, c: Command) => void
  onTogglePin: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex flex-col gap-2">
      {wall.map(({ group, items, contextMatched }) => (
        <div key={group}>
          <div className="mb-1 flex items-center gap-1.5 px-0.5" data-wall-group={group}>
            <Folder size={10} className="shrink-0 text-ink-3/70" />
            <span className="text-2xs font-medium uppercase tracking-wide text-ink-3">
              {group}
            </span>
            {contextMatched && (
              <span
                data-context-badge=""
                title={t('cmd.context.groupTitle')}
                className="shrink-0 rounded-sm bg-accent/15 px-1 text-3xs font-medium leading-3.5 text-accent"
              >
                {t('cmd.context.badge')}
              </span>
            )}
            <span className="font-mono text-2xs text-ink-3/60">{items.length}</span>
          </div>
          <div
            className="grid gap-1"
            style={{ gridTemplateColumns: `repeat(${WALL_COLS}, minmax(0, 1fr))` }}
          >
            {items.map((r) => {
              const c = r.command
              const i = resultIndexById.get(c.id) ?? -1
              const selected = i === cursor
              const pinned = pinnedIds.includes(c.id)
              /*
               * 入场错峰：前 12 张按 12ms 递增，第 13 张起统一 144ms。
               * 整墙 126 张全错峰会排到 1.5s，光标已经能动了卡片还在淡入，
               * 看起来像卡住；而且撞上 smoke 里 Ctrl+K 的耗时压测。
               */
              const delay = i >= 0 && i < 12 ? i * 12 : 144
              return (
                <div
                  key={c.id}
                  data-active={selected}
                  className={cn(
                    'group relative flex min-w-0 cursor-default flex-col gap-1 rounded-lg border px-2 py-1.5 motion-lift motion-in',
                    /*
                     * 浅色外壳里卡片要「白底 + 实边框」才浮得起来。
                     * 之前是 bg-raised（#fafafa）压在 bg-panel（#f8f9fa）上，
                     * 两层只差 1.5%，一屏 126 个按钮边界全糊，整块区域读起来
                     * 像一大片灰，看不出哪里能按。
                     */
                    selected
                      ? 'border-accent/50 bg-select'
                      : 'border-edge bg-app hover:bg-hover'
                  )}
                  style={{ animationDelay: `${delay}ms` }}
                  onMouseEnter={() => i >= 0 && onHover(i)}
                  onClick={() => onRun(c)}
                  onContextMenu={(e) => onContextMenu(e, c)}
                >
                  {/*
                   * w-full 同 CommandPanel：UA 的 align-items:flex-start 会让长命令名撑出卡片
                   */}
                  <span className="flex w-full min-w-0 items-center gap-1.5">
                    <span
                      className={cn(
                        'flex h-5 w-5 shrink-0 items-center justify-center rounded-md border',
                        selected
                          ? 'border-accent/40 bg-app text-accent'
                          : 'border-edge-soft bg-raised text-ink-3'
                      )}
                    >
                      <DynamicIcon name={c.icon ?? 'Terminal'} size={11} />
                    </span>
                    <span className="min-w-0 flex-1 truncate pr-6 text-xs font-medium text-ink">
                      {c.name}
                    </span>
                  </span>
                  {/*
                   * w-full 同 CommandPanel：UA 的 align-items:flex-start 会让长命令撑出卡片
                   */}
                  <span className="w-full min-w-0 truncate font-mono text-3xs leading-tight text-ink-3">
                    {commandPreviewText(c)}
                  </span>
                  {/*
                   * 右上角一个槽：平时是角标，悬停换成收藏操作。
                   * 原来是角标排在名称行末尾、收藏按钮绝对定位盖在同一处，
                   * 悬停时按钮正好压在警示三角上。
                   */}
                  <span className="pointer-events-none absolute right-1 top-1 flex items-center gap-0.5">
                    <span className="flex items-center gap-0.5 transition-opacity duration-fast group-hover:opacity-0">
                      {nonEmptySteps(c.steps).length > 0 && (
                        <span
                          data-macro-badge=""
                          className="rounded-sm bg-warning/15 px-1 text-3xs font-medium leading-3.5 text-warning"
                        >
                          {t('cmd.macro.badge', { count: nonEmptySteps(c.steps).length })}
                        </span>
                      )}
                      {r.contextMatched && (
                        <span
                          data-context-badge=""
                          className="rounded-sm bg-accent/15 px-1 text-3xs font-medium leading-3.5 text-accent"
                        >
                          {t('cmd.context.badge')}
                        </span>
                      )}
                      {pinned && <Pin size={9} className="text-warning" />}
                      {c.confirmRequired && (
                        <AlertTriangle size={9} className="text-warning" />
                      )}
                      {c.variables.length > 0 && (
                        <Braces size={9} className="text-accent/80" />
                      )}
                    </span>
                    <span className="pointer-events-none absolute right-0 top-0 opacity-0 transition-opacity duration-fast group-hover:pointer-events-auto group-hover:opacity-100">
                      <button
                        className={cn(
                          'flex h-5 w-5 items-center justify-center rounded-sm text-ink-3 hover:text-warning',
                          pinned && 'text-warning'
                        )}
                        title={pinned ? t('cmd.card.unpin') : t('cmd.card.pin')}
                        onClick={(e) => {
                          e.stopPropagation()
                          onTogglePin(c.id)
                        }}
                      >
                        <Pin size={10} />
                      </button>
                    </span>
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      ))}
    </div>
  )
}
