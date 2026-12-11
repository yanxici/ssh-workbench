import type * as React from 'react'
import type { MouseEvent } from 'react'
import {
  Braces,
  ChevronDown,
  Clock3,
  MoreHorizontal,
  PanelRightClose,
  Play,
  Plus,
  Search,
  Sparkles,
  Star,
  TrendingUp,
  X
} from 'lucide-react'
import type { Scope, SortMode } from '@/lib/commandSearch'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'

/*
 * ---------- 头部：标题 + 常用操作 ----------
 * 命令栏现在常驻在窗口右侧（默认 380px），比原来的 280px 侧栏宽，
 * 并且不再和连接/文件面板抢位置。头部只留「搜索 / 新建 / 更多 / 收起」
 * 四个高频动作，导入导出之类的低频操作收进 ⋯ 菜单 —— 宽度够了也不该
 * 把头部塞成一排难点的方阵。
 */
export function PanelHead({
  visibleCount,
  horizontal,
  onOpenCenter,
  onNew,
  onMore,
  onCollapse
}: {
  visibleCount: number
  horizontal: boolean
  onOpenCenter: () => void
  onNew: () => void
  onMore: (e: MouseEvent) => void
  onCollapse?: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="panel-head">
      <Play size={13} className="shrink-0 text-ink-3" />
      <span className="panel-title">{t('cmd.panel.title')}</span>
      <span className="panel-count">{visibleCount}</span>
      <span className="flex-1" />
      <button
        className="btn-icon h-6 w-6"
        title={t('cmd.panel.searchAllTitle')}
        aria-label={t('cmd.panel.openCenter')}
        onClick={onOpenCenter}
      >
        <Search size={13} />
      </button>
      <button
        className="btn-icon h-6 w-6"
        title={t('cmd.center.newCommand')}
        aria-label={t('cmd.center.newCommand')}
        onClick={onNew}
      >
        <Plus size={14} />
      </button>
      <button
        className="btn-icon h-6 w-6"
        title={t('cmd.panel.moreActions')}
        aria-label={t('cmd.panel.moreActions')}
        onClick={onMore}
      >
        <MoreHorizontal size={14} />
      </button>
      {onCollapse && (
        <button
          className="btn-icon h-6 w-6"
          title={t('cmd.panel.collapse')}
          aria-label={t('cmd.panel.collapseAria')}
          onClick={onCollapse}
        >
          {horizontal ? <ChevronDown size={13} /> : <PanelRightClose size={13} />}
        </button>
      )}
    </div>
  )
}

/* ---------- 搜索：常驻一行 ---------- */
export function PanelSearch({
  keyword,
  horizontal,
  onChange,
  onClear,
  onArrowDown,
  onEnter
}: {
  keyword: string
  horizontal: boolean
  onChange: (next: string) => void
  onClear: () => void
  onArrowDown: () => void
  onEnter: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className={cn('shrink-0 px-2 pb-1.5 pt-2', horizontal && 'pb-0')}>
      <div className="relative">
        <Search
          size={12}
          className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-3"
        />
        <input
          className="input h-7 pl-7 pr-6 text-xs"
          placeholder={t('cmd.panel.searchPlaceholder')}
          value={keyword}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            // 输入法组合态：Enter/↑↓ 属于候选词选择，不能当列表导航
            if (isImeComposing(e)) return
            /*
             * 必须 stopPropagation：容器上的 onKeyDown 也会处理 Enter/方向键，
             * 否则 ↓ 会在这里定位一次、再冒泡上去整行跳一次，Ctrl+Enter
             * 更是先执行命令再弹编辑框。带修饰键的组合（Ctrl+F 等）也留给外层。
             */
            if (e.ctrlKey || e.metaKey || e.altKey) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              e.stopPropagation()
              onArrowDown()
              return
            }
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              onEnter()
            }
          }}
        />
        {keyword && (
          <button
            className="btn-icon absolute right-0.5 top-1/2 h-5 w-5 -translate-y-1/2"
            title={t('cmd.center.clearSearch')}
            onClick={onClear}
          >
            <X size={11} />
          </button>
        )}
      </div>
    </div>
  )
}

/* ---------- 筛选 chip + 排序：做成一个分段控件，视觉上合并成一条 ---------- */
export function PanelFilters({
  scope,
  sort,
  onPickScope,
  onPickSort
}: {
  scope: Scope
  sort: SortMode
  onPickScope: (next: Scope) => void
  onPickSort: (next: SortMode) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const sortLabel: Record<SortMode, string> = {
    smart: t('cmd.sort.smart'),
    recent: t('cmd.sort.recent'),
    frequent: t('cmd.sort.frequent'),
    name: t('cmd.sort.name')
  }
  const scopes: Array<{ scope: Scope; label: string; icon: React.JSX.Element }> = [
    { scope: { kind: 'all' }, label: t('cmd.panel.scopeAll'), icon: <Braces size={10} /> },
    { scope: { kind: 'pinned' }, label: t('cmd.panel.scopePinned'), icon: <Star size={10} /> },
    { scope: { kind: 'recent' }, label: t('cmd.panel.scopeRecent'), icon: <Clock3 size={10} /> }
  ]
  return (
    <div className="flex shrink-0 items-center gap-1 px-2 pb-1.5">
      <div className="flex items-center gap-0.5 rounded-md bg-raised p-0.5">
        {scopes.map((s) => {
          const on = s.scope.kind === scope.kind
          return (
            <button
              key={s.scope.kind}
              className={cn(
                'flex h-6 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-2xs transition-colors duration-fast',
                on
                  ? 'bg-app font-medium text-ink shadow-[0_1px_2px_rgb(0_0_0/0.06)]'
                  : 'text-ink-3 hover:text-ink-2'
              )}
              onClick={() => onPickScope(on ? { kind: 'all' } : s.scope)}
            >
              {s.icon}
              {s.label}
            </button>
          )
        })}
      </div>
      <span className="flex-1" />
      <button
        className="flex h-6 items-center gap-1 whitespace-nowrap rounded-sm px-1.5 text-2xs text-ink-3 transition-colors duration-fast hover:bg-hover hover:text-ink-2"
        title={t('cmd.panel.sortTitle', { label: sortLabel[sort] })}
        onClick={() =>
          onPickSort(sort === 'smart' ? 'recent' : sort === 'recent' ? 'frequent' : 'smart')
        }
      >
        {sort === 'smart' ? (
          <Sparkles size={11} />
        ) : sort === 'recent' ? (
          <Clock3 size={11} />
        ) : (
          <TrendingUp size={11} />
        )}
        {sortLabel[sort]}
      </button>
    </div>
  )
}
