import type * as React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Copy, Package, RefreshCw, Search, Trash2, X } from 'lucide-react'
import type { RuntimeLogSnapshot } from '@shared/types'
import { call } from '@/lib/ipc'
import { cn, formatBytes } from '@/lib/utils'
import { useToastStore } from '@/stores/toastStore'
import { useI18n } from '@/i18n'
import { runRuntimeLogClear, runRuntimeLogReload } from './runtimeLogController'

/** 有界脱敏运行日志视图（runtime.log / runtime.prev.log），支持检索、复制、清空与诊断包导出 */
export function RuntimeLogView(): React.JSX.Element {
  const { t } = useI18n()
  const [snapshot, setSnapshot] = useState<RuntimeLogSnapshot | null>(null)
  const [loading, setLoading] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [keyword, setKeyword] = useState('')
  const reqSeqRef = useRef(0)
  const mountedRef = useRef(true)

  const reload = useCallback((): void => {
    void runRuntimeLogReload({
      reqSeqRef,
      mountedRef,
      read: () => call(window.api.errors.readRuntimeLog(), { silent: true }),
      setLoading,
      setLoadFailed,
      setSnapshot
    })
  }, [])

  useEffect(() => {
    mountedRef.current = true
    reload()
    return () => {
      mountedRef.current = false
    }
  }, [reload])

  const clearLog = useCallback((): void => {
    if (clearing) return
    void runRuntimeLogClear({
      reqSeqRef,
      mountedRef,
      clear: () =>
        call(window.api.errors.clearRuntimeLog(), {
          errorTitle: t('settings.ext.errorLog.clearFailed')
        }),
      setLoading,
      setClearing,
      setLoadFailed,
      resetSnapshot: () =>
        setSnapshot((prev) => ({
          content: '',
          activeBytes: 0,
          prevBytes: 0,
          maxBytes: prev?.maxBytes ?? 512 * 1024,
          truncated: false
        })),
      onCleared: () => {
        useToastStore
          .getState()
          .push({ kind: 'success', title: t('settings.ext.errorLog.runtimeCleared') })
      }
    })
  }, [clearing, t])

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
          disabled={!hasContent || clearing}
          onClick={clearLog}
        >
          <Trash2 size={12} />
        </button>
      </div>

      <div className="font-mono text-3xs text-ink-3">
        {loadFailed && !snapshot
          ? t('settings.ext.errorLog.runtimeLoadFailed')
          : snapshot
            ? `${t('settings.ext.errorLog.runtimeSummary', {
                active: formatBytes(snapshot.activeBytes),
                max: formatBytes(snapshot.maxBytes),
                prev: formatBytes(snapshot.prevBytes)
              })}${snapshot.truncated ? ` ${t('settings.ext.errorLog.runtimeTruncated')}` : ''}`
            : t('settings.ext.errorLog.runtimeEmpty')}
      </div>

      {loadFailed && (
        <div
          data-runtime-log-error=""
          className="rounded-md border border-danger/40 bg-danger/5 px-2.5 py-2 text-2xs text-danger"
        >
          {t('settings.ext.errorLog.runtimeLoadFailed')}
        </div>
      )}

      {visibleText ? (
        <pre className="selectable scroll-thin max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-md border border-edge-soft bg-app p-2 font-mono text-3xs leading-relaxed text-ink-2">
          {visibleText}
        </pre>
      ) : !loadFailed ? (
        <div className="rounded-md border border-edge-soft bg-panel px-2.5 py-2 text-2xs text-ink-3">
          {t('settings.ext.errorLog.runtimeEmpty')}
        </div>
      ) : null}
    </div>
  )
}
