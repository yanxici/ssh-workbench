import type * as React from 'react'
import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useExitTransition } from '@/lib/useExitTransition'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useI18n } from '@/i18n'
import type { EditorTabMeta } from '@/stores/sftpStore'

/**
 * 关窗时的未保存文件确认弹窗：展示脏标签列表 + 保存全部 / 放弃全部。
 * 保存中全禁用；保存全部成功后会回调 onSaveAllDone，调用方再走实际关窗流程。
 */
export function UnsavedExitDialog({
  open,
  dirtyTabs,
  onSaveAll,
  onDiscardAll,
  onCancel
}: {
  open: boolean
  dirtyTabs: EditorTabMeta[]
  onSaveAll: () => Promise<void>
  onDiscardAll: () => void
  onCancel: () => void
}): React.JSX.Element | null {
  const { t } = useI18n()
  const [saving, setSaving] = useState(false)
  const { mounted, exiting } = useExitTransition(open, 120)
  useOverlayEscape(open && !saving, onCancel)

  useEffect(() => {
    if (!open) setSaving(false)
  }, [open])

  if (!mounted) return null

  const handleSaveAll = async (): Promise<void> => {
    setSaving(true)
    try {
      await onSaveAll()
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className={cn('modal-overlay items-center pt-0', exiting && 'modal-overlay-exit')}
      style={{ zIndex: 'var(--z-peek)' }}
      onMouseDown={(e) => {
        if (!exiting && e.target === e.currentTarget && !saving) onCancel()
      }}
    >
      <div className={cn('modal max-w-lg', exiting && 'modal-exit')}>
        <div className="modal-header">
          <div className="modal-title">{t('editor.unsavedExitTitle')}</div>
        </div>
        <div className="modal-body space-y-2 text-xs">
          <p className="text-ink-2">{t('editor.unsavedExitPrompt')}</p>
          <ul className="scroll-thin max-h-[240px] space-y-1 overflow-y-auto rounded bg-panel px-2 py-1.5">
            {dirtyTabs.map((tab) => (
              <li
                key={`${tab.sessionId}:${tab.path}`}
                className="truncate text-2xs text-ink-3"
                title={tab.path}
              >
                {tab.path}
              </li>
            ))}
          </ul>
        </div>
        <div className="modal-footer">
          <button
            type="button"
            className="btn"
            onClick={onCancel}
            disabled={saving}
          >
            {t('editor.unsavedExitCancel')}
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onDiscardAll}
            disabled={saving}
          >
            {t('editor.unsavedExitDiscardAll')}
          </button>
          <button
            type="button"
            className={cn('btn btn-primary', saving && 'pointer-events-none opacity-60')}
            onClick={() => void handleSaveAll()}
            disabled={saving}
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            {t('editor.unsavedExitSaveAll')}
          </button>
        </div>
      </div>
    </div>
  )
}
