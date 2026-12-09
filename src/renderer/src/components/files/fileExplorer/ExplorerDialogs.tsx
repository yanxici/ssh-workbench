import type * as React from 'react'
import type { RemoteFile } from '@shared/types'
import { useI18n } from '@/i18n'
import { ConfirmDialog, PromptDialog } from '@/components/ui'

/** 新建 / 重命名输入框 + 远端删除确认框 */
export function ExplorerDialogs({
  dialog,
  menuTarget,
  pendingDelete,
  onCancelPrompt,
  onConfirmPrompt,
  onCancelDelete,
  onConfirmDelete
}: {
  dialog: null | 'mkdir' | 'rename'
  menuTarget: RemoteFile | null
  pendingDelete: RemoteFile | null
  onCancelPrompt: () => void
  onConfirmPrompt: (value: string) => void
  onCancelDelete: () => void
  onConfirmDelete: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      <PromptDialog
        open={dialog !== null}
        title={dialog === 'rename' ? t('files.ui.rename') : t('files.ui.newFolder')}
        label={dialog === 'rename' ? t('files.ui.newName') : t('files.ui.folderName')}
        defaultValue={dialog === 'rename' ? (menuTarget?.name ?? '') : ''}
        onCancel={onCancelPrompt}
        onConfirm={onConfirmPrompt}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('files.ui.deleteRemote.title')}
        danger
        confirmText={t('files.ui.delete')}
        message={
          pendingDelete ? (
            <>
              {t('files.ui.deleteRemote.prefix')}
              {pendingDelete.type === 'directory'
                ? t('files.ui.deleteRemote.kindDir')
                : t('files.ui.deleteRemote.kindFile')}
              <span className="font-medium text-ink">「{pendingDelete.name}」</span>
              {t('files.ui.deleteRemote.suffix')}
              <div className="mt-2 selectable break-all font-mono text-2xs text-ink-3">
                {pendingDelete.path}
              </div>
              {pendingDelete.type === 'directory' && (
                <div className="mt-1 text-2xs text-danger">{t('files.ui.deleteRemote.dirWarn')}</div>
              )}
            </>
          ) : (
            ''
          )
        }
        onCancel={onCancelDelete}
        onConfirm={onConfirmDelete}
      />
    </>
  )
}
