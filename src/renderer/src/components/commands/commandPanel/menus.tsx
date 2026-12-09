import {
  ArrowDown,
  ArrowDownToLine,
  ArrowUp,
  ArrowUpToLine,
  Copy,
  Download,
  FolderPlus,
  Pencil,
  Pin,
  Play,
  Plus,
  Search,
  Trash2,
  Upload
} from 'lucide-react'
import type { Command } from '@shared/types'
import type { MenuEntry } from '@/components/ui'
import type { useI18n } from '@/i18n'

type Tr = ReturnType<typeof useI18n>['t']

/** 分组标题右键菜单：换序 / 只看本组 / 组内新建 / 重命名 / 删除 */
export function buildGroupMenuItems(
  group: string,
  ctx: {
    t: Tr
    allGroupNames: string[]
    moveGroupTo: (group: string, to: number) => void
    onFilterOnly: (group: string) => void
    onNewInGroup: (group: string) => void
    onRename: (group: string) => void
    onDelete: (group: string) => void
  }
): MenuEntry[] {
  const { t, allGroupNames, moveGroupTo } = ctx
  const idx = allGroupNames.indexOf(group)
  const last = allGroupNames.length - 1
  return [
    {
      label: t('cmd.panel.groupMoveTop'),
      icon: <ArrowUpToLine size={12} />,
      disabled: idx <= 0,
      onClick: () => moveGroupTo(group, 0)
    },
    {
      label: t('cmd.panel.groupMoveUp'),
      icon: <ArrowUp size={12} />,
      disabled: idx <= 0,
      onClick: () => moveGroupTo(group, idx - 1)
    },
    {
      label: t('cmd.panel.groupMoveDown'),
      icon: <ArrowDown size={12} />,
      disabled: idx < 0 || idx >= last,
      onClick: () => moveGroupTo(group, idx + 1)
    },
    {
      label: t('cmd.panel.groupMoveBottom'),
      icon: <ArrowDownToLine size={12} />,
      disabled: idx < 0 || idx >= last,
      onClick: () => moveGroupTo(group, last)
    },
    {
      label: t('cmd.panel.groupFilterOnly'),
      icon: <Search size={12} />,
      separatorBefore: true,
      onClick: () => ctx.onFilterOnly(group)
    },
    {
      label: t('cmd.panel.groupNewCmd'),
      icon: <Plus size={12} />,
      onClick: () => ctx.onNewInGroup(group)
    },
    { label: t('cmd.panel.groupRename'), icon: <Pencil size={12} />, onClick: () => ctx.onRename(group) },
    {
      label: t('cmd.panel.groupDelete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      onClick: () => ctx.onDelete(group)
    }
  ]
}

/** 命令卡片右键菜单：执行 / 编辑 / 收藏 / 复制一份 / 在命令中心查找 / 删除 */
export function buildCommandMenuItems(
  c: Command,
  ctx: {
    t: Tr
    pinned: boolean
    onRun: (c: Command) => void
    onEdit: (c: Command) => void
    onTogglePin: (id: string) => void
    onDuplicate: (c: Command) => void
    onFindInCenter: (name: string) => void
    onDelete: (c: Command) => void
  }
): MenuEntry[] {
  const { t } = ctx
  return [
    { label: t('cmd.action.run'), icon: <Play size={12} />, onClick: () => ctx.onRun(c) },
    { label: t('cmd.action.edit'), icon: <Pencil size={12} />, onClick: () => ctx.onEdit(c) },
    {
      label: ctx.pinned ? t('cmd.card.unpin') : t('cmd.card.pin'),
      icon: <Pin size={12} />,
      onClick: () => ctx.onTogglePin(c.id)
    },
    { label: t('cmd.panel.duplicate'), icon: <Copy size={12} />, onClick: () => ctx.onDuplicate(c) },
    {
      label: t('cmd.panel.findInCenter'),
      icon: <Search size={12} />,
      onClick: () => ctx.onFindInCenter(c.name)
    },
    {
      label: t('cmd.action.delete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      onClick: () => ctx.onDelete(c)
    }
  ]
}

/** 头部「更多」：导入/导出/新建分组这些低频动作收在这里 */
export function buildMoreMenuItems(ctx: {
  t: Tr
  onNewGroup: () => void
  onImport: () => void
  onExport: () => void
  onOpenCenter: () => void
}): MenuEntry[] {
  const { t } = ctx
  return [
    {
      label: t('cmd.panel.newGroup'),
      icon: <FolderPlus size={12} />,
      onClick: ctx.onNewGroup
    },
    { label: t('cmd.panel.importJson'), icon: <Upload size={12} />, onClick: ctx.onImport },
    { label: t('cmd.panel.exportJson'), icon: <Download size={12} />, onClick: ctx.onExport },
    {
      label: t('cmd.panel.openCenter'),
      icon: <Search size={12} />,
      separatorBefore: true,
      onClick: ctx.onOpenCenter
    }
  ]
}
