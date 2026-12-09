import type * as React from 'react'
import { AlertTriangle, Loader2 } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { DupMode, EXT_SOURCES, GroupList, Stat } from './shared'
import type { ImportDialogState } from './useImportDialog'

/** 「其他客户端」页：选来源 → 主进程对话框选文件 → 预览 → 选重复处理方式 */
export function ExternalImportPanel({ s }: { s: ImportDialogState }): React.JSX.Element {
  const { t } = useI18n()
  const { source, extBusy, extPreview, extMode, setExtMode } = s

  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {EXT_SOURCES.map((src) => (
          <button
            key={src.value}
            type="button"
            disabled={extBusy}
            onClick={() => void s.pickSource(src.value)}
            className={cn(
              'h-7 rounded-md border px-2.5 text-xs transition-colors',
              source === src.value
                ? 'border-accent/60 bg-accent/15 text-accent'
                : 'border-edge bg-raised text-ink-3 hover:text-ink-2',
              extBusy && 'opacity-60'
            )}
          >
            {t(src.labelKey)}
          </button>
        ))}
      </div>

      <div className="flex gap-2 rounded-md border border-edge-soft bg-app/60 px-3 py-2 text-2xs leading-relaxed text-ink-3">
        <AlertTriangle size={13} className="mt-px shrink-0" />
        <span>{t('conn.extImport.hint')}</span>
      </div>

      {extBusy && (
        <div className="flex items-center gap-2 text-xs text-ink-3">
          <Loader2 size={13} className="animate-spin" />
          {t('conn.extImport.loading')}
        </div>
      )}

      {!extBusy && extPreview && extPreview.count === 0 && (
        <div className="text-2xs text-warning">{t('conn.extImport.empty')}</div>
      )}

      {!extBusy && extPreview && extPreview.count > 0 && (
        <>
          <div className="grid grid-cols-3 gap-2 text-center">
            <Stat label={t('conn.extImport.statCount')} value={extPreview.count} />
            <Stat label={t('conn.extImport.statGroups')} value={extPreview.groups.length} />
            <Stat label={t('conn.extImport.statFiles')} value={extPreview.files} />
          </div>

          {extPreview.withoutPasswordCount > 0 && (
            <div className="text-2xs leading-relaxed text-ink-3">
              {t('conn.extImport.needPassword', { count: extPreview.withoutPasswordCount })}
            </div>
          )}

          <GroupList label={t('conn.extImport.statGroups')} groups={extPreview.groups} />

          {extPreview.duplicates > 0 && (
            <DupMode
              labels={{
                label: t('conn.extImport.duplicatesLabel'),
                hint: t('conn.extImport.duplicates', { count: extPreview.duplicates }),
                skip: t('conn.extImport.duplicatesSkip'),
                overwrite: t('conn.extImport.duplicatesOverwrite')
              }}
              mode={extMode}
              onChange={setExtMode}
            />
          )}

          {(extPreview.skippedNonSsh > 0 || extPreview.invalid > 0) && (
            <div className="text-2xs text-warning">
              {t('conn.extImport.skipped', {
                nonSsh: extPreview.skippedNonSsh,
                invalid: extPreview.invalid
              })}
            </div>
          )}
        </>
      )}
    </>
  )
}
