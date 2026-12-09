import type * as React from 'react'
import { SquareTerminal } from 'lucide-react'
import { useI18n } from '@/i18n'
import { ContextMenu, EmptyState } from '@/components/ui'
import { PAGE_SIZE } from './connectionSidebar/constants'
import { ConnDialogs } from './connectionSidebar/ConnDialogs'
import { GroupDialogs } from './connectionSidebar/GroupDialogs'
import { GroupSection } from './connectionSidebar/GroupSection'
import { buildConnMenuItems, buildGroupMenuItems } from './connectionSidebar/menus'
import { SidebarHeader } from './connectionSidebar/SidebarHeader'
import { useSidebarState, type OnEditConnection } from './connectionSidebar/useSidebarState'

/**
 * 左侧连接列表：分组折叠、搜索、双击打开、右键菜单、从剪贴板识别 ssh 命令。
 *
 * 本文件只做编排：状态与动作在 connectionSidebar/useSidebarState，
 * 分组 / 连接行 / 头部 / 右键菜单 / 弹层各自成文件，DOM 顺序与拆分前一致。
 */
export function ConnectionSidebar({ onEdit }: { onEdit: OnEditConnection }): React.JSX.Element {
  const { t } = useI18n()
  const s = useSidebarState(onEdit)
  const { connections, groups, matchedTotal, menu, closeMenu, groupMenu, setSelectedIds } = s

  return (
    <div className="flex h-full flex-col">
      <SidebarHeader s={s} />

      <div
        data-testid="connection-sidebar"
        className="panel-body"
        onKeyDown={(e) => {
          // Esc 随时清掉多选（没有顶部横栏了，键盘要有兜底出口）
          if (e.key === 'Escape') setSelectedIds(new Set())
        }}
        onClick={(e) => {
          // 点空白处取消选择
          if (e.target === e.currentTarget) setSelectedIds(new Set())
        }}
      >
        {
          /* 搜索命中但被分页截断时给个提示，否则用户以为结果就这么点 */
        }
        {s.deferredKeyword.trim().length > 0 && matchedTotal > 0 && (
          <div className="px-2 py-1 text-3xs text-ink-3">
            {t('conn.ui.sidebar.matchedCount', { count: matchedTotal })}
            {matchedTotal > PAGE_SIZE &&
              t('conn.ui.sidebar.matchedPaged', { pageSize: PAGE_SIZE })}
          </div>
        )}

        {groups.length === 0 && (
          <EmptyState
            icon={<SquareTerminal size={26} />}
            title={
              connections.length === 0
                ? t('conn.ui.sidebar.emptyTitle')
                : t('conn.ui.sidebar.emptySearchTitle')
            }
            hint={
              connections.length === 0
                ? t('conn.ui.sidebar.emptyHint')
                : t('conn.ui.sidebar.emptySearchHint')
            }
          />
        )}

        {groups.map(({ group, items }) => (
          <GroupSection key={group} s={s} group={group} items={items} />
        ))}
      </div>

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildConnMenuItems(s, t, menu.target)}
          onClose={closeMenu}
        />
      )}

      {groupMenu.menu && (
        <ContextMenu
          x={groupMenu.menu.x}
          y={groupMenu.menu.y}
          items={buildGroupMenuItems(s, t, groupMenu.menu.target)}
          onClose={groupMenu.closeMenu}
        />
      )}

      <GroupDialogs s={s} />

      <ConnDialogs s={s} />
    </div>
  )
}
