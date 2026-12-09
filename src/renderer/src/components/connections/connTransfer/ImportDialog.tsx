import type * as React from 'react'
import { FileUp, Loader2 } from 'lucide-react'
import { ConfirmDialog, Modal, Segmented } from '@/components/ui'
import { useI18n } from '@/i18n'
import { BackupImportPanel } from './BackupImportPanel'
import { ExternalImportPanel } from './ExternalImportPanel'
import { useImportDialog } from './useImportDialog'

/* ------------------------------------------------------------------ *
 *  导入
 * ------------------------------------------------------------------ */

export function ImportDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { t } = useI18n()
  const s = useImportDialog(onClose)
  const { file, pass, preview, mode, busy, needPass, page, extBusy, extPreview, existingCount } = s

  return (
    <Modal
      open
      title={t('conn.ui.import.title')}
      onClose={onClose}
      width="max-w-lg"
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t('conn.ui.cancel')}
          </button>
          {page === 'backup' ? (
            needPass ? (
              <button
                className="btn btn-primary"
                disabled={busy || !pass || !file}
                onClick={() => void s.loadPreview(file?.path ?? '', pass)}
              >
                {busy && <Loader2 size={13} className="animate-spin" />}
                {t('conn.ui.import.unlock')}
              </button>
            ) : (
              <button
                className="btn btn-primary"
                disabled={busy || !preview || preview.count === 0}
                onClick={() => {
                  if (mode === 'replace' && existingCount > 0) s.setConfirmReplace(true)
                  else void s.apply()
                }}
              >
                {busy ? <Loader2 size={13} className="animate-spin" /> : <FileUp size={13} />}
                {mode === 'replace'
                  ? t('conn.ui.import.replaceConfirmSubmit')
                  : t('conn.ui.import.submit')}
              </button>
            )
          ) : (
            <button
              className="btn btn-primary"
              disabled={extBusy || !extPreview || extPreview.count === 0}
              onClick={() => void s.applyExternal()}
            >
              {extBusy ? <Loader2 size={13} className="animate-spin" /> : <FileUp size={13} />}
              {t('conn.extImport.import')}
            </button>
          )}
        </>
      }
    >
      <div className="space-y-3">
        <Segmented
          value={page}
          onChange={s.setPage}
          options={[
            { value: 'backup', label: t('conn.extImport.tab.backup') },
            { value: 'external', label: t('conn.extImport.tab.external') }
          ]}
        />

        {page === 'backup' && <BackupImportPanel s={s} />}

        {page === 'external' && <ExternalImportPanel s={s} />}
      </div>
      <ConfirmDialog
        open={s.confirmReplace}
        title={t('conn.ui.import.replaceConfirmTitle')}
        danger
        confirmText={t('conn.ui.import.replaceConfirmSubmit')}
        message={t('conn.ui.import.replaceConfirmMessage', {
          existing: existingCount,
          incoming: preview?.count ?? 0
        })}
        onCancel={() => s.setConfirmReplace(false)}
        onConfirm={() => {
          s.setConfirmReplace(false)
          void s.apply()
        }}
      />
    </Modal>
  )
}
