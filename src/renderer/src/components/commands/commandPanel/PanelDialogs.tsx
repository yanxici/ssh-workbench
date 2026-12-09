import type * as React from 'react'
import type { Command } from '@shared/types'
import { DEFAULT_COMMAND_GROUP } from '@shared/defaultGroups'
import { useCommandStore } from '@/stores/commandStore'
import { useToastStore } from '@/stores/toastStore'
import { ConfirmDialog, PromptDialog } from '@/components/ui'
import { useI18n } from '@/i18n'
import { CommandImportDialog } from '../CommandImportDialog'

/** 面板挂载的全部弹窗：新建分组 / 导入 / 重命名分组 / 删除分组 / 删除命令 */
export function PanelDialogs({
  newGroupOpen,
  onCloseNewGroup,
  importOpen,
  onCloseImport,
  renamingGroup,
  onCloseRename,
  pendingDeleteGroup,
  onCloseDeleteGroup,
  pendingDelete,
  onCloseDelete
}: {
  newGroupOpen: boolean
  onCloseNewGroup: () => void
  importOpen: boolean
  onCloseImport: () => void
  renamingGroup: string | null
  onCloseRename: () => void
  pendingDeleteGroup: string | null
  onCloseDeleteGroup: () => void
  pendingDelete: Command | null
  onCloseDelete: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const commands = useCommandStore((s) => s.commands)
  const remove = useCommandStore((s) => s.remove)
  const renameGroup = useCommandStore((s) => s.renameGroup)
  const deleteGroup = useCommandStore((s) => s.deleteGroup)
  const createGroup = useCommandStore((s) => s.createGroup)

  const handleNewGroup = (name: string): void => {
    void createGroup(name).then((ok) => {
      if (ok) useToastStore.getState().push({ kind: 'success', title: t('cmd.panel.groupCreated', { name: name.trim() }) })
    })
  }

  return (
    <>
      <PromptDialog
        open={newGroupOpen}
        title={t('cmd.panel.newGroup')}
        label={t('cmd.panel.groupNameLabel')}
        defaultValue=""
        onCancel={onCloseNewGroup}
        onConfirm={(name) => {
          onCloseNewGroup()
          handleNewGroup(name)
        }}
      />

      {importOpen && <CommandImportDialog onClose={onCloseImport} />}

      <PromptDialog
        open={renamingGroup !== null}
        title={t('cmd.panel.groupRename')}
        label={t('cmd.panel.newNameLabel')}
        defaultValue={renamingGroup ?? ''}
        onCancel={onCloseRename}
        onConfirm={(name) => {
          const old = renamingGroup
          onCloseRename()
          if (old) void renameGroup(old, name)
        }}
      />

      <ConfirmDialog
        open={pendingDeleteGroup !== null}
        title={t('cmd.panel.groupDelete')}
        danger
        confirmText={t('cmd.action.delete')}
        message={
          <>
            {t('cmd.panel.deleteGroupPrefix')}
            <span className="font-medium text-ink">「{pendingDeleteGroup}」</span>
            {(() => {
              /* 与数据键比对，不能用译文 —— 英文界面下会数出 0 条，误报「分组为空」 */
              const n = commands.filter((c) => (c.group || DEFAULT_COMMAND_GROUP) === pendingDeleteGroup).length
              return n > 0
                ? t('cmd.panel.deleteGroupWithCount', { count: n })
                : t('cmd.panel.deleteGroupEmpty')
            })()}
          </>
        }
        onCancel={onCloseDeleteGroup}
        onConfirm={() => {
          const g = pendingDeleteGroup
          onCloseDeleteGroup()
          if (g)
            void deleteGroup(g).then((n) => {
              if (n !== null)
                useToastStore.getState().push({ kind: 'success', title: t('cmd.panel.groupDeleted', { group: g }) })
            })
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('cmd.panel.deleteCmdTitle')}
        danger
        confirmText={t('cmd.action.delete')}
        message={
          <>
            {t('cmd.panel.deleteCmdPrefix')}
            <span className="font-medium text-ink">「{pendingDelete?.name}」</span>
            {t('cmd.panel.deleteCmdSuffix')}
            <div className="mt-2 selectable font-mono text-2xs text-ink-3">
              {pendingDelete?.command}
            </div>
          </>
        }
        onCancel={onCloseDelete}
        onConfirm={() => {
          const target = pendingDelete
          onCloseDelete()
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
    </>
  )
}
