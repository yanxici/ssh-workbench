import type * as React from 'react'
import { useState } from 'react'
import { ArchiveRestore, FileText, GitCompare, Loader2, RefreshCw } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn, formatBytes, formatTime } from '@/lib/utils'
import { useBackupStore } from '@/stores/backupStore'
import { useSshSessions } from '@/stores/sessionStore'
import { DiffStatusChip } from './DiffStatusChip'
import { BackupDiffPane } from './BackupDiffPane'
import { BackupRestoreDialogs } from './BackupRestoreDialogs'

/** 右侧详情：对比会话选择 + 文件列表 + diff 窗格 + 还原确认 */
export function BackupDetailView(): React.JSX.Element {
  const { t } = useI18n()
  const detail = useBackupStore((s) => s.detail)
  const diffs = useBackupStore((s) => s.diffs)
  const diffPath = useBackupStore((s) => s.diffPath)
  const diff = useBackupStore((s) => s.diff)
  const diffing = useBackupStore((s) => s.diffing)
  const diffAllRunning = useBackupStore((s) => s.diffAllRunning)
  const restoring = useBackupStore((s) => s.restoring)
  const restoringPaths = useBackupStore((s) => s.restoringPaths)
  const restoringBackupId = useBackupStore((s) => s.restoringBackupId)

  const sessions = useSshSessions()
  const connected = sessions.filter((s) => s.status === 'connected')
  const compareSessionId = useBackupStore((s) => s.compareSessionId)
  // 还原真正写的是「对比会话」，不是备份来源；确认框必须点名真实的写入目标
  const restoreTarget = connected.find((s) => s.id === compareSessionId) ?? null

  const [confirmRestoreAll, setConfirmRestoreAll] = useState(false)
  const [pendingRestore, setPendingRestore] = useState<string | null>(null)

  if (!detail) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-2xs text-ink-3">
        <RefreshCw size={12} className="animate-spin" />
        {t('panel.backup.loadingDetail')}
      </div>
    )
  }

  const restorable = detail.files.filter((f) => f.content !== undefined)

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 border-b border-edge-soft px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="text-xs font-semibold text-ink">{detail.name}</span>
          <span className="font-mono text-2xs text-ink-3">
            {t('panel.backup.detailMeta', { name: detail.connectionName, host: detail.host })} ·{' '}
            {formatTime(detail.createdAt)} · {formatBytes(detail.totalSize)}
          </span>
          <span className="flex-1" />
        </div>

        <div className="mt-1.5 flex flex-wrap items-center gap-2">
          <span className="text-2xs text-ink-3">{t('panel.backup.compareSession')}</span>
          <select
            className="input h-7 w-[240px]"
            value={compareSessionId ?? ''}
            onChange={(e) => useBackupStore.getState().setCompareSessionId(e.target.value)}
          >
            <option value="">{t('panel.backup.selectDevice')}</option>
            {connected.map((s) => (
              <option key={s.id} value={s.id}>
                {t('panel.backup.detailMeta', { name: s.title, host: s.target })}
              </option>
            ))}
          </select>
          <button
            className="btn h-7 px-3 text-xs"
            disabled={!compareSessionId || diffAllRunning}
            onClick={() => void useBackupStore.getState().diffAll()}
          >
            <GitCompare size={12} />
            {diffAllRunning ? t('panel.backup.diffing') : t('panel.backup.diffAll')}
          </button>
          <span className="flex-1" />
          <button
            className="btn h-7 px-3 text-xs"
            disabled={!compareSessionId || restorable.length === 0 || restoring}
            onClick={() => setConfirmRestoreAll(true)}
          >
            {restoring ? (
              <Loader2 size={12} className="animate-spin" />
            ) : (
              <ArchiveRestore size={12} />
            )}
            {restoring
              ? t('panel.backup.restoring')
              : t('panel.backup.restoreAll', { count: restorable.length })}
          </button>
        </div>

        <div className="mt-1.5 flex flex-wrap gap-1">
          {detail.paths.map((p) => (
            <span key={p} className="rounded-sm bg-raised px-1.5 py-px font-mono text-3xs text-ink-3">
              {p}
            </span>
          ))}
        </div>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto">
        {detail.files.length === 0 && (
          <div className="px-3 py-4 text-2xs text-ink-3">{t('panel.backup.noFiles')}</div>
        )}
        {detail.files.map((f) => {
          const d = diffs[f.path]
          // 切到另一份备份时，即使路径同名也不该显示「还原中…」
          const rowRestoring =
            restoring && restoringBackupId === detail.id && restoringPaths.includes(f.path)
          return (
            <div
              key={f.path}
              className={cn(
                'flex cursor-default items-center gap-2 border-b border-edge-soft/60 px-3 py-1.5 hover:bg-hover/40',
                diffPath === f.path && 'bg-accent/10'
              )}
              onClick={() => {
                if (!d && !f.error && compareSessionId) void useBackupStore.getState().runDiff(f.path)
                else if (d) useBackupStore.setState({ diffPath: f.path, diff: d })
              }}
            >
              <FileText size={12} className="shrink-0 text-ink-3" />
              <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-2">
                {f.path}
              </span>
              <span className="shrink-0 font-mono text-3xs text-ink-3">
                {f.size > 0 ? formatBytes(f.size) : ''}
              </span>
              <DiffStatusChip entry={f.error} diff={d} />
              <button
                className="btn h-6 shrink-0 px-2 text-2xs"
                disabled={f.content === undefined || !compareSessionId || restoring}
                title={t('panel.backup.restoreTooltip')}
                onClick={(e) => {
                  e.stopPropagation()
                  setPendingRestore(f.path)
                }}
              >
                {rowRestoring && <Loader2 size={11} className="animate-spin" />}
                {rowRestoring ? t('panel.backup.restoring') : t('panel.backup.restoreBtn')}
              </button>
            </div>
          )
        })}
      </div>

      {diffPath && (
        <BackupDiffPane
          diffPath={diffPath}
          diff={diff}
          diffing={diffing}
          compareSessionId={compareSessionId}
        />
      )}

      <BackupRestoreDialogs
        backupHost={detail.host}
        restoreTarget={restoreTarget}
        pendingRestore={pendingRestore}
        restorableCount={restorable.length}
        confirmRestoreAll={confirmRestoreAll}
        onCancelOne={() => setPendingRestore(null)}
        onConfirmOne={() => {
          const path = pendingRestore
          setPendingRestore(null)
          if (path) void useBackupStore.getState().restore([path])
        }}
        onCancelAll={() => setConfirmRestoreAll(false)}
        onConfirmAll={() => {
          setConfirmRestoreAll(false)
          void useBackupStore.getState().restore(restorable.map((f) => f.path))
        }}
      />
    </div>
  )
}
