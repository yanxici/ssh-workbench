import type * as React from 'react'
import { ArrowUpRight, Copy, Save, Square } from 'lucide-react'
import type { TunnelRuntimeInfo } from '@shared/types'
import { useI18n } from '@/i18n'
import { useTunnelStore } from '@/stores/tunnelStore'
import { protocolFor } from './helpers'
import { StatusDot } from './StatusDot'

/** section 2：临时转发（从端口探测一键发起、尚未保存的 -L 隧道） */
export function EphemeralSection({
  items,
  onCopyLocal
}: {
  items: TunnelRuntimeInfo[]
  onCopyLocal: (port: number) => void
}): React.JSX.Element | null {
  const { t: tr } = useI18n()
  const promote = useTunnelStore((s) => s.promote)
  const openLocal = useTunnelStore((s) => s.openLocal)
  const stop = useTunnelStore((s) => s.stop)

  if (items.length === 0) return null

  return (
    <>
      <div className="mt-1 flex items-center gap-1 px-2 pb-1 pt-1.5 text-2xs font-semibold text-ink-3">
        <span className="truncate">{tr('tunnel.section.quick')}</span>
        <span className="shrink-0 font-mono text-3xs">{items.length}</span>
      </div>
      {items.map((r) => {
        const port = r.actualPort ?? r.ephemeralConfig?.bindPort ?? 0
        const target = r.ephemeralConfig
        return (
          <div key={r.tunnelId} className="rounded-md px-2 py-1 hover:bg-hover/60">
            <div className="flex items-center gap-1.5">
              <StatusDot runtime={r} />
              <span className="min-w-0 flex-1 truncate font-mono text-3xs text-ink-2">
                :{port}
                {target ? ` → ${target.targetHost}:${target.targetPort}` : ''}
              </span>
              <button
                className="btn-icon h-5 w-5"
                title={tr('tunnel.action.open')}
                onClick={() => void openLocal(port, protocolFor(target?.targetPort ?? port))}
              >
                <ArrowUpRight size={11} />
              </button>
              <button
                className="btn-icon h-5 w-5"
                title={tr('tunnel.action.copy')}
                onClick={() => onCopyLocal(port)}
              >
                <Copy size={11} />
              </button>
              <button
                className="btn-icon h-5 w-5"
                title={tr('tunnel.action.promote')}
                onClick={() => void promote(r.tunnelId)}
              >
                <Save size={11} />
              </button>
              <button
                className="btn-icon h-5 w-5 hover:text-warning"
                title={tr('tunnel.action.stop')}
                onClick={() => void stop(r.tunnelId)}
              >
                <Square size={11} />
              </button>
            </div>
            <div className="mt-0.5 flex items-center gap-2 pl-3 text-3xs text-ink-3">
              {r.sessionTitle && (
                <span className="truncate">
                  {tr('tunnel.viaSession', { name: r.sessionTitle })}
                </span>
              )}
              {r.status === 'reconnecting' && (
                <span className="shrink-0 text-warning">{tr('tunnel.waitingReconnect')}</span>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
}
