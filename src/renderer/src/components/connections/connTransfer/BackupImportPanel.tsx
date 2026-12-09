import type * as React from 'react'
import { AlertTriangle, FileUp, Loader2 } from 'lucide-react'
import { Field, Segmented } from '@/components/ui'
import { isImeComposing } from '@/lib/ime'
import { useI18n } from '@/i18n'
import { GroupList, Stat } from './shared'
import type { ImportDialogState } from './useImportDialog'

/** 「本工具备份」页：选文件 → （加密时）输口令 → 预览 → 选合并方式 */
export function BackupImportPanel({ s }: { s: ImportDialogState }): React.JSX.Element {
  const { t } = useI18n()
  const { file, pass, setPass, preview, mode, setMode, busy, passError, needPass, existingCount } = s

  return (
    <>
      {!file && (
        <button className="btn w-full" disabled={busy} onClick={() => void s.pickBackupFile()}>
          <FileUp size={13} />
          {t('conn.transfer.pick')}
        </button>
      )}

      {file && (
        <div className="selectable break-all font-mono text-2xs text-ink-3">{file.path}</div>
      )}

      {needPass && (
        <Field label={t('conn.ui.import.filePass')} hint={t('conn.ui.import.filePassHint')}>
          <input
            className="input selectable"
            type="password"
            value={pass}
            autoFocus
            onChange={(e) => setPass(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return
              if (e.key === 'Enter' && pass) void s.loadPreview(file?.path ?? '', pass)
            }}
          />
          {passError && <div className="mt-1.5 text-2xs text-danger">{passError}</div>}
        </Field>
      )}

      {/*
       * 只有真的在等文件解析时才转圈。
       * 旧条件是「没口令 && 没预览」，而刚打开对话框时这两个都成立 ——
       * 用户看到的是一个永远转下去的「正在读取…」，明明还没选文件。
       */}
      {file && !needPass && !preview && (
        <div className="flex items-center gap-2 text-xs text-ink-3">
          <Loader2 size={13} className="animate-spin" />
          {t('conn.ui.import.reading')}
        </div>
      )}

      {preview && (
        <>
          <div className="grid grid-cols-3 gap-2 text-center">
            <Stat label={t('conn.ui.import.statConnections')} value={preview.count} />
            <Stat label={t('conn.ui.import.statSecrets')} value={preview.withSecrets} />
            <Stat label={t('conn.ui.import.statKeys')} value={preview.keyCount} />
          </div>

          {preview.serialCount > 0 && (
            <div className="text-2xs leading-relaxed text-ink-3">
              {t('conn.ui.import.serialSummary', { count: preview.serialCount })}
              {preview.pendingPorts > 0
                ? t('conn.ui.import.serialPending', { count: preview.pendingPorts })
                : t('conn.ui.import.serialMatched')}
            </div>
          )}

          <GroupList label={t('conn.ui.import.groupsLabel')} groups={preview.groups} />

          <Field
            label={t('conn.ui.import.modeLabel')}
            hint={
              mode !== 'replace' && preview.duplicates > 0
                ? t('conn.extImport.duplicates', { count: preview.duplicates })
                : undefined
            }
          >
            <Segmented
              value={mode}
              onChange={setMode}
              options={[
                { value: 'skip', label: t('conn.ui.import.modeSkip') },
                { value: 'overwrite', label: t('conn.ui.import.modeOverwrite') },
                { value: 'replace', label: t('conn.ui.import.modeReplace') }
              ]}
            />
          </Field>

          {mode === 'replace' && (
            <div className="flex gap-2 rounded-md border border-danger/30 bg-danger/5 px-3 py-2 text-2xs leading-relaxed text-danger">
              <AlertTriangle size={13} className="mt-px shrink-0" />
              <span>
                {existingCount > 0
                  ? t('conn.ui.import.replaceWarning', {
                      existing: existingCount,
                      incoming: preview.count
                    })
                  : t('conn.ui.import.replaceWarningEmpty', { incoming: preview.count })}
              </span>
            </div>
          )}

          {preview.invalid > 0 && (
            <div className="text-2xs text-warning">
              {t('conn.ui.import.invalidIgnored', { count: preview.invalid })}
            </div>
          )}
        </>
      )}
    </>
  )
}
