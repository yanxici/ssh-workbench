import type * as React from 'react'
import { ArrowDownUp, ClipboardPaste, Filter, FolderPlus, Plug, Plus, Search, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import type { SidebarState } from './useSidebarState'

/** 头部：标题 + 总数 + 全局操作（图标化，省一行高度）+ 搜索 + 「只看这组」状态条 */
export function SidebarHeader({ s }: { s: SidebarState }): React.JSX.Element {
  const { t } = useI18n()
  const { connections, keyword, setKeyword, onlyGroup } = s

  return (
    <>
      {
        /* 头部：标题 + 总数 + 全局操作（图标化，省一行高度） */
      }
      <div className="panel-head">
        <Plug size={13} className="shrink-0 text-ink-3" />
        <span className="panel-title">{t('conn.ui.sidebar.title')}</span>
        <span className="panel-count">{connections.length}</span>
        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          <button
            className="btn-icon h-6 w-6"
            title={t('conn.ui.sidebar.transferTitle')}
            aria-label={t('conn.ui.sidebar.transferAria')}
            onClick={(e) => s.transferMenu.openMenu(e, 'transfer')}
          >
            <ArrowDownUp size={13} />
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={t('conn.ui.sidebar.clipboardTitle')}
            aria-label={t('conn.ui.sidebar.clipboardAria')}
            onClick={() => void s.importFromClipboard()}
          >
            <ClipboardPaste size={13} />
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={t('conn.ui.sidebar.newGroup')}
            aria-label={t('conn.ui.sidebar.newGroup')}
            onClick={() => s.setNewGroupOpen(true)}
          >
            <FolderPlus size={13} />
          </button>
          <button
            className="btn-icon h-6 w-6"
            title={t('conn.ui.sidebar.newConnTitle')}
            aria-label={t('conn.ui.sidebar.newConnAria')}
            onClick={() => s.onEdit(null)}
          >
            <Plus size={14} />
          </button>
        </div>
      </div>

      {
        /* 搜索：独占一行，宽度足够看清长主机名 */
      }
      <div className="panel-toolbar">
        <div className="relative flex-1">
          <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-3" />
          <input
            className="input h-7 py-0 pl-7 pr-6 text-xs"
            placeholder={t('conn.search.placeholder')}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          {keyword && (
            <button
              className="absolute right-1 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-sm text-ink-3 hover:text-ink"
              title={t('conn.ui.sidebar.clearSearch')}
              onClick={() => setKeyword('')}
            >
              <X size={12} />
            </button>
          )}
        </div>
      </div>

      {
        /* 「只看这组」明显状态条：双击分组标题触发，避免用户以为其它分组莫名消失 */
      }
      {onlyGroup && (
        <div
          data-testid="only-group-banner"
          className="flex flex-col gap-0.5 border-b border-accent/25 bg-accent/10 px-2.5 py-1.5 text-2xs"
        >
          <div className="flex items-center gap-1.5">
            <Filter size={11} className="shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate font-medium text-ink">
              {t('conn.onlyGroup.banner', { group: s.displayGroup(onlyGroup) })}
            </span>
            <button
              type="button"
              className="shrink-0 rounded-sm border border-accent/35 bg-app/80 px-1.5 py-0.5 text-3xs font-medium text-accent transition-colors hover:bg-accent hover:text-on-accent"
              onClick={() => s.setOnlyGroup(null)}
            >
              {t('conn.onlyGroup.showAll')}
            </button>
          </div>
          <div className="text-3xs text-ink-3">{t('conn.onlyGroup.bannerHint')}</div>
        </div>
      )}
    </>
  )
}
