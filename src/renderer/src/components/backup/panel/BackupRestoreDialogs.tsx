import type * as React from 'react'
import { useI18n } from '@/i18n'
import { ConfirmDialog } from '@/components/ui'
import type { SessionUi } from '@/stores/sessionStore'

/**
 * 单文件还原与全部还原的两个确认框。
 * 还原真正写的是「对比会话」，不是备份来源，所以两个框都点名 restoreTarget。
 */
export function BackupRestoreDialogs({
  backupHost,
  restoreTarget,
  pendingRestore,
  restorableCount,
  confirmRestoreAll,
  onCancelOne,
  onConfirmOne,
  onCancelAll,
  onConfirmAll
}: {
  backupHost: string
  restoreTarget: SessionUi | null
  pendingRestore: string | null
  restorableCount: number
  confirmRestoreAll: boolean
  onCancelOne: () => void
  onConfirmOne: () => void
  onCancelAll: () => void
  onConfirmAll: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <>
      <ConfirmDialog
        open={pendingRestore !== null}
        title={t('panel.backup.restoreOneTitle')}
        danger
        confirmText={t('panel.backup.restoreOneConfirm')}
        message={
          <>
            {t('panel.backup.restoreOnePrefix')}
            <span className="font-medium text-ink">
              {restoreTarget?.target ?? t('panel.backup.unselected')}
            </span>
            {/*
             * Single-file restore warns about cross-host too: writing the same path
             * on the wrong machine is a real config-loss scenario.
             */}
            {restoreTarget && restoreTarget.host !== backupHost ? (
              <span className="text-danger">
                {t('panel.backup.crossHostWarn', { host: backupHost })}
              </span>
            ) : null}
            {t('panel.backup.colon')}
            <div className="mt-1 selectable break-all font-mono text-2xs text-ink-3">{pendingRestore}</div>
            <div className="mt-2 text-2xs text-ink-3">
              {t('panel.backup.bakHintBefore')}
              <span className="font-mono">.bak</span>
              {t('panel.backup.bakHintAfter')}
            </div>
          </>
        }
        onCancel={onCancelOne}
        onConfirm={onConfirmOne}
      />

      <ConfirmDialog
        open={confirmRestoreAll}
        title={t('panel.backup.restoreAllTitle')}
        danger
        confirmText={t('panel.backup.restoreAllConfirm', { count: restorableCount })}
        message={
          <>
            {t('panel.backup.restoreAllPrefix', { count: restorableCount })}
            <span className="font-medium text-ink">
              {restoreTarget?.target ?? t('panel.backup.unselected')}
            </span>
            {/*
             * Compare host, not target: target is user@host and never equals the
             * bare host stored in the backup, so every same-host restore would
             * raise a false cross-host alarm.
             */}
            {restoreTarget && restoreTarget.host !== backupHost
              ? t('panel.backup.crossHostWarn', { host: backupHost })
              : ''}
            {t('panel.backup.period')}
            <div className="mt-2 text-2xs text-danger">
              {t('panel.backup.restoreAllWarn')}
            </div>
          </>
        }
        onCancel={onCancelAll}
        onConfirm={onConfirmAll}
      />
    </>
  )
}
