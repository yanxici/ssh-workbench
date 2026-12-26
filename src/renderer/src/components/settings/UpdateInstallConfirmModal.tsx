import type * as React from 'react'
import { AlertTriangle, RotateCw } from 'lucide-react'
import { Modal } from '@/components/ui'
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

/** 重启安装前的显式二次确认弹窗：明确披露未签名与同源校验边界 */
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
  if (!open) return null
  return (
    <Modal
      open
      title={t('update.installConfirm.title')}
      onClose={onCancel}
      width="max-w-md"
      footer={
        <>
          <button type="button" className="btn" onClick={onCancel}>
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
        </>
      }
    >
      <div className="space-y-2.5 text-xs leading-relaxed text-ink-2">
        <p>{t('update.installConfirm.body', { version: version ?? '' })}</p>
        <UpdateUnsignedNotice className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-2.5 py-2 text-2xs leading-relaxed text-warning" />
      </div>
    </Modal>
  )
}
