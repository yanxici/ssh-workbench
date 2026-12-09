import type * as React from 'react'
import { useEffect, useMemo, useState } from 'react'
import { Save, Trash2, Undo2 } from 'lucide-react'
import type { Connection, DeviceProfile } from '@shared/types'
import { useI18n } from '@/i18n'
import { formatTime } from '@/lib/utils'
import { ConfirmDialog } from '@/components/ui'
import { useProfileStore } from '@/stores/profileStore'
import { useConnectionStore } from '@/stores/connectionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { useCommandStore } from '@/stores/commandStore'
import { useDiagStore } from '@/stores/diagStore'
import { useToastStore } from '@/stores/toastStore'
import { toForm, toInput, type FormState } from './profileForm'
import { ProfileBasicInfo } from './ProfileBasicInfo'
import { ProfileLinkedConns } from './ProfileLinkedConns'
import { ProfileLinkedSummary } from './ProfileLinkedSummary'

/** 右侧详情 / 编辑：表单状态、保存、删除与跨面板跳转都收在这里 */
export function ProfileDetail({
  profile,
  onDone
}: {
  profile: DeviceProfile | null
  onDone: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const isNew = profile === null
  const connections = useConnectionStore((s) => s.connections)
  const reports = useDiagStore((s) => s.reports)
  const commands = useCommandStore((s) => s.commands)

  const [form, setForm] = useState<FormState>(() => toForm(profile))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState(false)

  useEffect(() => setForm(toForm(profile)), [profile])

  const dirty = useMemo(
    () => JSON.stringify(form) !== JSON.stringify(toForm(profile)),
    [form, profile]
  )

  const set = <K extends keyof FormState>(key: K, value: FormState[K]): void => {
    setForm((f) => ({ ...f, [key]: value }))
  }

  const toggleConnection = (id: string): void => {
    setForm((f) => ({
      ...f,
      connectionIds: f.connectionIds.includes(id)
        ? f.connectionIds.filter((x) => x !== id)
        : [...f.connectionIds, id]
    }))
  }

  const submit = async (): Promise<void> => {
    if (!form.customerName.trim()) return setError(t('panel.profiles.errCustomerName'))
    setSaving(true)
    setError(null)
    const saved = await useProfileStore.getState().save(toInput(form, profile?.id))
    setSaving(false)
    if (saved) onDone()
  }

  /* ---------- 关联信息 ---------- */

  const linkedConnections: Connection[] = connections.filter((c) =>
    form.connectionIds.includes(c.id)
  )
  const linkedNames = new Set(linkedConnections.map((c) => c.name))
  const linkedReports = reports.filter((r) => linkedNames.has(r.connectionName))
  const groupCommands = form.commandGroup.trim()
    ? commands.filter((c) => c.group === form.commandGroup.trim())
    : []

  const openSession = (c: Connection): void => {
    useSessionStore.getState().open({
      id: c.id,
      name: c.name,
      host: c.host,
      username: c.username,
      kind: c.kind,
      serial: c.serial
    })
    useProfileStore.setState({ panelOpen: false })
  }

  const openReport = async (id: string): Promise<void> => {
    useProfileStore.setState({ panelOpen: false })
    useDiagStore.setState({ panelOpen: true })
    await useDiagStore.getState().viewReport(id)
  }

  const filterCommands = (): void => {
    if (!form.commandGroup.trim()) return
    useCommandStore.getState().setKeyword(form.commandGroup.trim())
    // 命令栏常驻在窗口右侧，不再是活动栏里的一个视图：这里只要确保它展开，
    // 关键字已经写进 commandStore，CommandPanel 会自己筛。
    useLayoutStore.getState().setCommandRailVisible(true)
    useProfileStore.setState({ panelOpen: false })
    useToastStore.getState().push({
      kind: 'info',
      title: t('panel.profiles.filteredToast', { group: form.commandGroup.trim() })
    })
  }

  return (
    <div className="scroll-thin h-full overflow-y-auto p-4">
      <div className="mb-3 flex items-center gap-2">
        <span className="text-sm font-semibold text-ink">
          {isNew
            ? t('panel.profiles.newTitle')
            : form.customerName || t('panel.profiles.unnamed')}
        </span>
        {!isNew && (
          <span className="text-2xs text-ink-3">
            {t('panel.profiles.updatedAt', { time: formatTime(profile.updatedAt) })}
          </span>
        )}
        <span className="flex-1" />
        {dirty && (
          <>
            <button
              className="btn h-7 px-2.5 text-xs"
              onClick={() => {
                setForm(toForm(profile))
                setError(null)
              }}
            >
              <Undo2 size={12} />
              {t('panel.profiles.cancel')}
            </button>
            <button
              className="btn btn-primary h-7 px-3 text-xs"
              disabled={saving}
              onClick={() => void submit()}
            >
              <Save size={12} />
              {saving ? t('panel.profiles.saving') : t('panel.profiles.save')}
            </button>
          </>
        )}
        {!isNew && !dirty && (
          <button
            className="btn h-7 px-2.5 text-xs hover:text-danger"
            onClick={() => setPendingDelete(true)}
          >
            <Trash2 size={12} />
            {t('panel.profiles.deleteBtn')}
          </button>
        )}
      </div>

      {error && <div className="mb-2 text-2xs text-danger">{error}</div>}

      <div className="flex max-w-[760px] flex-col gap-5">
        <ProfileBasicInfo form={form} set={set} />
        <ProfileLinkedConns
          isNew={isNew}
          connections={connections}
          connectionIds={form.connectionIds}
          linkedConnections={linkedConnections}
          onToggle={toggleConnection}
          onOpenSession={openSession}
        />
        {!isNew && (
          <ProfileLinkedSummary
            linkedReports={linkedReports}
            commandGroup={form.commandGroup}
            groupCommandCount={groupCommands.length}
            onOpenReport={(id) => void openReport(id)}
            onFilterCommands={filterCommands}
          />
        )}
      </div>

      <ConfirmDialog
        open={pendingDelete}
        title={t('panel.profiles.deleteDialogTitle')}
        danger
        confirmText={t('panel.profiles.deleteConfirm')}
        message={
          <>
            {t('panel.profiles.deletePrefix')}
            <span className="font-medium text-ink">
              {t('panel.profiles.deleteQuoted', { name: profile?.customerName ?? '' })}
            </span>
            {t('panel.profiles.deleteSuffix')}
            <div className="mt-1 text-2xs text-ink-3">
              {t('panel.profiles.deleteNote')}
            </div>
          </>
        }
        onCancel={() => setPendingDelete(false)}
        onConfirm={() => {
          setPendingDelete(false)
          if (profile) void useProfileStore.getState().remove(profile.id)
        }}
      />
    </div>
  )
}
