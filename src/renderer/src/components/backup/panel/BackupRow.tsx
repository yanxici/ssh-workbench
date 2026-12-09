import type * as React from 'react'
import { useState } from 'react'
import { Archive, Trash2 } from 'lucide-react'
import type { BackupMeta } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn, formatTime } from '@/lib/utils'
import { ConfirmDialog } from '@/components/ui'
import { useBackupStore } from '@/stores/backupStore'

/** 左侧备份行：点选切换详情，悬停显示删除（还原进行中禁止删除本行） */
export function BackupRow({ backup, selected }: { backup: BackupMeta; selected: boolean }): React.JSX.Element {
  const { t } = useI18n()
  const [confirming, setConfirming] = useState(false)
  const rowRestoring = useBackupStore(
    (s) => s.restoring && s.restoringBackupId === backup.id
  )
  return (
    <div
      className={cn(
        'group mb-0.5 flex cursor-default items-center gap-1.5 rounded-md px-2 py-1.5 transition-colors',
        selected ? 'bg-accent/15' : 'hover:bg-hover/60'
      )}
      onClick={() => void useBackupStore.getState().select(backup.id)}
    >
      <Archive size={12} className={cn('shrink-0', selected ? 'text-accent' : 'text-ink-3')} />
      <div className="min-w-0 flex-1">
        <div className={cn('truncate text-xs', selected ? 'text-ink' : 'text-ink-2')}>
          {backup.name}
        </div>
        <div className="mt-0.5 flex items-center gap-1.5 text-3xs text-ink-3">
          <span className="truncate">{backup.host}</span>
          <span>·</span>
          <span>{formatTime(backup.createdAt)}</span>
          <span>·</span>
          <span className="font-mono">{t('panel.backup.fileCount', { count: backup.fileCount })}</span>
        </div>
      </div>
      <button
        className="btn-icon h-5 w-5 shrink-0 opacity-0 hover:text-danger group-hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-40"
        title={t('panel.backup.deleteTitle')}
        disabled={rowRestoring}
        onClick={(e) => {
          e.stopPropagation()
          if (rowRestoring) return
          setConfirming(true)
        }}
      >
        <Trash2 size={11} />
      </button>

      <ConfirmDialog
        open={confirming}
        title={t('panel.backup.deleteTitle')}
        danger
        confirmText={t('panel.backup.deleteConfirm')}
        message={
          <>
            {t('panel.backup.deletePrefix')}
            <span className="font-medium text-ink">
              {t('panel.backup.deleteQuoted', { name: backup.name })}
            </span>
            {t('panel.backup.deleteSuffix')}
          </>
        }
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false)
          void useBackupStore.getState().remove(backup.id)
        }}
      />
    </div>
  )
}
