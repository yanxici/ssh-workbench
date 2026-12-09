import type * as React from 'react'
import { Activity, ClipboardCopy, FileCode2, FileText, X } from 'lucide-react'
import type { DiagSection } from '@shared/types'
import { useI18n } from '@/i18n'
import { EmptyState } from '@/components/ui'
import { useDiagStore } from '@/stores/diagStore'
import { useSessionStore, useSshSessions } from '@/stores/sessionStore'
import { SectionList } from './SectionList'
import { LiveResultCard, SummaryBar } from './ResultCards'

/* ------------------------------------------------------------------ *
 *  运行诊断视图
 * ------------------------------------------------------------------ */

export function RunView({ onEditSection }: { onEditSection: (s: DiagSection | null) => void }): React.JSX.Element {
  const { t } = useI18n()
  const selected = useDiagStore((s) => s.selected)
  const running = useDiagStore((s) => s.running)
  const progress = useDiagStore((s) => s.progress)
  const runOrder = useDiagStore((s) => s.runOrder)
  const lastReport = useDiagStore((s) => s.lastReport)

  const sessions = useSshSessions()
  const activeId = useSessionStore((s) => s.activeId)
  const targetSession =
    sessions.find((s) => s.id === activeId && s.status === 'connected') ??
    sessions.find((s) => s.status === 'connected')

  return (
    <div className="flex min-h-0 flex-1">
      {/*
       * 左：诊断项清单
       */}
      <SectionList onEditSection={onEditSection} />

      {/*
       * 右：执行与结果
       */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex shrink-0 items-center gap-2 border-b border-edge-soft px-3 py-1.5">
          <span className="text-2xs text-ink-3">
            {t('panel.diag.targetSession')}
            {targetSession ? (
              <span className="text-ink-2">
                {t('panel.diag.targetValue', {
                  title: targetSession.title,
                  target: targetSession.target
                })}
              </span>
            ) : (
              <span className="text-warning">{t('panel.diag.noSshSession')}</span>
            )}
          </span>
          <span className="flex-1" />
          {running && progress && (
            <span className="font-mono text-2xs text-accent">
              {progress.index}/{progress.total}
            </span>
          )}
          {running ? (
            <button
              className="btn h-7 px-3 text-xs"
              onClick={() => void useDiagStore.getState().cancel()}
            >
              <X size={12} />
              {t('panel.diag.cancel')}
            </button>
          ) : (
            <button
              className="btn btn-primary h-7 px-3.5 text-xs"
              disabled={!targetSession || selected.length === 0}
              onClick={() => void useDiagStore.getState().start()}
            >
              <Activity size={12} />
              {t('panel.diag.start')}
            </button>
          )}
          {lastReport && !running && (
            <>
              <span className="mx-0.5 h-4 w-px bg-edge-soft" />
              <button
                className="btn h-7 px-2.5 text-xs"
                title={t('panel.diag.exportMdHint')}
                onClick={() => void useDiagStore.getState().exportReport(lastReport.id, 'md')}
              >
                <FileText size={12} />
                Markdown
              </button>
              <button
                className="btn h-7 px-2.5 text-xs"
                title={t('panel.diag.exportHtmlHint')}
                onClick={() => void useDiagStore.getState().exportReport(lastReport.id, 'html')}
              >
                <FileCode2 size={12} />
                HTML
              </button>
              <button
                className="btn h-7 px-2.5 text-xs"
                title={t('panel.diag.copyMdHint')}
                onClick={() => void useDiagStore.getState().copyMarkdown(lastReport.id)}
              >
                <ClipboardCopy size={12} />
                {t('panel.diag.copy')}
              </button>
            </>
          )}
        </div>

        {running && progress && (
          <div className="h-0.5 shrink-0 bg-raised">
            <div
              className="h-full bg-accent transition-[width] duration-150"
              style={{ width: `${(progress.index / Math.max(progress.total, 1)) * 100}%` }}
            />
          </div>
        )}

        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto p-3">
          {runOrder.length === 0 ? (
            <EmptyState
              icon={<Activity size={30} />}
              title={t('panel.diag.readyTitle')}
              hint={
                targetSession
                  ? t('panel.diag.readyHintOnline')
                  : t('panel.diag.readyHintOffline')
              }
            />
          ) : (
            <div className="space-y-2">
              {lastReport && !running && (
                <SummaryBar report={lastReport} />
              )}
              {runOrder.map((id) => (
                <LiveResultCard key={id} sectionId={id} />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
