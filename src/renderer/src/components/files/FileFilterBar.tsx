import type * as React from 'react'
import { useEffect, useId, useRef } from 'react'
import { Search, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'

let activeFilterId: string | null = null

/**
 * 文件列表的纯本地过滤条。
 *
 * 只过滤已经加载到内存的节点，不触发任何 SFTP 请求：现场大目录一次 list
 * 已经够慢，再为每次输入加一轮往返会把「找文件」变成新的等待点。
 */
export function FileFilterBar({
  value,
  onChange,
  shown,
  total,
  className
}: {
  value: string
  onChange: (next: string) => void
  shown: number
  total?: number
  className?: string
}): React.JSX.Element {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement | null>(null)
  const id = useId()

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return
      if (activeFilterId && activeFilterId !== id) return
      if (!inputRef.current || inputRef.current.offsetParent === null) return
      const target = e.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) {
        return
      }
      e.preventDefault()
      inputRef.current?.focus()
      inputRef.current?.select()
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      if (activeFilterId === id) activeFilterId = null
    }
  }, [id])

  return (
    <div
      className={cn('flex h-7 shrink-0 items-center gap-1 border-b border-edge-soft px-2', className)}
      onMouseEnter={() => {
        activeFilterId = id
      }}
      onFocusCapture={() => {
        activeFilterId = id
      }}
    >
      <Search size={11} className="shrink-0 text-ink-3" />
      <input
        ref={inputRef}
        value={value}
        placeholder={t('files.ui.filterPlaceholder')}
        className="h-6 min-w-0 flex-1 bg-transparent text-2xs text-ink outline-hidden placeholder:text-ink-3"
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            onChange('')
          }
        }}
      />
      {value && (
        <span className="shrink-0 font-mono text-3xs tabular-nums text-ink-3">
          {total === undefined
            ? t('files.ui.filterShown', { count: shown })
            : t('files.ui.filterCount', { shown, total })}
        </span>
      )}
      {value && (
        <button
          type="button"
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-fast hover:bg-hover hover:text-ink"
          title={t('files.ui.filterClear')}
          aria-label={t('files.ui.filterClear')}
          onClick={() => onChange('')}
        >
          <X size={10} />
        </button>
      )}
      {!value && (
        <kbd className="shrink-0 rounded-sm border border-edge-soft px-1 font-mono text-3xs text-ink-3">
          /
        </kbd>
      )}
    </div>
  )
}
