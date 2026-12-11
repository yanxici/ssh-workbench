import type * as React from 'react'
import { useMemo, useState } from 'react'
import { AlertTriangle, FileDown, Loader2 } from 'lucide-react'
import { groupConnections, useConnectionStore } from '@/stores/connectionStore'
import { DEFAULT_GROUP } from '@/stores/connection/groupPrefs'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import { Field, Modal, Toggle } from '@/components/ui'
import { useI18n } from '@/i18n'

/* ------------------------------------------------------------------ *
 *  导出
 * ------------------------------------------------------------------ */

export function ExportDialog({ onClose }: { onClose: () => void }): React.JSX.Element {
  const { t } = useI18n()
  const connections = useConnectionStore((s) => s.connections)
  // 空分组也要能选：用户可能刚建好分组就想把别的组导进去
  const savedGroups = useSettingsStore((s) => s.settings.connectionGroups)
  const savedOrder = useSettingsStore((s) => s.settings.connectionGroupOrder)
  const groups = useMemo(
    () => groupConnections(connections, '', savedGroups ?? [], savedOrder ?? []),
    [connections, savedGroups, savedOrder]
  )

  const [selected, setSelected] = useState<Set<string>>(() => new Set(groups.map((g) => g.group)))
  const [includeSecrets, setIncludeSecrets] = useState(true)
  const [usePass, setUsePass] = useState(false)
  const [pass, setPass] = useState('')
  const [pass2, setPass2] = useState('')
  const [busy, setBusy] = useState(false)

  const count = groups.filter((g) => selected.has(g.group)).reduce((n, g) => n + g.items.length, 0)
  const allSelected = selected.size === groups.length

  const toggle = (g: string): void =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(g)) next.delete(g)
      else next.add(g)
      return next
    })

  const error = ((): string | null => {
    if (count === 0) return t('conn.ui.export.errSelectGroup')
    if (usePass && pass.length < 4) return t('conn.ui.export.errPassLength')
    if (usePass && pass !== pass2) return t('conn.ui.export.errPassMismatch')
    return null
  })()

  const submit = async (): Promise<void> => {
    if (error) return
    setBusy(true)
    const res = await call(
      window.api.conn.exportToFile({
        groups: allSelected ? undefined : [...selected],
        includeSecrets,
        passphrase: usePass ? pass : undefined
      }),
      { errorTitle: t('conn.ui.export.failed') }
    )
    setBusy(false)
    if (!res || res.canceled) return

    const warns: string[] = []
    if (res.noPassword > 0) warns.push(t('conn.ui.export.warnNoPassword', { count: res.noPassword }))
    if (res.missingKeys > 0) warns.push(t('conn.ui.export.warnMissingKeys', { count: res.missingKeys }))
    if (res.droppedJumps > 0) warns.push(t('conn.ui.export.warnDroppedJumps', { count: res.droppedJumps }))
    useToastStore.getState().push({
      kind: warns.length > 0 ? 'warning' : 'success',
      title: t('conn.ui.export.done', {
        count: res.count,
        keySuffix: includeSecrets ? t('conn.ui.export.doneKeySuffix', { count: res.keyCount }) : ''
      }),
      detail: [res.path, ...warns].join(t('conn.ui.listSep'))
    })
    onClose()
  }

  return (
    <Modal
      open
      title={t('conn.ui.export.title')}
      onClose={onClose}
      width="max-w-lg"
      footer={
        <>
          {error && <span className="mr-auto text-2xs text-warning">{error}</span>}
          <button className="btn" onClick={onClose}>
            {t('conn.ui.cancel')}
          </button>
          <button className="btn btn-primary" disabled={busy || Boolean(error)} onClick={() => void submit()}>
            {busy ? <Loader2 size={13} className="animate-spin" /> : <FileDown size={13} />}
            {t('conn.ui.export.submit', { count })}
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <Field label={t('conn.ui.export.scope')} hint={t('conn.ui.export.scopeHint', { count: groups.length })}>
          <div className="mb-1.5 flex gap-3 text-2xs">
            <button
              className="text-accent hover:underline"
              onClick={() => setSelected(new Set(groups.map((g) => g.group)))}
            >
              {t('conn.ui.selectAll')}
            </button>
            <button className="text-accent hover:underline" onClick={() => setSelected(new Set())}>
              {t('conn.ui.selectNone')}
            </button>
          </div>
          <div className="scroll-thin max-h-48 overflow-y-auto rounded-md border border-edge-soft bg-app p-1.5">
            {groups.map((g) => (
              <label
                key={g.group}
                className="flex cursor-pointer items-center gap-2 rounded-sm px-1.5 py-1 text-xs text-ink-2 hover:bg-hover/60"
              >
                <input
                  type="checkbox"
                  className="h-3.5 w-3.5 shrink-0 accent-accent"
                  checked={selected.has(g.group)}
                  onChange={() => toggle(g.group)}
                />
                <span className="min-w-0 flex-1 truncate">
                  {g.group === DEFAULT_GROUP ? t('conn.ui.defaultGroup') : g.group}
                </span>
                <span className="text-2xs text-ink-3">{g.items.length}</span>
              </label>
            ))}
          </div>
        </Field>

        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="text-xs text-ink">{t('conn.ui.export.includeSecrets')}</div>
            <div className="mt-0.5 text-2xs leading-relaxed text-ink-3">
              {t('conn.ui.export.includeSecretsHint')}
            </div>
          </div>
          <Toggle checked={includeSecrets} onChange={setIncludeSecrets} />
        </div>

        <div>
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-xs text-ink">{t('conn.ui.export.usePass')}</div>
              <div className="mt-0.5 text-2xs leading-relaxed text-ink-3">
                {t('conn.ui.export.usePassHint')}
              </div>
            </div>
            <Toggle checked={usePass} onChange={setUsePass} />
          </div>
          {usePass && (
            <div className="mt-2 grid grid-cols-2 gap-2">
              <input
                className="input selectable"
                type="password"
                placeholder={t('conn.ui.export.passPlaceholder')}
                value={pass}
                onChange={(e) => setPass(e.target.value)}
                autoFocus
              />
              <input
                className="input selectable"
                type="password"
                placeholder={t('conn.ui.export.passConfirmPlaceholder')}
                value={pass2}
                onChange={(e) => setPass2(e.target.value)}
              />
            </div>
          )}
        </div>

        {includeSecrets && !usePass && (
          <div className="flex gap-2 rounded-md border border-warning/30 bg-warning/5 px-3 py-2 text-2xs leading-relaxed text-warning">
            <AlertTriangle size={13} className="mt-px shrink-0" />
            {t('conn.ui.export.plaintextWarning')}
          </div>
        )}
      </div>
    </Modal>
  )
}
