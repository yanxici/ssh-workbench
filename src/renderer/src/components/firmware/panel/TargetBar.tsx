import type * as React from 'react'
import { useI18n } from '@/i18n'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useSshSessions } from '@/stores/sessionStore'

/** 目标设备选择条 */
export function TargetBar(): React.JSX.Element {
  const { t } = useI18n()
  // 固件升级靠 SFTP 传包 + 远端命令，串口会话在这里选了也只会报「仅支持 SSH」
  const sessions = useSshSessions()
  const sessionId = useFirmwareStore((s) => s.sessionId)
  const connected = sessions.filter((s) => s.status === 'connected')

  return (
    <div className="flex items-center gap-2 rounded-lg border border-edge-soft bg-panel px-3 py-2">
      <span className="text-2xs text-ink-3">{t('panel.firmware.targetDevice')}</span>
      <select
        className="input h-7 w-[280px]"
        value={sessionId ?? ''}
        onChange={(e) => useFirmwareStore.getState().setSessionId(e.target.value)}
      >
        <option value="">{t('panel.firmware.selectDevice')}</option>
        {connected.map((s) => (
          <option key={s.id} value={s.id}>
            {t('panel.firmware.sessionOption', { title: s.title, target: s.target })}
          </option>
        ))}
      </select>
      {connected.length === 0 && (
        <span className="text-2xs text-warning">{t('panel.firmware.noOnlineSession')}</span>
      )}
      <span className="flex-1" />
      <span className="text-3xs leading-relaxed text-ink-3">
        {t('panel.firmware.diagTip')}
      </span>
    </div>
  )
}
