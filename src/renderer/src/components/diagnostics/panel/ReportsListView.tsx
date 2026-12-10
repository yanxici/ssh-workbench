import type * as React from 'react'
import { useEffect, useState } from 'react'
import { ClipboardCopy, Eye, FileCode2, FileText, Package, RefreshCw, Trash2 } from 'lucide-react'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'
import { cn, formatBytes, formatTime } from '@/lib/utils'
import { ConfirmDialog, EmptyState } from '@/components/ui'
import { useDiagStore } from '@/stores/diagStore'

/* ------------------------------------------------------------------ *
 *  报告库
 * ------------------------------------------------------------------ */

export function ReportsListView({ onBundle }: { onBundle: (id: string) => void }): React.JSX.Element {
  const { t } = useI18n()
  const reports = useDiagStore((s) => s.reports)
  const [keyword, setKeyword] = useState('')
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)

  useEffect(() => {
    void useDiagStore.getState().loadReports()
  }, [])

  const kw = keyword.trim().toLowerCase()
  const filtered = kw
    ? reports.filter(
        (r) => r.title.toLowerCase().includes(kw) || r.host.toLowerCase().includes(kw)
      )
    : reports

  return (
    <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3">
      <div className="mb-2 flex items-center gap-2">
        <input
          className="input max-w-[260px]"
          placeholder={t('panel.diag.searchReports')}
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
        />
        <span className="flex-1" />
        <button
          className="btn h-7 px-2.5 text-xs"
          onClick={() => void useDiagStore.getState().loadReports()}
        >
          <RefreshCw size={12} />
          {t('panel.diag.refresh')}
        </button>
      </div>

      {filtered.length === 0 ? (
        <EmptyState
          icon={<FileText size={28} />}
          title={reports.length === 0 ? t('panel.diag.emptyReports') : t('panel.diag.emptySearchReports')}
          hint={
            reports.length === 0
              ? t('panel.diag.emptyReportsHint')
              : t('panel.diag.emptySearchHint')
          }
        />
      ) : (
        <div className="space-y-1.5">
          {filtered.map((r) => (
            <div
              key={r.id}
              className="group flex items-center gap-2.5 rounded-lg border border-edge-soft bg-panel px-3 py-2 transition-colors hover:bg-hover/40"
            >
              <FileText size={14} className="shrink-0 text-accent/80" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs text-ink">{r.title}</div>
                <div className="mt-0.5 flex items-center gap-2 text-3xs text-ink-3">
                  <span>{formatTime(r.startedAt)}</span>
                  <span className="font-mono">{formatBytes(r.size)}</span>
                  <span
                    className={cn(
                      'rounded-sm px-1 py-px',
                      r.problemCount > 0 ? 'bg-danger/10 text-danger' : 'bg-success/10 text-success'
                    )}
                  >
                    {t('panel.diag.reportCounts', { ok: r.okCount, problem: r.problemCount })}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                <button
                  className="btn-icon h-6 w-6"
                  title={t('panel.diag.view')}
                  onClick={() => void useDiagStore.getState().viewReport(r.id)}
                >
                  <Eye size={12} />
                </button>
                <button
                  className="btn-icon h-6 w-6"
                  title={t('panel.diag.exportMd')}
                  onClick={() => void useDiagStore.getState().exportReport(r.id, 'md')}
                >
                  <FileText size={12} />
                </button>
                <button
                  className="btn-icon h-6 w-6"
                  title={t('panel.diag.exportHtml')}
                  onClick={() => void useDiagStore.getState().exportReport(r.id, 'html')}
                >
                  <FileCode2 size={12} />
                </button>
                <button
                  className="btn-icon h-6 w-6"
                  title={t('panel.diag.copyMd')}
                  onClick={() => void useDiagStore.getState().copyMarkdown(r.id)}
                >
                  <ClipboardCopy size={12} />
                </button>
                <button
                  className="btn-icon h-6 w-6"
                  title={t('panel.diag.bundleTooltip')}
                  onClick={() => onBundle(r.id)}
                >
                  <Package size={12} />
                </button>
                <button
                  className="btn-icon h-6 w-6 hover:text-danger"
                  title={t('panel.diag.delete')}
                  onClick={() => setPendingDelete(r.id)}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('panel.diag.deleteReportTitle')}
        danger
        confirmText={t('panel.diag.deleteReportConfirm')}
        message={t('panel.diag.deleteReportMsg')}
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const id = pendingDelete
          setPendingDelete(null)
          if (!id) return
          void call(window.api.diag.removeReport(id), {
            errorTitle: t('panel.diag.deleteReportError')
          }).then(() => useDiagStore.getState().loadReports())
        }}
      />
    </div>
  )
}
