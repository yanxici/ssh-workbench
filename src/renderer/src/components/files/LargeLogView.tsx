import type * as React from 'react'
import { useEffect } from 'react'
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Download,
  Loader2,
  Pause,
  Play,
  X
} from 'lucide-react'
import { useSftpStore } from '@/stores/sftpStore'
import { formatBytes } from '@/lib/utils'
import { useI18n } from '@/i18n'

/** 超 32MB 远端文件的只读大日志窗口：只持有 1MB 活动窗口。 */
export function LargeLogView(): React.JSX.Element | null {
  const { t } = useI18n()
  const log = useSftpStore((s) => s.largeLog)
  const load = useSftpStore((s) => s.loadLargeLog)
  const setFollowing = useSftpStore((s) => s.setLargeLogFollowing)
  const close = useSftpStore((s) => s.closeLargeLog)
  const download = useSftpStore((s) => s.downloadTo)

  useEffect(() => {
    if (!log?.following) return
    const timer = window.setInterval(() => {
      void useSftpStore.getState().appendLargeLogTail()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [log?.following])

  if (!log) return null
  const name = log.path.slice(log.path.lastIndexOf('/') + 1) || log.path
  return (
    <div className="flex h-full w-full flex-col bg-app" data-large-log-view="">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3 text-xs">
        <span className="shrink-0 font-medium text-ink">{t('files.ui.largeLog.title')}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink-3" title={log.path}>
          {name}
        </span>
        <span className="shrink-0 font-mono text-3xs tabular-nums text-ink-3">
          {formatBytes(log.offset)} / {formatBytes(log.size)}
        </span>
      </div>
      <div className="flex h-8 shrink-0 items-center gap-1 border-b border-edge-soft px-2">
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          disabled={log.loading}
          onClick={() => void load('up')}
        >
          <ArrowUpToLine size={11} />
          {t('files.ui.largeLog.loadUp')}
        </button>
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          disabled={log.loading}
          onClick={() => void load('head')}
        >
          {t('files.ui.largeLog.head')}
        </button>
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          disabled={log.loading}
          onClick={() => void load('tail')}
        >
          <ArrowDownToLine size={11} />
          {t('files.ui.largeLog.tail')}
        </button>
        <button
          type="button"
          className={`btn h-6 px-2 text-2xs ${log.following ? 'text-accent' : ''}`}
          onClick={() => setFollowing(!log.following)}
        >
          {log.following ? <Pause size={11} /> : <Play size={11} />}
          {t('files.ui.largeLog.follow')}
        </button>
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          onClick={() => void download(log.sessionId, [log.path])}
        >
          <Download size={11} />
          {t('files.ui.largeLog.download')}
        </button>
        {log.loading && <Loader2 size={11} className="animate-spin text-accent" />}
        <span className="min-w-0 flex-1 truncate text-2xs text-ink-3">
          {t('files.ui.largeLog.note')}
        </span>
        <button type="button" className="btn-icon h-6 w-6" title={t('files.ui.close')} onClick={close}>
          <X size={12} />
        </button>
      </div>
      <pre className="scroll-thin min-h-0 flex-1 selectable overflow-auto whitespace-pre-wrap break-all bg-app p-3 font-mono text-2xs leading-relaxed text-ink">
        {log.content}
      </pre>
    </div>
  )
}
