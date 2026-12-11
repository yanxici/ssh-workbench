import type * as React from 'react'
import { useState } from 'react'
import { Play, Timer, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { ConfirmDialog } from '@/components/ui'
import { shellQuote } from '@/lib/remotePath'
import { expandFilePlaceholder, useFirmwareStore } from '@/stores/firmwareStore'
import { StepCard } from './StepCard'

/** ④ 执行升级：命令可编辑 + 常用模板 + 超时 + 实时输出与结果 */
export function StepUpgrade(): React.JSX.Element {
  const { t } = useI18n()
  const uploadedPath = useFirmwareStore((s) => s.uploadedPath)
  const command = useFirmwareStore((s) => s.upgradeCommand)
  const timeoutMs = useFirmwareStore((s) => s.upgradeTimeoutMs)
  const upgrading = useFirmwareStore((s) => s.upgrading)
  const log = useFirmwareStore((s) => s.upgradeLog)
  const result = useFirmwareStore((s) => s.upgradeResult)
  const [confirming, setConfirming] = useState(false)

  return (
    <StepCard
      index={4}
      title={t('panel.firmware.step4Title')}
      hint={t('panel.firmware.step4Hint')}
      status={result ? (result.status === 'done' && result.exitCode === 0 ? 'done' : 'warn') : upgrading ? 'doing' : 'todo'}
    >
      <textarea
        className="textarea selectable min-h-[56px] font-mono text-2xs leading-relaxed"
        placeholder={t('panel.firmware.cmdPlaceholder')}
        value={command}
        onChange={(e) => useFirmwareStore.getState().setUpgradeCommand(e.target.value)}
      />
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        <button
          className="btn h-6 px-2 text-2xs"
          disabled={!uploadedPath}
          onClick={() => {
            if (!uploadedPath) return
            const base = command.trim()
            useFirmwareStore
              .getState()
              .setUpgradeCommand(base ? `${base} ${shellQuote(uploadedPath)}` : shellQuote(uploadedPath))
          }}
        >
          {t('panel.firmware.insertFilePath')}
        </button>
        <button
          className="btn h-6 px-2 text-2xs"
          disabled={!uploadedPath}
          onClick={() =>
            uploadedPath &&
            useFirmwareStore.getState().setUpgradeCommand(`sysupgrade -n ${shellQuote(uploadedPath)}`)
          }
        >
          {t('panel.firmware.tplSysupgrade')}
        </button>
        <button
          className="btn h-6 px-2 text-2xs"
          disabled={!uploadedPath}
          onClick={() =>
            uploadedPath && useFirmwareStore.getState().setUpgradeCommand(`fwupdate ${shellQuote(uploadedPath)}`)
          }
        >
          {t('panel.firmware.tplFwupdate')}
        </button>

        <span className="flex-1" />
        <label className="flex items-center gap-1 text-2xs text-ink-3">
          <Timer size={11} className="shrink-0" />
          {t('panel.firmware.timeout')}
          <input
            className="input h-6 w-[72px] font-mono"
            value={String(Math.round(timeoutMs / 1000))}
            onChange={(e) =>
              useFirmwareStore
                .getState()
                .setUpgradeTimeoutMs(Number(e.target.value.replace(/[^\d]/g, '')) * 1000 || 0)
            }
          />
          {t('panel.firmware.seconds')}
        </label>
        {upgrading ? (
          <button className="btn h-7 px-3 text-xs" onClick={() => void useFirmwareStore.getState().cancelUpgrade()}>
            <X size={12} />
            {t('panel.firmware.cancel')}
          </button>
        ) : (
          <button
            className="btn btn-primary h-7 px-3.5 text-xs"
            disabled={!uploadedPath || !command.trim()}
            onClick={() => setConfirming(true)}
          >
            <Play size={12} />
            {t('panel.firmware.runUpgrade')}
          </button>
        )}
      </div>

      {(log || upgrading) && (
        <pre className="scroll-thin mt-2 max-h-[280px] overflow-auto whitespace-pre-wrap wrap-break-word rounded-md border border-edge bg-app px-2.5 py-2 font-mono text-3xs leading-relaxed text-ink-2">
          {log || t('panel.firmware.waitingOutput')}
        </pre>
      )}

      {result && (
        <div
          className={cn(
            'mt-2 text-2xs',
            result.status === 'done' && result.exitCode === 0 ? 'text-success' : 'text-warning'
          )}
        >
          {result.status === 'done' && result.exitCode === 0 && t('panel.firmware.upgradeOk')}
          {result.status === 'done' &&
            result.exitCode !== 0 &&
            result.exitCode !== null &&
            t('panel.firmware.upgradeExit', { code: result.exitCode })}
          {result.exitCode === null &&
            result.status === 'done' &&
            t('panel.firmware.upgradeDisconnected')}
          {result.status === 'timeout' &&
            t('panel.firmware.upgradeTimeout', { seconds: Math.round(result.durationMs / 1000) })}
          {result.status === 'cancelled' && t('panel.firmware.upgradeCancelled')}
          {result.status === 'error' &&
            t('panel.firmware.upgradeError', {
              error: result.error ?? t('panel.firmware.unknownReason')
            })}
          {result.error && result.status === 'done' && result.exitCode !== 0 && (
            <div className="mt-0.5 font-mono text-3xs text-ink-3">{result.error}</div>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirming}
        title={t('panel.firmware.confirmUpgradeTitle')}
        danger
        confirmText={t('panel.firmware.confirmUpgradeBtn')}
        message={
          <>
            {t('panel.firmware.confirmWillRun')}
            <div className="mt-2 selectable break-all rounded-sm border border-edge bg-app px-2 py-1.5 font-mono text-2xs text-ink-2">
              {/*
               * Must show the command that will really run: with the placeholder
               * unexpanded the user would be confirming a fake {{file}} command.
               */}
              {expandFilePlaceholder(command, uploadedPath)}
            </div>
            <div className="mt-2 text-2xs text-danger">
              {t('panel.firmware.confirmDangerHint')}
            </div>
          </>
        }
        onCancel={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false)
          void useFirmwareStore.getState().startUpgrade()
        }}
      />
    </StepCard>
  )
}
