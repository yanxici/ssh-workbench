import type * as React from 'react'
import { Loader2, RefreshCw } from 'lucide-react'
import { useI18n } from '@/i18n'

/*
 * 非文件行：骨架占位 / 读取失败 / 后台同步提示 / 过滤无匹配。
 * 从 SessionFileTree.renderRow 拆出，DOM 与样式保持原样。
 */

/**
 * 无缓存时的占位：几行灰色骨架条，既提示正在加载，又提前占住高度，
 * 数据到达后不会整块跳动。
 */
export function TreeLoadingRow({ depth }: { depth: number }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div style={{ paddingLeft: 10 + depth * 12 }}>
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex items-center gap-1.5 py-0.5 pr-2">
          <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-sm bg-edge-soft" />
          <span
            className="h-2 animate-pulse rounded-sm bg-edge-soft"
            style={{ width: 60 + i * 22, animationDelay: `${i * 120}ms` }}
          />
        </div>
      ))}
      <div className="flex items-center gap-1 pl-0.5 pt-0.5 text-3xs text-ink-3">
        <Loader2 size={9} className="animate-spin" />
        {t('files.ui.reading')}
      </div>
    </div>
  )
}

export function TreeErrorRow({
  depth,
  message,
  onRetry
}: {
  depth: number
  message: string
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      className="flex items-center gap-1.5 py-0.5 pr-2 text-3xs text-ink-3"
      style={{ paddingLeft: 10 + depth * 12 }}
    >
      {message && (
        <span className="min-w-0 flex-1 truncate" title={message}>
          {message}
        </span>
      )}
      <button
        className="flex shrink-0 items-center gap-1 rounded-sm border border-edge px-1.5 text-ink-2 transition-colors hover:bg-hover hover:text-ink"
        onClick={(e) => {
          e.stopPropagation()
          onRetry()
        }}
      >
        <RefreshCw size={9} />
        {t('files.ui.retry')}
      </button>
    </div>
  )
}

export function TreeSyncingRow({ depth }: { depth: number }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      className="flex items-center gap-1 py-0.5 text-3xs text-ink-3/70"
      style={{ paddingLeft: 10 + depth * 12 }}
    >
      <Loader2 size={8} className="animate-spin" />
      {t('files.ui.syncing')}
    </div>
  )
}

export function TreeNoMatchRow(): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="px-3 py-4 text-center text-2xs text-ink-3">{t('files.ui.filterNoMatch')}</div>
  )
}
