import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Check, CheckCircle2, Copy, Info, X, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useToastStore, type Toast } from '@/stores/toastStore'
import { useI18n } from '@/i18n'
import { GlassSurface } from './GlassSurface'

/* ------------------------------------------------------------------ *
 *  Toast
 * ------------------------------------------------------------------ */

const TOAST_ICON: Record<string, { icon: React.JSX.Element; cls: string }> = {
  success: { icon: <CheckCircle2 size={14} />, cls: 'text-success' },
  warning: { icon: <AlertTriangle size={14} />, cls: 'text-warning' },
  error: { icon: <XCircle size={14} />, cls: 'text-danger' },
  info: { icon: <Info size={14} />, cls: 'text-accent' }
}

export function ToastHost(): React.JSX.Element {
  const toasts = useToastStore((s) => s.toasts)
  const dismiss = useToastStore((s) => s.dismiss)
  const pauseDismiss = useToastStore((s) => s.pauseDismiss)
  const resumeDismiss = useToastStore((s) => s.resumeDismiss)

  return (
    // 右上角通知：避开左下传输进度浮层与状态栏，避免长任务进行时被通知遮挡
    <div className="pointer-events-none fixed right-3 top-[calc(var(--size-titlebar)+12px)] z-(--z-toast) flex w-[340px] flex-col gap-2">
      {toasts.map((toast) => (
        <ToastItem
          key={toast.id}
          toast={toast}
          onDismiss={dismiss}
          onPause={pauseDismiss}
          onResume={resumeDismiss}
        />
      ))}
    </div>
  )
}

function ToastItem({
  toast,
  onDismiss,
  onPause,
  onResume
}: {
  toast: Toast
  onDismiss: (id: string) => void
  onPause: (id: string) => void
  onResume: (id: string) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | null>(null)
  const cfg = TOAST_ICON[toast.kind] ?? TOAST_ICON.info
  const canCopy = toast.kind === 'error' || toast.kind === 'warning'

  useEffect(() => {
    return () => {
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
    }
  }, [])

  const copy = (): void => {
    const text = toast.detail ? `${toast.title}\n${toast.detail}` : toast.title
    void window.api.clip.write(text).then((res) => {
      // IPC 失败不会 reject，只看 resolve 会误亮绿色勾
      if (!res.ok) return
      setCopied(true)
      if (copyTimer.current !== null) clearTimeout(copyTimer.current)
      copyTimer.current = window.setTimeout(() => setCopied(false), 1200)
    })
  }

  return (
    <GlassSurface
      level="float"
      radius={1}
      className={cn(
        'rounded-lg border border-edge bg-panel p-3 shadow-pop',
        toast.leaving ? 'pointer-events-none animate-slide-out' : 'pointer-events-auto animate-slide-up'
      )}
      onMouseEnter={() => onPause(toast.id)}
      onMouseLeave={() => onResume(toast.id)}
    >
      <div className="flex items-start gap-2.5">
        <span className={cn('mt-0.5 shrink-0', cfg.cls)}>{cfg.icon}</span>
        <div className="min-w-0 flex-1">
          <div className="text-xs font-medium leading-snug text-ink">{toast.title}</div>
          {toast.detail && (
            <div className="mt-1 selectable break-all text-2xs leading-relaxed text-ink-3">
              {toast.detail}
            </div>
          )}
        </div>
        {canCopy && (
          <button
            className="btn-icon h-5 w-5 shrink-0"
            title={copied ? t('common.toast.copied') : t('common.toast.copy')}
            aria-label={copied ? t('common.toast.copied') : t('common.toast.copy')}
            onClick={copy}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
          </button>
        )}
        <button
          className="btn-icon h-5 w-5 shrink-0"
          onClick={() => onDismiss(toast.id)}
        >
          <X size={11} />
        </button>
      </div>
    </GlassSurface>
  )
}
