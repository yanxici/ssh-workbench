import type * as React from 'react'
import type { MouseEvent } from 'react'
import { Loader2, Play, Square } from 'lucide-react'
import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { useI18n } from '@/i18n'
import { describeEndpoint, useTunnelStore } from '@/stores/tunnelStore'
import { isTunnelRunning } from './helpers'
import { StatusDot } from './StatusDot'

/** section 3 的单行：已保存隧道（名称 / 类型 / 启停 / 端点 / 运行信息） */
export function SavedTunnelRow({
  tunnel: t,
  runtime,
  onContextMenu
}: {
  tunnel: TunnelConfig
  runtime: TunnelRuntimeInfo | undefined
  onContextMenu: (e: MouseEvent, t: TunnelConfig) => void
}): React.JSX.Element {
  const { t: tr } = useI18n()
  const running = isTunnelRunning(runtime)
  const typeLabel =
    t.type === 'local'
      ? tr('panel.tunnel.type.local')
      : t.type === 'remote'
        ? tr('panel.tunnel.type.remote')
        : tr('panel.tunnel.type.dynamic')
  return (
    <div
      className="group rounded-md px-2 py-1.5 transition-colors hover:bg-hover/60"
      onContextMenu={(e) => onContextMenu(e, t)}
    >
      {/*
       * 第一行：状态点 + 名称 + 类型 + 启停
       */}
      <div className="flex items-center gap-1.5">
        <StatusDot runtime={runtime} />
        <span className="min-w-0 flex-1 truncate text-xs text-ink" title={t.name}>
          {t.name}
        </span>
        <span className="shrink-0 rounded-sm border border-edge-soft bg-raised px-1 py-px font-mono text-3xs text-ink-3">
          {typeLabel}
        </span>
        {t.autoStart === true && (
          <span
            className="shrink-0 rounded-sm border border-accent/40 px-1 text-3xs text-accent"
            title={tr('tunnel.editor.autoStart')}
          >
            {tr('tunnel.badge.autoStart')}
          </span>
        )}
        {running ? (
          <button
            className="btn-icon h-5 w-5 opacity-0 hover:text-warning group-hover:opacity-100"
            title={tr('panel.tunnel.actionStop')}
            onClick={() => void useTunnelStore.getState().stop(t.id)}
          >
            <Square size={11} />
          </button>
        ) : (
          <button
            className="btn-icon h-5 w-5 opacity-0 hover:text-success group-hover:opacity-100"
            title={tr('panel.tunnel.actionStart')}
            onClick={() => void useTunnelStore.getState().start(t.id)}
          >
            <Play size={11} />
          </button>
        )}
      </div>

      {/*
       * 第二行：端点
       */}
      <div className="mt-0.5 truncate pl-3 font-mono text-3xs text-ink-3">
        {describeEndpoint(t, runtime)}
      </div>

      {/*
       * 第三行：运行信息 / 错误
       */}
      {runtime?.status === 'error' && runtime.error && (
        <div className="mt-0.5 pl-3 text-3xs leading-relaxed text-danger/90">
          {runtime.error}
        </div>
      )}
      {runtime?.status === 'reconnecting' && (
        <div className="mt-0.5 flex items-center gap-1.5 pl-3 text-3xs text-warning">
          <Loader2 size={10} className="shrink-0 animate-spin" />
          <span className="truncate">
            {runtime.error ?? tr('tunnel.waitingReconnect')}
          </span>
        </div>
      )}
      {runtime?.status === 'active' && (
        <div className="mt-0.5 flex items-center gap-2 pl-3 text-3xs text-ink-3">
          {runtime.sessionTitle && (
            <span className="truncate">
              {tr('tunnel.viaSession', { name: runtime.sessionTitle })}
            </span>
          )}
          {runtime.connectionCount > 0 && (
            <span className="shrink-0">
              {tr('panel.tunnel.forwardedCount', { count: runtime.connectionCount })}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
