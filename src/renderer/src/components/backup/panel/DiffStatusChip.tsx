import type * as React from 'react'
import type { BackupDiffResult } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

/** 文件行右侧的对比状态小标签：读取失败 / 未对比 / 一致 / 有差异 / 远端缺失 */
export function DiffStatusChip({
  entry,
  diff
}: {
  entry?: string
  diff?: BackupDiffResult
}): React.JSX.Element {
  const { t } = useI18n()
  if (entry) {
    return (
      <span
        className="shrink-0 rounded-sm bg-warning/10 px-1 py-px text-3xs text-warning"
        title={entry}
      >
        {t('panel.backup.chipReadFail')}
      </span>
    )
  }
  if (!diff) {
    return (
      <span className="shrink-0 rounded-sm bg-raised px-1 py-px text-3xs text-ink-3">
        {t('panel.backup.chipUntested')}
      </span>
    )
  }
  const map = {
    same: ['bg-success/10 text-success', t('panel.backup.chipSame')],
    changed: [
      'bg-warning/10 text-warning',
      t('panel.backup.chipChanged', { added: diff.added, removed: diff.removed })
    ],
    'remote-missing': ['bg-danger/10 text-danger', t('panel.backup.chipMissing')],
    error: ['bg-danger/10 text-danger', t('panel.backup.chipReadFail')]
  } as const
  const [cls, label] = map[diff.status]
  return <span className={cn('shrink-0 rounded-sm px-1 py-px text-3xs', cls)}>{label}</span>
}
