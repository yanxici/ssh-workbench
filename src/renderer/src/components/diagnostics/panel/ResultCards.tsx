import type * as React from 'react'
import { useState } from 'react'
import { CheckCircle2, Copy, Loader2, MinusCircle, Square, TimerOff, XCircle } from 'lucide-react'
import type { DiagReport, DiagSectionResult, DiagSectionStatus } from '@shared/types'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'
import { cn } from '@/lib/utils'
import { useDiagStore } from '@/stores/diagStore'
import { useToastStore } from '@/stores/toastStore'

export function SummaryBar({ report }: { report: DiagReport }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex items-center gap-2 rounded-lg border border-edge bg-panel px-3 py-2">
      <CheckCircle2 size={14} className="text-success" />
      <span className="text-xs text-ink">
        {t('panel.diag.summary', {
          total: report.sectionCount,
          ok: report.okCount,
          problem: report.problemCount
        })}
      </span>
      <span className="flex-1" />
      <button
        className="text-2xs text-accent transition-colors hover:text-ink"
        onClick={() => void useDiagStore.getState().viewReport(report.id)}
      >
        {t('panel.diag.viewFullReport')}
      </button>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  逐节结果卡片
 * ------------------------------------------------------------------ */

export function LiveResultCard({ sectionId }: { sectionId: string }): React.JSX.Element | null {
  const section = useDiagStore((s) => s.sections.find((x) => x.id === sectionId))
  const status = useDiagStore((s) => s.statuses[sectionId])
  const result = useDiagStore((s) => s.results[sectionId])

  if (result) return <ResultCard result={result} />
  if (!section) return null
  return <PlaceholderCard name={section.name} group={section.group} status={status ?? 'pending'} />
}

function PlaceholderCard({
  name,
  group,
  status
}: {
  name: string
  group: string
  status: DiagSectionStatus
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex items-center gap-2 rounded-lg border border-edge-soft bg-panel/60 px-3 py-2">
      <StatusIcon status={status} />
      <span className="text-xs text-ink-2">{name}</span>
      <span className="rounded-sm bg-raised px-1 py-px text-3xs text-ink-3">{group}</span>
      <span className="flex-1" />
      <span className="text-2xs text-ink-3">
        {status === 'running' ? t('panel.diag.running') : t('panel.diag.pending')}
      </span>
    </div>
  )
}

function StatusIcon({ status }: { status: DiagSectionStatus }): React.JSX.Element {
  switch (status) {
    case 'running':
      return <Loader2 size={13} className="shrink-0 animate-spin text-accent" />
    case 'done':
      return <CheckCircle2 size={13} className="shrink-0 text-success" />
    case 'error':
      return <XCircle size={13} className="shrink-0 text-danger" />
    case 'timeout':
      return <TimerOff size={13} className="shrink-0 text-warning" />
    case 'skipped':
      return <MinusCircle size={13} className="shrink-0 text-ink-3" />
    default:
      return <Square size={12} className="shrink-0 text-ink-3/60" />
  }
}

export function ResultCard({ result, defaultOpen = false }: { result: DiagSectionResult; defaultOpen?: boolean }): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(defaultOpen || result.status === 'error' || result.status === 'timeout')

  const copyOutput = (): void => {
    void call(window.api.clip.write(result.output || result.error || ''), { silent: true }).then((ok) => {
      if (ok !== null) {
        useToastStore.getState().push({
          kind: 'success',
          title: t('panel.diag.copiedSection', { name: result.name })
        })
      }
    })
  }

  return (
    <div
      className={cn(
        'overflow-hidden rounded-lg border bg-panel',
        result.status === 'done' ? 'border-edge-soft' : 'border-danger/40'
      )}
    >
      <div
        className="flex cursor-default items-center gap-2 px-3 py-2 transition-colors hover:bg-hover/40"
        onClick={() => setOpen((v) => !v)}
      >
        <StatusIcon status={result.status} />
        <span className="text-xs font-medium text-ink">{result.name}</span>
        <span className="rounded-sm bg-raised px-1 py-px text-3xs text-ink-3">{result.group}</span>
        <span className="flex-1" />
        <span className="font-mono text-3xs text-ink-3">
          {result.durationMs}ms · exit {result.exitCode ?? '-'}
        </span>
        <button
          className="btn-icon h-5 w-5"
          title={t('panel.diag.copySection')}
          onClick={(e) => {
            e.stopPropagation()
            copyOutput()
          }}
        >
          <Copy size={11} />
        </button>
      </div>

      {open && (
        <div className="border-t border-edge-soft">
          <div className="border-b border-edge-soft bg-app px-3 py-1.5 font-mono text-3xs leading-relaxed text-accent/90">
            $ {result.command}
          </div>
          <pre className="scroll-thin max-h-[380px] overflow-auto whitespace-pre-wrap wrap-break-word px-3 py-2 font-mono text-2xs leading-relaxed text-ink-2">
            {result.output.trim() === '' ? t('panel.diag.noOutput') : result.output}
          </pre>
          {result.error && result.error.trim() !== '' && (
            <pre className="scroll-thin max-h-[160px] overflow-auto whitespace-pre-wrap wrap-break-word border-t border-danger/20 bg-danger/5 px-3 py-1.5 font-mono text-3xs leading-relaxed text-danger/90">
              {result.error}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}
