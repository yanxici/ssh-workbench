import type * as React from 'react'
import { useEffect, useState, type ReactNode } from 'react'
import { X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { isImeComposing } from '@/lib/ime'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useExitTransition } from '@/lib/useExitTransition'
import { useI18n } from '@/i18n'
import { Field } from './FormControls'

/* ------------------------------------------------------------------ *
 *  Modal
 * ------------------------------------------------------------------ */

export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  width,
  bodyClassName
}: {
  open: boolean
  title: ReactNode
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  width?: string
  bodyClassName?: string
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { mounted, exiting } = useExitTransition(open, 120)
  useOverlayEscape(open, onClose)

  if (!mounted) return null

  return (
    <div
      className={cn('modal-overlay', exiting && 'modal-overlay-exit')}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget) onClose()
      }}
    >
      <div className={cn('modal', width ?? 'max-w-lg', exiting && 'modal-exit')}>
        <div className="modal-header">
          <div className="modal-title">{title}</div>
          <button className="btn-icon h-6 w-6" onClick={onClose} title={t('common.ui.close')}>
            <X size={13} />
          </button>
        </div>
        <div className={bodyClassName ?? 'modal-body scroll-thin'}>{children}</div>
        {footer && <div className="modal-footer">{footer}</div>}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  确认对话框
 * ------------------------------------------------------------------ */

export function ConfirmDialog({
  open,
  title,
  message,
  confirmText,
  danger,
  onConfirm,
  onCancel
}: {
  open: boolean
  title: string
  message: ReactNode
  confirmText?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const { mounted, exiting } = useExitTransition(open, 120)
  useOverlayEscape(open, onCancel)

  if (!mounted) return null

  return (
    <div
      className={cn('modal-overlay items-center pt-0', exiting && 'modal-overlay-exit')}
      style={{ zIndex: 'var(--z-peek)' }}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget) onCancel()
      }}
    >
      <div className={cn('modal max-w-sm', exiting && 'modal-exit')}>
        <div className="modal-header">
          <div className="modal-title">{title}</div>
        </div>
        <div className="modal-body text-xs leading-relaxed text-ink-2">{message}</div>
        <div className="modal-footer">
          <button className="btn" onClick={onCancel}>
            {t('common.ui.cancel')}
          </button>
          <button
            className={cn('btn', danger ? 'btn-danger' : 'btn-primary')}
            onClick={onConfirm}
          >
            {confirmText ?? t('common.ui.confirm')}
          </button>
        </div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  单行输入弹窗（新建文件夹 / 重命名 / 权限等场景复用）
 * ------------------------------------------------------------------ */

export function PromptDialog({
  open,
  title,
  label,
  defaultValue = '',
  placeholder,
  confirmText,
  onConfirm,
  onCancel
}: {
  open: boolean
  title: string
  label: string
  defaultValue?: string
  placeholder?: string
  confirmText?: string
  onConfirm: (value: string) => void
  onCancel: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [value, setValue] = useState(defaultValue)

  useEffect(() => {
    if (open) setValue(defaultValue)
  }, [open, defaultValue])

  const { mounted, exiting } = useExitTransition(open, 120)

  useOverlayEscape(open, onCancel)

  if (!mounted) return null

  const submit = (): void => {
    if (!value.trim()) return
    onConfirm(value.trim())
  }

  return (
    <div
      className={cn('modal-overlay items-center pt-0', exiting && 'modal-overlay-exit')}
      style={{ zIndex: 'var(--z-prompt)' }}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget) onCancel()
      }}
    >
      <div className={cn('modal max-w-sm', exiting && 'modal-exit')}>
        <div className="modal-header">
          <div className="modal-title">{title}</div>
        </div>
        <div className="modal-body">
          <Field label={label}>
            <input
              autoFocus
              className="input selectable"
              value={value}
              placeholder={placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return
                if (e.key === 'Enter') submit()
              }}
            />
          </Field>
        </div>
        <div className="modal-footer">
          <button className="btn" onClick={onCancel}>
            {t('common.ui.cancel')}
          </button>
          <button className="btn btn-primary" onClick={submit}>
            {confirmText ?? t('common.ui.ok')}
          </button>
        </div>
      </div>
    </div>
  )
}
