import { useMemo } from 'react'
import type * as React from 'react'
import { FolderTree, Pencil, Terminal } from 'lucide-react'
import type { Connection } from '@shared/types'
import { connectionAddress } from '@shared/serialDisplay'
import { useConnectionStore } from '@/stores/connectionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { useUiStore } from '@/stores/uiStore'
import { useI18n } from '@/i18n'
import { cn, formatRelativeTime } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'

const RECENT_LIMIT = 8

/**
 * 启动页「最近连接」区块：按 lastUsedAt 降序取前 8 条，单击即开会话，
 * 行尾悬停露出「终端 / 文件 / 编辑」三个快捷动作。
 */
export function RecentConnections(): React.JSX.Element {
  const { t } = useI18n()
  const connections = useConnectionStore((s) => s.connections)
  const openSession = useSessionStore((s) => s.open)
  const openConnEditor = useUiStore((s) => s.openConnEditor)

  const recent = useMemo(
    () =>
      connections
        .filter((c) => (c.lastUsedAt ?? 0) > 0)
        .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
        .slice(0, RECENT_LIMIT),
    [connections]
  )

  const launch = (c: Connection): void => {
    if (c.kind === 'serial' && c.serial?.pathPending) {
      openConnEditor(c)
      return
    }
    openSession({
      id: c.id,
      name: c.name,
      host: c.host,
      username: c.username,
      kind: c.kind,
      serial: c.serial
    })
  }

  const openFilesFor = (c: Connection): void => {
    launch(c)
    useLayoutStore.getState().setActivityView('files')
  }

  return (
    <div className="mt-7">
      <div className="flex items-baseline justify-between">
        <span className="text-2xs font-semibold tracking-wide text-ink-3">
          {t('welcome.recent')}
        </span>
        <span className="font-mono text-3xs tabular-nums text-ink-3/70">{recent.length}</span>
      </div>

      {recent.length === 0 ? (
        <div
          data-glass-level="chrome"
          data-glass-radius="1"
          className="glass-surface mt-2 rounded-lg border border-dashed border-edge bg-panel/60 px-4 py-5 text-center text-xs text-ink-3"
        >
          {t('welcome.emptyRecent')}
        </div>
      ) : (
        <div
          data-glass-level="card"
          data-glass-radius="1"
          className="glass-surface mt-2 flex flex-col rounded-lg border border-edge bg-panel p-1.5 shadow-card"
        >
          {recent.map((c) => (
            <div
              key={c.id}
              role="button"
              tabIndex={0}
              title={connectionAddress(c)}
              onClick={() => launch(c)}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget) return
                if (isImeComposing(e)) return
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  launch(c)
                }
              }}
              className="group flex h-9 w-full cursor-default items-center gap-2.5 rounded-md px-2 text-left transition-colors duration-fast hover:bg-hover focus-visible:bg-hover"
            >
              <span
                className={cn(
                  'h-4 w-[3px] shrink-0 rounded-full',
                  !c.color && 'bg-edge'
                )}
                style={c.color ? { background: c.color } : undefined}
              />
              <span className="max-w-[38%] shrink-0 truncate text-xs font-medium text-ink">
                {c.name}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-2xs tabular-nums text-ink-3">
                {connectionAddress(c)}
              </span>
              <span className="shrink-0 rounded-sm border border-edge-soft bg-app px-1.5 text-3xs leading-4 text-ink-3">
                {c.kind === 'serial' ? t('welcome.typeSerial') : 'SSH'}
              </span>
              <span className="hidden w-12 shrink-0 text-right text-3xs tabular-nums text-ink-3/70 @[440px]:inline">
                {formatRelativeTime(c.lastUsedAt)}
              </span>
              <span className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-3 opacity-0 transition-colors duration-fast hover:bg-app hover:text-accent group-hover:opacity-100 focus-visible:opacity-100"
                  title={t('welcome.recent.openTerminal')}
                  aria-label={t('welcome.recent.openTerminal')}
                  onKeyDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    launch(c)
                  }}
                >
                  <Terminal size={11} />
                </button>
                <button
                  type="button"
                  className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-3 opacity-0 transition-colors duration-fast hover:bg-app hover:text-accent disabled:cursor-not-allowed disabled:opacity-30 group-hover:opacity-100 focus-visible:opacity-100"
                  title={t('welcome.recent.openFiles')}
                  aria-label={t('welcome.recent.openFiles')}
                  disabled={c.kind === 'serial'}
                  onKeyDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    openFilesFor(c)
                  }}
                >
                  <FolderTree size={11} />
                </button>
                <button
                  type="button"
                  className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-3 opacity-0 transition-colors duration-fast hover:bg-app hover:text-accent group-hover:opacity-100 focus-visible:opacity-100"
                  title={t('welcome.recent.edit')}
                  aria-label={t('welcome.recent.edit')}
                  onKeyDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    openConnEditor(c)
                  }}
                >
                  <Pencil size={11} />
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
