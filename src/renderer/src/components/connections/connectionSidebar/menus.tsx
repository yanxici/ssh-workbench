import { Copy, FolderInput, FolderPlus, Pencil, Plug, Plus, Trash2 } from 'lucide-react'
import type { Connection } from '@shared/types'
import type { MenuEntry } from '@/components/ui'
import type { useI18n } from '@/i18n'
import type { SidebarState } from './useSidebarState'

type Translate = ReturnType<typeof useI18n>['t']

/** 分组右键菜单：新建 / 重命名 / 删除 */
export function buildGroupMenuItems(s: SidebarState, t: Translate, group: string): MenuEntry[] {
  const { onlyGroup } = s
  return [
    {
      label: t('conn.ui.sidebar.menu.newInGroup'),
      icon: <Plus size={12} />,
      onClick: () => s.onEdit(null, { group })
    },
    {
      label: t('conn.ui.sidebar.menu.renameGroup'),
      icon: <Pencil size={12} />,
      onClick: () => s.setRenamingGroup(group)
    },
    {
      label: t('conn.ui.sidebar.menu.newGroupEllipsis'),
      icon: <FolderPlus size={12} />,
      onClick: () => s.setNewGroupOpen(true)
    },
    {
      label:
        onlyGroup === group
          ? t('conn.ui.sidebar.menu.unfocusGroup')
          : t('conn.ui.sidebar.menu.focusGroup'),
      onClick: () => s.setOnlyGroup(onlyGroup === group ? null : group)
    },
    {
      label: t('conn.ui.sidebar.menu.groupColor'),
      separatorBefore: true,
      onClick: () => s.setColorForState(group)
    },
    {
      label: t('conn.ui.sidebar.menu.deleteGroup'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      onClick: () => s.setPendingDeleteGroup(group)
    }
  ]
}

/*
 * 右键菜单。
 *
 * 批量操作放在这里而不是顶部工具栏：选中连接时突然多出一条横栏，
 * 会把列表整体往下推、打断扫视，用起来很难受。
 * 改成「多选后右键 → 菜单顶部出现批量项」，界面不动，操作还更顺手。
 */
export function buildConnMenuItems(s: SidebarState, t: Translate, c: Connection): MenuEntry[] {
  const { selectedIds, menu } = s
  const batch = selectedIds.size > 1 && selectedIds.has(c.id) ? [...selectedIds] : null

  if (batch) {
    return [
      {
        label: t('conn.ui.sidebar.menu.batchMove', { count: batch.length }),
        icon: <FolderInput size={12} />,
        // 菜单会在 onClick 之前先关掉，坐标得在这里抢先存下来
        onClick: () => {
          if (menu) s.setBatchMove({ ids: batch, x: menu.x, y: menu.y })
        }
      },
      {
        label: t('conn.ui.sidebar.menu.batchTags', { count: batch.length }),
        icon: <Pencil size={12} />,
        onClick: () => s.setBatchTagsOpen(true)
      },
      {
        label: t('conn.ui.sidebar.menu.batchDelete', { count: batch.length }),
        icon: <Trash2 size={12} />,
        danger: true,
        onClick: () => s.setPendingBatchDelete(true)
      },
      {
        label: t('conn.ui.sidebar.menu.clearSelection'),
        separatorBefore: true,
        onClick: () => s.setSelectedIds(new Set())
      }
    ]
  }

  return [
    { label: t('conn.ui.sidebar.menu.connect'), icon: <Plug size={12} />, onClick: () => s.openConnection(c) },
    { label: t('conn.ui.sidebar.menu.edit'), icon: <Pencil size={12} />, onClick: () => s.onEdit(c) },
    {
      label: t('conn.ui.sidebar.menu.duplicate'),
      icon: <Copy size={12} />,
      onClick: () => void s.duplicateConnection(c)
    },
    {
      label: t('conn.ui.sidebar.menu.newSameGroup'),
      icon: <FolderPlus size={12} />,
      onClick: () => s.onEdit(null, { group: c.group })
    },
    {
      label: t('conn.ui.sidebar.menu.moveToGroup'),
      icon: <FolderInput size={12} />,
      disabled: s.allGroupNames.length === 0,
      onClick: () => s.setMovingConn(c)
    },
    {
      label: t('conn.ui.delete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      onClick: () => s.setPendingDelete(c)
    }
  ]
}
