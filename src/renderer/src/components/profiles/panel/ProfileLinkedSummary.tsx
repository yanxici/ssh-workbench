import type * as React from 'react'
import { ExternalLink, FileText, ListFilter } from 'lucide-react'
import type { DiagReportMeta } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn, formatTime } from '@/lib/utils'

/** 关联信息（只读）：该客户的诊断报告 + 常用命令分组 */
export function ProfileLinkedSummary({
  linkedReports,
  commandGroup,
  groupCommandCount,
  onOpenReport,
  onFilterCommands
}: {
  linkedReports: DiagReportMeta[]
  commandGroup: string
  groupCommandCount: number
  onOpenReport: (id: string) => void
  onFilterCommands: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const group = commandGroup.trim()
  return (
    <div className="rounded-lg border border-edge-soft bg-panel p-3.5">
      <div className="mb-2.5 text-2xs font-semibold tracking-wide text-ink-3">
        {t('panel.profiles.linkedSummary')}
      </div>
      <div className="space-y-2.5">
        <div>
          <div className="mb-1 flex items-center gap-1.5">
            <FileText size={11} className="text-ink-3" />
            <span className="text-2xs text-ink-2">
              {t('panel.profiles.diagReports')}{' '}
              <span className="text-ink-3">
                {t('panel.profiles.diagReportsCount', { count: linkedReports.length })}
              </span>
            </span>
            {linkedReports.length === 0 && (
              <span className="text-2xs text-ink-3/70">
                {t('panel.profiles.noDiagReports')}
              </span>
            )}
          </div>
          {linkedReports.length > 0 && (
            <div className="scroll-thin max-h-[132px] space-y-1 overflow-y-auto pr-1">
              {linkedReports.slice(0, 12).map((r) => (
                <button
                  key={r.id}
                  className="flex w-full items-center gap-2 rounded-md border border-edge-soft px-2 py-1 text-left transition-colors hover:bg-hover/50"
                  onClick={() => onOpenReport(r.id)}
                >
                  <span className="min-w-0 flex-1 truncate text-2xs text-ink-2">
                    {r.title}
                  </span>
                  <span
                    className={cn(
                      'shrink-0 rounded-sm px-1 py-px text-3xs',
                      r.problemCount > 0
                        ? 'bg-danger/10 text-danger'
                        : 'bg-success/10 text-success'
                    )}
                  >
                    {r.okCount}/{r.sectionCount}
                  </span>
                  <span className="shrink-0 text-3xs text-ink-3">
                    {formatTime(r.startedAt)}
                  </span>
                  <ExternalLink size={10} className="shrink-0 text-ink-3" />
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          <ListFilter size={11} className="text-ink-3" />
          <span className="text-2xs text-ink-2">
            {t('panel.profiles.cmdGroupLabel')}{' '}
            <span className="text-ink-3">
              {group
                ? t('panel.profiles.cmdGroupQuoted', { group })
                : t('panel.profiles.cmdGroupUnset')}
            </span>
            {group && (
              <span className="text-ink-3">
                {t('panel.profiles.cmdGroupCount', { count: groupCommandCount })}
              </span>
            )}
          </span>
          <span className="flex-1" />
          {group && groupCommandCount > 0 && (
            <button className="btn h-6 px-2 text-2xs" onClick={onFilterCommands}>
              {t('panel.profiles.filterInCmdPanel')}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
