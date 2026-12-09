import type * as React from 'react'
import type { ExternalImportMode, ExternalImportSource } from '@shared/types'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'
import { Field, Segmented } from '@/components/ui'
import { useI18n, type I18nKey } from '@/i18n'

export function Stat({ label, value }: { label: string; value: number }): React.JSX.Element {
  return (
    <div className="rounded-md border border-edge-soft bg-app py-2">
      <div className="text-base font-semibold text-ink">{value}</div>
      <div className="text-2xs text-ink-3">{label}</div>
    </div>
  )
}

/** 分组分布：导入前先看清这批连接会落在哪些分组里 */
export function GroupList({
  label,
  groups
}: {
  label: string
  groups: Array<{ name: string; count: number }>
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <Field label={label} hint={String(groups.length)}>
      <div className="scroll-thin max-h-32 overflow-y-auto rounded-md border border-edge-soft bg-app px-2.5 py-1.5 text-xs text-ink-2">
        {groups.map((g) => (
          <div key={g.name} className="flex justify-between py-0.5">
            <span className="truncate">
              {g.name === DEFAULT_GROUP ? t('conn.ui.defaultGroup') : g.name}
            </span>
            <span className="text-2xs text-ink-3">{g.count}</span>
          </div>
        ))}
      </div>
    </Field>
  )
}

/** 重复连接的处理方式：备份导入与外部导入共用同一套选中态 */
export function DupMode({
  labels,
  mode,
  onChange
}: {
  labels: { label: string; hint: string; skip: string; overwrite: string }
  mode: ExternalImportMode
  onChange: (mode: ExternalImportMode) => void
}): React.JSX.Element {
  return (
    <Field label={labels.label} hint={labels.hint}>
      <Segmented
        value={mode}
        onChange={onChange}
        options={[
          { value: 'skip', label: labels.skip },
          { value: 'overwrite', label: labels.overwrite }
        ]}
      />
    </Field>
  )
}

/** 五个外部来源；ssh_config 最通用放最前，MobaXterm 次之 */
export const EXT_SOURCES: Array<{ value: ExternalImportSource; labelKey: I18nKey }> = [
  { value: 'ssh-config', labelKey: 'conn.extImport.source.sshConfig' },
  { value: 'mobaxterm', labelKey: 'conn.extImport.source.mobaxterm' },
  { value: 'xshell', labelKey: 'conn.extImport.source.xshell' },
  { value: 'securecrt', labelKey: 'conn.extImport.source.securecrt' },
  { value: 'finalshell', labelKey: 'conn.extImport.source.finalshell' }
]
