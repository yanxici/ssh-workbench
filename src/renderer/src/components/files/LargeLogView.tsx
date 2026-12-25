import type * as React from 'react'
import { useEffect, useLayoutEffect, useRef } from 'react'
import {
  ArrowDownToLine,
  ArrowUpToLine,
  Download,
  Loader2,
  Pause,
  Play,
  X
} from 'lucide-react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { useSftpStore } from '@/stores/sftpStore'
import { formatBytes } from '@/lib/utils'
import { useI18n } from '@/i18n'

/** 与 leading-5 一致的固定行高；whitespace-pre 不折行，行高恒定，虚拟滚动不会抖 */
const ROW_H = 20
const EMPTY: string[] = []

/** 超 32MB 远端文件的只读大日志窗口：只持有 1MB 活动窗口。 */
export function LargeLogView(): React.JSX.Element | null {
  const { t } = useI18n()
  const log = useSftpStore((s) => s.largeLog)
  const load = useSftpStore((s) => s.loadLargeLog)
  const setFollowing = useSftpStore((s) => s.setLargeLogFollowing)
  const close = useSftpStore((s) => s.closeLargeLog)
  const download = useSftpStore((s) => s.downloadTo)

  const scrollRef = useRef<HTMLDivElement>(null)
  /** 用户是否停在底部：追尾只在贴底时跟随，往上翻时不抢滚动条 */
  const atBottomRef = useRef(true)
  const lines = log?.lines ?? EMPTY

  const vrow = useVirtualizer({
    count: lines.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 20
  })

  useEffect(() => {
    if (!log?.following) return
    const timer = window.setInterval(() => {
      void useSftpStore.getState().appendLargeLogTail()
    }, 1500)
    return () => window.clearInterval(timer)
  }, [log?.following])

  const logRef = useRef(log)
  logRef.current = log
  const logRev = log?.rev

  /*
   * 滚动锚定放在 layout 阶段：总高度已按新行数渲染、尚未绘制，
   * 向上加载时按插入行数补偿 scrollTop，阅读位置不跳。
   */
  useLayoutEffect(() => {
    const el = scrollRef.current
    const cur = logRef.current
    if (!el || !cur) return
    if (cur.lastOp === 'up') {
      el.scrollTop += cur.added * ROW_H
    } else if (cur.lastOp === 'head') {
      el.scrollTop = 0
    } else if (cur.lastOp === 'open' || cur.lastOp === 'tail' || atBottomRef.current) {
      el.scrollTop = el.scrollHeight
      atBottomRef.current = true
    }
  }, [logRev])

  if (!log) return null
  const name = log.path.slice(log.path.lastIndexOf('/') + 1) || log.path
  const items = vrow.getVirtualItems()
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
          disabled={log.loading || log.offset === 0}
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
      <div
        ref={scrollRef}
        className="scroll-thin selectable min-h-0 flex-1 overflow-auto bg-app py-2 font-mono text-2xs leading-5 text-ink"
        onScroll={(e) => {
          const el = e.currentTarget
          atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < ROW_H * 2
        }}
      >
        <div className="relative min-w-full" style={{ height: vrow.getTotalSize() }}>
          {items.map((it) => {
            const line = lines[it.index] ?? ''
            return (
              <div
                key={it.key}
                className="absolute left-0 top-0 min-w-full whitespace-pre px-3"
                style={{ height: ROW_H, transform: `translateY(${it.start}px)` }}
              >
                {line.endsWith('\r') ? line.slice(0, -1) : line}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
