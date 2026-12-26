import type * as React from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Copy, Package, RefreshCw, Search, Trash2, X } from 'lucide-react'
import type { RuntimeLogSnapshot } from '@shared/types'
import { call } from '@/lib/ipc'
import { cn, formatBytes } from '@/lib/utils'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'

/** 有界脱敏运行日志视图（runtime.log / runtime.prev.log），支持检索、复制、清空与诊断包导出 */
export function RuntimeLogView(): React.JSX.Element {
  const { t } = useI18n()
  const [snapshot, setSnapshot] = useState<RuntimeLogSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [keyword, setKeyword] = useState('')

  const reload = useCallback((): void => {
    setLoading(true)
    void call(window.api.errors.readRuntimeLog(), { silent: true })
      .then((res) => {
        if (res) setSnapshot(res)
      })
      .finally(() => setLoading(false))
  }, [])

  useEffect(() => {
    reload()
  }, [reload])

  const visibleText = useMemo(() => {
    const raw = snapshot?.content ?? ''
    const kw = keyword.trim().toLowerCase()
    if (!kw) return raw
    return raw
      .split('\n')
      .filter((line) => line.toLowerCase().includes(kw))
      .join('\n')
  }, [snapshot, keyword])

  const hasContent = Boolean(snapshot && (snapshot.activeBytes > 0 || snapshot.prevBytes > 0))

  const copyAll = async (): Promise<void> => {
    if (!visibleText) return
    const ok = await call(window.api.clip.write(visibleText), { silent: true })
    useToastStore.getState().push({
      kind: ok === null ? 'warning' : 'success',
      title:
        ok === null
          ? t('settings.ext.errorLog.copyFailed')
          : t('settings.ext.errorLog.copied')
    })
  }

  return (
    <div className="space-y-2" data-runtime-log-view="">
      <div className="flex items-center gap-1.5">
        <div className="relative min-w-0 flex-1">
          <Search
            size={11}
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-3"
          />
          <input
            className="input h-7 py-0 pl-6 pr-6 text-xs"
            placeholder={t('settings.ext.errorLog.runtimeSearchPlaceholder')}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
          {keyword && (
            <button
              className="absolute right-1 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center text-ink-3 hover:text-ink"
              onClick={() => setKeyword('')}
              title={t('settings.ext.errorLog.clearInput')}
            >
              <X size={11} />
            </button>
          )}
        </div>
        <button
          className="btn-icon h-7 w-7"
          title={t('settings.ext.errorLog.refresh')}
          onClick={reload}
        >
          <RefreshCw size={12} className={cn(loading && 'animate-spin')} />
        </button>
        <button
          className="btn-icon h-7 w-7"
          title={t('settings.ext.errorLog.runtimeCopy')}
          disabled={!visibleText}
          onClick={() => void copyAll()}
        >
          <Copy size={12} />
        </button>
        <button
          className="btn-icon h-7 w-7"
          title={t('settings.ext.errorLog.exportBundleTitle')}
          onClick={() => {
            void call(window.api.support.exportBundle(), {
              errorTitle: t('settings.ext.errorLog.exportFailed')
            }).then((res) => {
              if (res && res.canceled === false) {
                useToastStore.getState().push({
                  kind: 'success',
                  title: t('settings.ext.errorLog.exportBundleDone'),
                  detail: res.path
                })
              }
            })
          }}
        >
          <Package size={12} />
        </button>
        <button
          className="btn-icon h-7 w-7 hover:text-danger"
          title={t('settings.ext.errorLog.runtimeClear')}
          disabled={!hasContent}
          onClick={() => {
            void call(window.api.errors.clearRuntimeLog(), {
              errorTitle: t('settings.ext.errorLog.clearFailed')
            }).then((ok) => {
              if (ok === null) return
              setSnapshot({
                content: '',
                activeBytes: 0,
                prevBytes: 0,
                maxBytes: snapshot?.maxBytes ?? 512 * 1024,
                truncated: false
              })
              useToastStore
                .getState()
                .push({ kind: 'success', title: t('settings.ext.errorLog.runtimeCleared') })
            })
          }}
        >
          <Trash2 size={12} />
        </button>
      </div>

      <div className="font-mono text-3xs text-ink-3">
        {snapshot
          ? `${t('settings.ext.errorLog.runtimeSummary', {
              active: formatBytes(snapshot.activeBytes),
              max: formatBytes(snapshot.maxBytes),
              prev: formatBytes(snapshot.prevBytes)
            })}${snapshot.truncated ? ` ${t('settings.ext.errorLog.runtimeTruncated')}` : ''}`
          : t('settings.ext.errorLog.runtimeEmpty')}
      </div>

      {visibleText ? (
        <pre className="selectable scroll-thin max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-edge-soft bg-app p-2 font-mono text-3xs leading-relaxed text-ink-2">
          {visibleText}
        </pre>
      ) : (
        <div className="rounded-md border border-edge-soft bg-panel px-2.5 py-2 text-2xs text-ink-3">
          {t('settings.ext.errorLog.runtimeEmpty')}
        </div>
      )}
    </div>
  )
}
