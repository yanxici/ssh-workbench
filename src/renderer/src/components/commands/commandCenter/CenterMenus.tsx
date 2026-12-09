import type * as React from 'react'
import { Pencil, Pin, Play, Plus, Trash2 } from 'lucide-react'
import type { Command } from '@shared/types'
import { ConfirmDialog, type MenuEntry } from '@/components/ui'
import { useCommandStore } from '@/stores/commandStore'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'

type Tr = ReturnType<typeof useI18n>['t']

/** 结果项右键菜单：执行 / 编辑 / 收藏 / 同组新建 / 删除 */
export function buildCenterMenuItems(
  c: Command,
  ctx: {
    t: Tr
    pinned: boolean
    onRun: (c: Command) => void
    onEdit: (initial: Command | null, presetGroup?: string) => void
    onTogglePin: (id: string) => void
    onDelete: (c: Command) => void
  }
): MenuEntry[] {
  const { t } = ctx
  return [
    {
      label: t('cmd.action.run'),
      icon: <Play size={12} />,
      onClick: () => ctx.onRun(c)
    },
    { label: t('cmd.action.edit'), icon: <Pencil size={12} />, onClick: () => ctx.onEdit(c) },
    {
      label: ctx.pinned ? t('cmd.card.unpin') : t('cmd.card.pin'),
      icon: <Pin size={12} />,
      onClick: () => ctx.onTogglePin(c.id)
    },
    { label: t('cmd.action.newSameGroup'), icon: <Plus size={12} />, onClick: () => ctx.onEdit(null, c.group) },
    {
      label: t('cmd.action.delete'),
      icon: <Trash2 size={12} />,
      danger: true,
      separatorBefore: true,
      onClick: () => ctx.onDelete(c)
    }
  ]
}

/** 删除确认：成功后弹 toast */
export function DeleteCommandDialog({
  target: confirmDelete,
  onClose
}: {
  target: Command | null
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const remove = useCommandStore((s) => s.remove)
  return (
    <ConfirmDialog
      open={!!confirmDelete}
      title={t('cmd.deleteDialog.title')}
      danger
      confirmText={t('cmd.action.delete')}
      message={
        <>
          {t('cmd.deleteDialog.message', { name: confirmDelete?.name ?? '' })}
        </>
      }
      onCancel={onClose}
      onConfirm={() => {
        const target = confirmDelete
        onClose()
        if (!target) return
        void remove(target.id).then((ok) => {
          if (ok) {
            useToastStore.getState().push({
              kind: 'success',
              title: t('cmd.toast.deleted', { name: target.name })
            })
          }
        })
      }}
    />
  )
}
