import type * as React from 'react'
import { ArrowUpRight, ChevronDown, Copy, Loader2, Radio, Save, Square } from 'lucide-react'
import type { RemoteListeningPort } from '@shared/types'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import { useTunnelStore } from '@/stores/tunnelStore'
import { protocolFor, type PortForward } from './helpers'

/** section 1：当前会话的远端监听端口（按需探测，默认收起） */
export function PortsSection({
  sessionId,
  discovered,
  discovering,
  portsOpen,
  onTogglePorts,
  onScan,
  forwardOf,
  onCopyLocal
}: {
  sessionId: string | null
  discovered: RemoteListeningPort[]
  discovering: boolean
  portsOpen: boolean
  onTogglePorts: () => void
  onScan: () => void
  forwardOf: (p: RemoteListeningPort) => PortForward | null
  onCopyLocal: (port: number) => void
}): React.JSX.Element {
  const { t: tr } = useI18n()
  const quickStart = useTunnelStore((s) => s.quickStart)
  const promote = useTunnelStore((s) => s.promote)
  const openLocal = useTunnelStore((s) => s.openLocal)
  const stop = useTunnelStore((s) => s.stop)

  return (
    <>
      <div className="flex items-center gap-1 px-2 pb-1 pt-1.5 text-2xs">
        <button
          className="flex min-w-0 flex-1 items-center gap-1 font-semibold text-ink-3 hover:text-ink-2"
          onClick={onTogglePorts}
        >
          <ChevronDown
            size={11}
            className={cn('shrink-0 transition-transform', !portsOpen && '-rotate-90')}
          />
          <span className="truncate">{tr('tunnel.section.ports')}</span>
          {discovered.length > 0 && (
            <span className="shrink-0 font-mono text-3xs">{discovered.length}</span>
          )}
        </button>
        <button
          className="btn-icon h-5 w-5"
          title={tr('tunnel.discover')}
          disabled={sessionId === null || discovering}
          onClick={onScan}
        >
          {discovering ? <Loader2 size={11} className="animate-spin" /> : <Radio size={11} />}
        </button>
      </div>

      {portsOpen && (
        <div className="pb-1">
          {sessionId === null && (
            <div className="px-4 py-1 text-3xs leading-relaxed text-ink-3">
              {tr('tunnel.discover.noSession')}
            </div>
          )}
          {sessionId !== null && discovered.length === 0 && (
            <div className="px-4 py-1 text-3xs leading-relaxed text-ink-3">
              {tr('tunnel.discover.empty')}
            </div>
          )}
          {discovered.map((p) => {
            const fw = forwardOf(p)
            return (
              <div
                /* 同端口会挂在多张网卡上（0.0.0.0 与 ::），只用端口做 key 会撞 */
                key={p.port + '/' + p.proto + '/' + p.targetHost}
                className="group flex items-center gap-1.5 rounded-md px-2 py-0.5 hover:bg-hover/60"
              >
                <span className="w-11 shrink-0 text-right font-mono text-3xs tabular-nums text-ink-2">
                  {p.port}
                </span>
                <span className="min-w-0 flex-1 truncate text-3xs text-ink-3" title={p.address}>
                  {p.process ? p.process + ' · ' : ''}
                  {p.address}
                </span>
                {fw ? (
                  <>
                    <span className="shrink-0 font-mono text-3xs text-accent">:{fw.localPort}</span>
                    <button
                      className="btn-icon h-5 w-5"
                      title={tr('tunnel.action.open')}
                      onClick={() => void openLocal(fw.localPort, protocolFor(p.port))}
                    >
                      <ArrowUpRight size={11} />
                    </button>
                    <button
                      className="btn-icon h-5 w-5"
                      title={tr('tunnel.action.copy')}
                      onClick={() => onCopyLocal(fw.localPort)}
                    >
                      <Copy size={11} />
                    </button>
                    {fw.ephemeral && (
                      <button
                        className="btn-icon h-5 w-5"
                        title={tr('tunnel.action.promote')}
                        onClick={() => void promote(fw.id)}
                      >
                        <Save size={11} />
                      </button>
                    )}
                    <button
                      className="btn-icon h-5 w-5 hover:text-warning"
                      title={tr('tunnel.action.stop')}
                      onClick={() => void stop(fw.id)}
                    >
                      <Square size={11} />
                    </button>
                    {!fw.ephemeral && (
                      <span className="shrink-0 rounded-sm border border-edge-soft px-1 text-3xs text-ink-3">
                        {tr('tunnel.badge.saved')}
                      </span>
                    )}
                  </>
                ) : (
                  <button
                    className="btn h-5 px-1.5 text-3xs opacity-0 group-hover:opacity-100"
                    onClick={() =>
                      sessionId !== null && void quickStart(sessionId, p.port, p.targetHost)
                    }
                  >
                    {tr('tunnel.action.forward')}
                  </button>
                )}
              </div>
            )
          })}
        </div>
      )}
    </>
  )
}
