import type * as React from 'react'
import { useEffect, useState } from 'react'
import { Activity, FolderOpen, X } from 'lucide-react'
import type { DiagSection } from '@shared/types'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'
import { cn } from '@/lib/utils'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useDiagStore } from '@/stores/diagStore'
import { DiagSectionEditor } from './DiagSectionEditor'
import { BundleDialog } from './BundleDialog'
import { RunView } from './panel/RunView'
import { ReportsListView } from './panel/ReportsListView'
import { ReportDetailView } from './panel/ReportDetailView'

/**
 * 一键诊断巡检面板（覆盖主区域）。
 * - 运行诊断：左侧勾选诊断项（内置 + 自定义），右侧实时展示逐节采集结果；
 * - 报告库：历史报告的查看 / 导出（Markdown / HTML）/ 删除。
 * 各视图实现拆在 ./panel/ 下，这里只保留标题栏、页签切换与弹窗编排。
 */
export function DiagnosticsPanel(): React.JSX.Element | null {
  const { t } = useI18n()
  const panelOpen = useDiagStore((s) => s.panelOpen)
  const tab = useDiagStore((s) => s.tab)
  const setTab = useDiagStore((s) => s.setTab)
  const viewing = useDiagStore((s) => s.viewing)

  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<DiagSection | null>(null)
  /** 一键打包（zip）的目标报告 */
  const [bundleFor, setBundleFor] = useState<string | null>(null)

  useEffect(() => {
    if (panelOpen) void useDiagStore.getState().loadSections()
  }, [panelOpen])

  const close = (): void => useDiagStore.setState({ panelOpen: false })
  // 面板按钮上写着「关闭 (Esc)」，这里必须真的响应 Esc
  useOverlayEscape(panelOpen, close)
  if (!panelOpen) return null

  return (
    <div className="panel-shell fixed inset-x-0 z-(--z-panel) flex flex-col bg-app">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <Activity size={14} className="text-accent" />
        <span className="text-xs font-semibold">{t('panel.diag.title')}</span>
        {viewing && tab === 'reports' && (
          <>
            <span className="text-2xs text-ink-3">/</span>
            <span className="max-w-[240px] truncate text-2xs text-ink-3">{viewing.title}</span>
          </>
        )}
        <div className="ml-3 flex items-center gap-0.5 rounded-md border border-edge bg-app p-0.5">
          {(
            [
              { key: 'run', label: t('panel.diag.tabRun') },
              { key: 'reports', label: t('panel.diag.tabReports') }
            ] as const
          ).map((item) => (
            <button
              key={item.key}
              className={cn(
                'rounded-sm px-2.5 py-1 text-2xs transition-colors',
                tab === item.key ? 'bg-accent/15 text-accent' : 'text-ink-3 hover:text-ink-2'
              )}
              onClick={() => setTab(item.key)}
            >
              {item.label}
            </button>
          ))}
        </div>
        <span className="flex-1" />
        <button
          className="btn-icon"
          title={t('panel.diag.openDir')}
          onClick={() => void call(window.api.diag.openDir(), { silent: true })}
        >
          <FolderOpen size={14} />
        </button>
        <button className="btn-icon" title={t('panel.diag.closeEsc')} onClick={close}>
          <X size={14} />
        </button>
      </div>

      {tab === 'run' && (
        <RunView
          onEditSection={(s) => {
            setEditing(s)
            setEditorOpen(true)
          }}
        />
      )}
      {tab === 'reports' &&
        (viewing ? (
          <ReportDetailView report={viewing} onBundle={setBundleFor} />
        ) : (
          <ReportsListView onBundle={setBundleFor} />
        ))}

      <DiagSectionEditor open={editorOpen} initial={editing} onClose={() => setEditorOpen(false)} />
      {bundleFor && <BundleDialog reportId={bundleFor} onClose={() => setBundleFor(null)} />}
    </div>
  )
}
