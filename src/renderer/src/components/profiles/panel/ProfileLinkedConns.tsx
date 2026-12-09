import type * as React from 'react'
import { Terminal } from 'lucide-react'
import type { Connection } from '@shared/types'
import { connectionTarget } from '@shared/serialDisplay'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

/** 关联连接卡片：可勾选的连接网格 + 已关联连接的一键打开会话按钮 */
export function ProfileLinkedConns({
  isNew,
  connections,
  connectionIds,
  linkedConnections,
  onToggle,
  onOpenSession
}: {
  isNew: boolean
  connections: Connection[]
  connectionIds: string[]
  linkedConnections: Connection[]
  onToggle: (id: string) => void
  onOpenSession: (c: Connection) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="rounded-lg border border-edge-soft bg-panel p-3.5">
      <div className="mb-2.5 flex items-center gap-2">
        <span className="text-2xs font-semibold tracking-wide text-ink-3">
          {t('panel.profiles.linkedConns', { count: connectionIds.length })}
        </span>
        <span className="text-2xs text-ink-3/70">{t('panel.profiles.linkedConnsHint')}</span>
      </div>
      {connections.length === 0 ? (
        <div className="text-2xs text-ink-3">{t('panel.profiles.noConns')}</div>
      ) : (
        <div className="scroll-thin grid max-h-[168px] grid-cols-2 gap-1 overflow-y-auto pr-1">
          {connections.map((c) => {
            const on = connectionIds.includes(c.id)
            return (
              <button
                key={c.id}
                type="button"
                className={cn(
                  'flex items-center gap-1.5 rounded-md border px-2 py-1 text-left text-xs transition-colors',
                  on
                    ? 'border-accent/50 bg-accent/10 text-ink'
                    : 'border-edge bg-raised/60 text-ink-3 hover:text-ink-2'
                )}
                onClick={() => onToggle(c.id)}
              >
                <span
                  className="h-1.5 w-1.5 shrink-0 rounded-full"
                  /*
                   * Accent var stores three channel numbers, so it must be wrapped
                   * in rgb(); the fallback lives in index.css :root, not here.
                   */
                  style={{ background: c.color || 'rgb(var(--c-accent))' }}
                />
                <span className="min-w-0 flex-1 truncate">{c.name}</span>
                <span className="shrink-0 font-mono text-3xs text-ink-3">{c.host}</span>
              </button>
            )
          })}
        </div>
      )}
      {!isNew && linkedConnections.length > 0 && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {linkedConnections.map((c) => (
            <button
              key={c.id}
              className="btn h-6 px-2 text-2xs"
              title={t('panel.profiles.openSessionTitle', { target: connectionTarget(c) })}
              onClick={() => onOpenSession(c)}
            >
              <Terminal size={11} />
              {t('panel.profiles.connectBtn', { name: c.name })}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
