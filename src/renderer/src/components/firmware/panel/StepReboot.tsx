import type * as React from 'react'
import { useState } from 'react'
import { Loader2, RotateCcw, ShieldCheck, Timer } from 'lucide-react'
import { useI18n } from '@/i18n'
import { ConfirmDialog } from '@/components/ui'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useSshSessions } from '@/stores/sessionStore'
import { StepCard } from './StepCard'

/** ⑤ 重启与等待上线：重启命令 + 端口探测 + 抓取启动日志 */
export function StepReboot(): React.JSX.Element {
  const { t } = useI18n()
  const rebootCommand = useFirmwareStore((s) => s.rebootCommand)
  const rebooting = useFirmwareStore((s) => s.rebooting)
  const waitPort = useFirmwareStore((s) => s.waitPort)
  const wait = useFirmwareStore((s) => s.wait)
  const bootLoading = useFirmwareStore((s) => s.bootLoading)
  const bootLog = useFirmwareStore((s) => s.bootLog)
  const [confirming, setConfirming] = useState(false)

  const sessions = useSshSessions()
  const hasOnline = sessions.some((s) => s.status === 'connected')

  return (
    <StepCard
      index={5}
      title={t('panel.firmware.step5Title')}
      hint={t('panel.firmware.step5Hint')}
      status={bootLog ? 'done' : wait.online ? 'doing' : 'todo'}
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="input h-7 w-[140px] font-mono"
          value={rebootCommand}
          onChange={(e) => useFirmwareStore.getState().setRebootCommand(e.target.value)}
        />
        <button
          className="btn h-7 px-3 text-xs"
          disabled={rebooting}
          onClick={() => setConfirming(true)}
        >
          <RotateCcw size={12} />
          {t('panel.firmware.rebootBtn')}
        </button>

        <span className="mx-1 h-4 w-px bg-edge-soft" />

        <span className="text-2xs text-ink-3">{t('panel.firmware.waitPort')}</span>
        <input
          className="input h-7 w-[64px] font-mono"
          value={String(waitPort)}
          onChange={(e) =>
            useFirmwareStore.getState().setWaitPort(Number(e.target.value.replace(/[^\d]/g, '')) || 22)
          }
        />
        {wait.waiting ? (
          <button className="btn h-7 px-3 text-xs" onClick={() => useFirmwareStore.getState().stopWaitOnline()}>
            {t('panel.firmware.stopWait', { attempts: wait.attempts })}
          </button>
        ) : (
          <button className="btn h-7 px-3 text-xs" onClick={() => void useFirmwareStore.getState().startWaitOnline()}>
            <Timer size={12} />
            {t('panel.firmware.startWait')}
          </button>
        )}
        {wait.online && (
          <span className="text-2xs text-success">
            {t('panel.firmware.online')}
            {wait.lastLatency !== undefined
              ? t('panel.firmware.onlineLatency', { ms: wait.lastLatency })
              : ''}
          </span>
        )}

        <span className="flex-1" />
        <button
          className="btn h-7 px-3 text-xs"
          disabled={bootLoading}
          title={
            hasOnline ? t('panel.firmware.fetchBootOnline') : t('panel.firmware.fetchBootOffline')
          }
          onClick={() => void useFirmwareStore.getState().fetchBootLog()}
        >
          {bootLoading ? <Loader2 size={12} className="animate-spin" /> : <ShieldCheck size={12} />}
          {t('panel.firmware.fetchBootBtn')}
        </button>
      </div>

      {!hasOnline && (
        <div className="mt-2 text-2xs leading-relaxed text-ink-3">
          {t('panel.firmware.reconnectHint')}
        </div>
      )}

      {bootLog && (
        <pre className="scroll-thin mt-2 max-h-[300px] overflow-auto whitespace-pre-wrap wrap-break-word rounded-md border border-edge bg-app px-2.5 py-2 font-mono text-3xs leading-relaxed text-ink-2">
          {bootLog}
        </pre>
      )}

      <ConfirmDialog
        open={confirming}
        title={t('panel.firmware.confirmRebootTitle')}
        danger
        confirmText={t('panel.firmware.confirmRebootBtn')}
        message={
          <>
            {t('panel.firmware.confirmWillRun')}
            <span className="ml-1 font-mono text-2xs text-ink-2">{rebootCommand || 'reboot'}</span>
            <div className="mt-2 text-2xs text-ink-3">{t('panel.firmware.confirmRebootHint')}</div>
          </>
        }
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false)
          void useFirmwareStore.getState().reboot()
        }}
      />
    </StepCard>
  )
}
