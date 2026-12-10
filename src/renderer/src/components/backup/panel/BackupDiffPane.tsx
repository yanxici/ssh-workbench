import type * as React from 'react'
import { RefreshCw, X } from 'lucide-react'
import type { BackupDiffResult } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { useBackupStore } from '@/stores/backupStore'

/** 详情底部的行级 diff 窗格：标题栏统计 + 逐行增删着色 */
export function BackupDiffPane({
  diffPath,
  diff,
  diffing,
  compareSessionId
}: {
  diffPath: string
  diff: BackupDiffResult | null
  diffing: boolean
  compareSessionId: string | null
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex h-[42%] min-h-[200px] shrink-0 flex-col border-t border-edge">
      <div className="flex shrink-0 items-center gap-2 border-b border-edge-soft bg-panel px-3 py-1">
        <span className="font-mono text-2xs text-ink-2">{diffPath}</span>
        {diff && (
          <span className="text-3xs text-ink-3">
            {diff.status === 'same' && t('panel.backup.diffSame')}
            {diff.status === 'changed' && (
              <>
                <span className="text-success">+{diff.added}</span> /{' '}
                <span className="text-danger">-{diff.removed}</span>
              </>
            )}
            {diff.status === 'remote-missing' && t('panel.backup.diffMissing')}
            {diff.status === 'error' && t('panel.backup.diffError')}
          </span>
        )}
        {diffing && <RefreshCw size={11} className="animate-spin text-accent" />}
        <span className="flex-1" />
        <span className="text-3xs text-ink-3">{t('panel.backup.diffLegend')}</span>
        <button
          className="btn h-6 px-2 text-2xs"
          disabled={!compareSessionId}
          onClick={() => void useBackupStore.getState().runDiff(diffPath)}
        >
          <RefreshCw size={11} />
          {t('panel.backup.reDiff')}
        </button>
        <button className="btn-icon h-6 w-6" onClick={() => useBackupStore.setState({ diffPath: null })}>
          <X size={11} />
        </button>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-auto bg-app px-2 py-1.5 font-mono text-2xs leading-normal">
        {!diff && <div className="text-ink-3">{t('panel.backup.diffing')}</div>}
        {diff?.status === 'same' && (
          <div className="py-3 text-center text-ink-3">{t('panel.backup.diffMatchFull')}</div>
        )}
        {diff?.error && <div className="py-2 text-danger">{diff.error}</div>}
        {diff?.lines.map((line, i) => (
          <div
            key={i}
            className={cn(
              'whitespace-pre-wrap wrap-break-word px-1',
              line.type === 'add' && 'bg-success/10 text-success',
              line.type === 'del' && 'bg-danger/10 text-danger',
              line.type === 'same' && 'text-ink-3'
            )}
          >
            {line.type === 'add' ? '+ ' : line.type === 'del' ? '- ' : '  '}
            {line.text}
          </div>
        ))}
      </div>
    </div>
  )
}
