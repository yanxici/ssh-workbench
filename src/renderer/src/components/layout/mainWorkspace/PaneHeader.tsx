import type * as React from 'react'
import { BellOff, BellRing, Maximize2, Minimize2, X } from 'lucide-react'
import type { ConnStatus } from '@shared/types'
import { useSplitStore } from '@/stores/splitStore'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

const PANE_STATUS_DOT: Record<ConnStatus, string> = {
  connecting: 'bg-warning animate-pulse-soft',
  connected: 'bg-success',
  disconnected: 'bg-ink-3',
  error: 'bg-danger'
}

/**
 * 多窗格时每格顶部的 20px 标题条：状态点 · 序号 · 标题 · 同步静音 · 最大化 · 关闭。
 * 只在 multi 时由 MainWorkspace 挂载，单格标签不多占一像素。
 */
export function PaneHeader({
  sessionId,
  ownerId,
  paneIndex,
  title,
  status,
  focused,
  zoomed,
  syncOn
}: {
  sessionId: string
  ownerId: string
  paneIndex: number
  title: string
  status: ConnStatus
  focused: boolean
  zoomed: boolean
  syncOn: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const syncMutedIds = useSplitStore((s) => s.syncMutedIds)
  const toggleZoomPane = useSplitStore((s) => s.toggleZoomPane)
  const toggleSyncMute = useSplitStore((s) => s.toggleSyncMute)
  const closePane = useSplitStore((s) => s.closePane)
  return (
    <div
      className={cn(
        'flex h-5 shrink-0 items-center gap-1 border-b border-t-2 bg-panel px-1.5 text-3xs',
        focused
          ? 'border-t-accent border-b-edge-soft text-ink-2'
          : 'border-t-transparent border-b-edge-soft text-ink-3'
      )}
    >
      <span
        className={cn(
          'h-1.5 w-1.5 shrink-0 rounded-full',
          PANE_STATUS_DOT[status]
        )}
      />
      <span className="shrink-0 tabular-nums text-ink-3">#{paneIndex}</span>
      <span className="min-w-0 flex-1 truncate">{title}</span>
      {syncOn && (
        <button
          type="button"
          className={cn(
            'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-colors duration-150 hover:bg-hover',
            syncMutedIds[sessionId] ? 'text-warning' : 'text-ink-3 hover:text-ink'
          )}
          title={
            syncMutedIds[sessionId]
              ? t('common.workspace.unmuteSync')
              : t('common.workspace.muteSync')
          }
          aria-label={
            syncMutedIds[sessionId]
              ? t('common.workspace.unmuteSync')
              : t('common.workspace.muteSync')
          }
          onClick={() => toggleSyncMute(sessionId)}
        >
          {syncMutedIds[sessionId] ? (
            <BellOff size={10} />
          ) : (
            <BellRing size={10} />
          )}
        </button>
      )}
      <button
        type="button"
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
        title={
          zoomed
            ? t('common.workspace.restorePane')
            : t('common.workspace.zoomPane')
        }
        aria-label={
          zoomed
            ? t('common.workspace.restorePane')
            : t('common.workspace.zoomPane')
        }
        onClick={() => toggleZoomPane(ownerId, sessionId)}
      >
        {zoomed ? <Minimize2 size={10} /> : <Maximize2 size={10} />}
      </button>
      <button
        type="button"
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
        title={t('common.workspace.closePane')}
        aria-label={t('common.workspace.closePane')}
        onClick={() => closePane(sessionId)}
      >
        <X size={10} />
      </button>
    </div>
  )
}
