import type * as React from 'react'
import { ArrowLeft, ClipboardCopy, FileCode2, FileText, Package } from 'lucide-react'
import type { DiagReport } from '@shared/types'
import { useI18n } from '@/i18n'
import { formatTime } from '@/lib/utils'
import { useDiagStore } from '@/stores/diagStore'
import { ResultCard, SummaryBar } from './ResultCards'

export function ReportDetailView({
  report,
  onBundle
}: {
  report: DiagReport
  onBundle: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const closeReport = useDiagStore((s) => s.closeReport)
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-edge-soft px-3 py-1.5">
        <button className="btn h-7 px-2 text-2xs" onClick={closeReport}>
          <ArrowLeft size={12} />
          {t('panel.diag.backToReports')}
        </button>
        <span className="text-2xs text-ink-3">
          {report.host} · {formatTime(report.startedAt)} ~ {formatTime(report.finishedAt)}
        </span>
        <span className="flex-1" />
        <button
          className="btn h-7 px-2.5 text-2xs"
          onClick={() => void useDiagStore.getState().exportReport(report.id, 'md')}
        >
          <FileText size={12} />
          Markdown
        </button>
        <button
          className="btn h-7 px-2.5 text-2xs"
          onClick={() => void useDiagStore.getState().exportReport(report.id, 'html')}
        >
          <FileCode2 size={12} />
          HTML
        </button>
        <button
          className="btn h-7 px-2.5 text-2xs"
          onClick={() => void useDiagStore.getState().copyMarkdown(report.id)}
        >
          <ClipboardCopy size={12} />
          {t('panel.diag.copy')}
        </button>
        <button
          className="btn h-7 px-2.5 text-2xs"
          title={t('panel.diag.bundleTitle')}
          onClick={() => onBundle(report.id)}
        >
          <Package size={12} />
          {t('panel.diag.bundleBtn')}
        </button>
      </div>

      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3">
        <SummaryBar report={report} />
        <div className="mt-2 space-y-2">
          {report.sections.map((r) => (
            <ResultCard key={r.sectionId} result={r} />
          ))}
        </div>
      </div>
    </div>
  )
}
