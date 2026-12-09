import type * as React from 'react'
import { useState } from 'react'
import { useI18n } from '@/i18n'
import { Field, Modal } from '@/components/ui'
import { useBackupStore } from '@/stores/backupStore'
import { useSshSessions } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'

const DEFAULT_PATHS = '/etc/config\n/etc/network/interfaces\n/etc/hosts'

/** 新建备份弹层：选在线会话 + 命名 + 待采集路径（每行一个） */
export function CreateBackupModal(): React.JSX.Element {
  const { t } = useI18n()
  const open = useBackupStore((s) => s.createOpen)
  const sessions = useSshSessions()
  const connected = sessions.filter((s) => s.status === 'connected')

  const [sessionId, setSessionId] = useState('')
  const [name, setName] = useState('')
  const [paths, setPaths] = useState(DEFAULT_PATHS)
  const [saving, setSaving] = useState(false)

  const chosen = connected.find((s) => s.id === sessionId)

  const submit = async (): Promise<void> => {
    if (!sessionId) {
      useToastStore.getState().push({ kind: 'warning', title: t('panel.backup.pickSessionWarn') })
      return
    }
    setSaving(true)
    const ok = await useBackupStore
      .getState()
      .create(
        sessionId,
        name.trim() ||
          t('panel.backup.defaultName', {
            title: chosen?.title ?? t('panel.backup.defaultDeviceName')
          }),
        paths.split('\n')
      )
    setSaving(false)
    if (ok) {
      setName('')
      setPaths(DEFAULT_PATHS)
    }
  }

  return (
    <Modal
      open={open}
      title={t('panel.backup.modalTitle')}
      onClose={() => {
        // 采集期间不允许用 Esc/遮罩关掉弹层，否则「取消」按钮会失去落点
        if (!saving) useBackupStore.getState().setCreateOpen(false)
      }}
      footer={
        <>
          <button
            className="btn h-7 px-3 text-xs"
            onClick={() => {
              /*
               * 采集中这个按钮就是真正的「取消采集」；否则只是关闭弹层。
               * 取消后主进程会在下一个文件边界停下，create 返回 false 并弹提示。
               */
              if (saving) void window.api.backups.cancel(sessionId)
              else useBackupStore.getState().setCreateOpen(false)
            }}
          >
            {t('panel.backup.cancel')}
          </button>
          <button className="btn btn-primary h-7 px-3.5 text-xs" disabled={saving} onClick={() => void submit()}>
            {saving ? t('panel.backup.collecting') : t('panel.backup.startBackup')}
          </button>
        </>
      }
    >
      <div className="space-y-3.5">
        <Field label={t('panel.backup.fieldSession')}>
          <select className="input selectable" value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
            <option value="">{t('panel.backup.selectDevice')}</option>
            {connected.map((s) => (
              <option key={s.id} value={s.id}>
                {t('panel.backup.detailMeta', { name: s.title, host: s.target })}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('panel.backup.fieldName')}>
          <input
            className="input selectable"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={
              chosen
                ? t('panel.backup.defaultName', { title: chosen.title })
                : t('panel.backup.fieldNamePlaceholder')
            }
          />
        </Field>
        <Field
          label={t('panel.backup.fieldPaths')}
          hint={t('panel.backup.fieldPathsHint')}
        >
          <textarea
            className="textarea selectable min-h-[88px] font-mono text-2xs leading-relaxed"
            value={paths}
            onChange={(e) => setPaths(e.target.value)}
            placeholder={'/etc/config\n/etc/network/interfaces'}
          />
        </Field>
      </div>
    </Modal>
  )
}
