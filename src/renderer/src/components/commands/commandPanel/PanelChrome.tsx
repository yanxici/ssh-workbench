import type * as React from 'react'
import { ChevronRight, Play, Search } from 'lucide-react'
import type { Scope } from '@/lib/commandSearch'
import { EmptyState } from '@/components/ui'
import { useI18n } from '@/i18n'

/**
 * 空态文案分三种，不能一律「换个关键字试试」：
 * 命令库是空的、当前环境过滤掉了、真的搜不到 —— 三种情况的下一步动作完全不同。
 */
export function PanelEmpty({
  horizontal,
  commandCount,
  visibleCount,
  searching,
  onOpenCenter
}: {
  horizontal: boolean
  commandCount: number
  visibleCount: number
  searching: boolean
  onOpenCenter: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const emptyTitle =
    commandCount === 0
      ? t('cmd.panel.emptyLibrary')
      : visibleCount === 0 && !searching
        ? t('cmd.panel.emptyEnv')
        : t('cmd.panel.emptySearch')
  const emptyHint =
    commandCount === 0
      ? t('cmd.panel.emptyLibraryHint')
      : visibleCount === 0 && !searching
        ? t('cmd.panel.emptyEnvHint')
        : t('cmd.panel.emptySearchHint')
  const emptyHintShort =
    commandCount === 0
      ? t('cmd.panel.emptyLibraryShort')
      : visibleCount === 0 && !searching
        ? t('cmd.panel.emptyEnvShort')
        : t('cmd.panel.emptySearchShort')

  return horizontal ? (
    <EmptyState
      icon={<Play size={24} />}
      title={emptyTitle}
      hint={emptyHint}
    />
  ) : (
    /* 窄栏里 56px 图标 + 两行长文案会挤成一团，这里用紧凑版 */
    <div className="flex flex-col items-center gap-1.5 px-3 py-10 text-center">
      <Search size={16} className="mb-0.5 text-ink-3/70" />
      <div className="text-xs text-ink-2">{emptyTitle}</div>
      <div className="text-2xs leading-relaxed text-ink-3">{emptyHintShort}</div>
      <button
        className="mt-1 rounded-md border border-edge-soft px-2 py-1 text-2xs text-ink-2 transition-colors hover:border-edge hover:bg-hover hover:text-ink"
        onClick={onOpenCenter}
      >
        {t('cmd.panel.openCenter')} <span className="kbd ml-0.5">Ctrl K</span>
      </button>
    </div>
  )
}

/* ---------- 底部状态：提示键盘用法 ---------- */
export function PanelFooter({
  scope,
  onOpenCenter
}: {
  scope: Scope
  onOpenCenter: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex shrink-0 items-center gap-2 border-t border-edge-soft px-2 py-1 text-2xs text-ink-3">
      <span className="truncate">
        {scope.kind === 'all'
          ? t('cmd.panel.footerHint')
          : scope.kind === 'pinned'
            ? t('cmd.scope.pinned')
            : t('cmd.scope.recent')}
      </span>
      <span className="flex-1" />
      <button
        className="flex items-center gap-0.5 rounded-sm px-1 text-2xs text-ink-3 transition-colors hover:text-accent"
        title={t('cmd.panel.openCenter')}
        onClick={onOpenCenter}
      >
        {t('cmd.panel.centerLink')}
        <ChevronRight size={10} />
      </button>
    </div>
  )
}
