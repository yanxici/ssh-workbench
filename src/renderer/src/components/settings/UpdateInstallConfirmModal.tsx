import type * as React from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, RotateCw, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useExitTransition } from '@/lib/useExitTransition'
import { useI18n } from '@/i18n'

/** 已下载待安装状态下的未签名风险提示条（设置页与标题栏弹窗共用） */
export function UpdateUnsignedNotice({ className }: { className?: string }): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-update-unsigned-warning=""
      className={
        className ??
        'mt-2 flex items-start gap-1.5 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-1.5 text-2xs leading-relaxed text-warning'
      }
    >
      <AlertTriangle size={12} className="mt-0.5 shrink-0" />
      <span>{t('update.unsignedWarning')}</span>
    </div>
  )
}

/**
 * 重启安装前的显式二次确认弹窗：明确披露未签名与同源校验边界。
 *
 * 通过 createPortal 挂到 document.body 并置于 --z-peek 层，
 * 避免嵌套在 SettingsPanel 的 <Modal> 内导致 fixed 被 backdrop-filter/transform 截断
 * 或在液态玻璃模式下叠加两层 backdrop-filter。
 */
export function UpdateInstallConfirmModal({
  open,
  version,
  onCancel,
  onConfirm
}: {
  open: boolean
  version?: string
  onCancel: () => void
  onConfirm: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { mounted, exiting } = useExitTransition(open, 120)
  useOverlayEscape(open, onCancel)

  if (!mounted || typeof document === 'undefined') return null

  return createPortal(
    <div
      className={cn(
        'modal-overlay z-(--z-peek) items-center pt-0',
        exiting && 'modal-overlay-exit'
      )}
      style={{ zIndex: 'var(--z-peek)' }}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget) onCancel()
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        className={cn('modal max-w-md', exiting && 'modal-exit')}
      >
        <div className="modal-header">
          <div className="modal-title">{t('update.installConfirm.title')}</div>
          <button
            type="button"
            className="btn-icon h-6 w-6"
            onClick={onCancel}
            title={t('common.ui.close')}
          >
            <X size={13} />
          </button>
        </div>
        <div className="modal-body scroll-thin">
          <div className="space-y-2.5 text-xs leading-relaxed text-ink-2">
            <p>{t('update.installConfirm.body', { version: version ?? '' })}</p>
            <UpdateUnsignedNotice className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-2xs leading-relaxed text-warning" />
          </div>
        </div>
        <div className="modal-footer">
          <button type="button" autoFocus className="btn" onClick={onCancel}>
            {t('update.installConfirm.cancel')}
          </button>
          <button
            type="button"
            data-update-install-confirm=""
            className="btn btn-primary gap-1"
            onClick={onConfirm}
          >
            <RotateCw size={12} />
            {t('update.installConfirm.proceed')}
          </button>
        </div>
      </div>
    </div>,
    document.body
  )
}
