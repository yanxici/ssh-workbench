import type * as React from 'react'
import { useState } from 'react'
import { AlertTriangle, Loader2, Upload } from 'lucide-react'
import { ConfirmDialog, Field, Modal, Segmented } from '@/components/ui'
import { useI18n } from '@/i18n'
import { useCommandStore } from '@/stores/commandStore'

type CommandImportMode = 'merge' | 'replace'

/**
 * 常用命令导入弹窗：选择「追加去重」或「覆盖全部」，覆盖前做二次确认。
 */
export function CommandImportDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { t } = useI18n()
  const existingCount = useCommandStore((s) => s.commands.length)
  const importJson = useCommandStore((s) => s.importJson)
  const [mode, setMode] = useState<CommandImportMode>('merge')
  const [busy, setBusy] = useState(false)
  const [confirmReplace, setConfirmReplace] = useState(false)

  const runImport = async (): Promise<void> => {
    setBusy(true)
    const ok = await importJson(mode)
    setBusy(false)
    if (ok) onClose()
  }

  return (
    <Modal
      open
      title={t('cmd.import.title')}
      onClose={() => {
        if (!busy) onClose()
      }}
      width="max-w-md"
      footer={
        <>
          <button className="btn" disabled={busy} onClick={onClose}>
            {t('cmd.common.cancel')}
          </button>
          <button
            className="btn btn-primary"
            disabled={busy}
            onClick={() => {
              if (mode === 'replace' && existingCount > 0) setConfirmReplace(true)
              else void runImport()
            }}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <Upload size={13} />}
            {t('cmd.import.pickFile')}
          </button>
        </>
      }
    >
      <div className="space-y-3">
        <Field label={t('cmd.import.modeLabel')}>
          <Segmented
            value={mode}
            onChange={setMode}
            disabled={busy}
            options={[
              { value: 'merge', label: t('cmd.import.modeMerge') },
              { value: 'replace', label: t('cmd.import.modeReplace') }
            ]}
          />
        </Field>

        {mode === 'merge' ? (
          <div className="rounded-md border border-edge-soft bg-app/60 px-3 py-2 text-2xs leading-relaxed text-ink-3">
            {t('cmd.import.mergeHint')}
          </div>
        ) : (
          <div className="flex gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-2xs leading-relaxed text-danger">
            <AlertTriangle size={13} className="mt-px shrink-0" />
            <span>
              {existingCount > 0
                ? t('cmd.import.replaceWarning', { count: existingCount })
                : t('cmd.import.replaceWarningEmpty')}
            </span>
          </div>
        )}
      </div>

      <ConfirmDialog
        open={confirmReplace}
        title={t('cmd.import.confirmTitle')}
        danger
        confirmText={t('cmd.import.confirmSubmit')}
        message={t('cmd.import.confirmMessage', { count: existingCount })}
        onCancel={() => setConfirmReplace(false)}
        onConfirm={() => {
          setConfirmReplace(false)
          void runImport()
        }}
      />
    </Modal>
  )
}
