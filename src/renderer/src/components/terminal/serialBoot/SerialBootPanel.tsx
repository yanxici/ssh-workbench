import type * as React from 'react'
import { AlertTriangle, Clock, Gauge, HardDriveDownload, Play, Send, Square, Zap } from 'lucide-react'
import { SERIAL_BAUD_PRESETS } from '@shared/serialBaud'
import type { SessionUi } from '@/stores/sessionStore'
import { isImeComposing } from '@/lib/ime'
import { cn, formatBytes } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { AUTOKEY_DELAY_MS, BURST_SHOTS, DEFAULT_FIRMWARE_HINT, type SerialBoot } from './useSerialBoot'

/** 刷机引导条展开后的内容：监视开关、串口参数、刷机三步、TFTP 服务与日志 */
export function SerialBootPanel({
  session,
  boot
}: {
  session: SessionUi
  boot: SerialBoot
}): React.JSX.Element {
  const { t } = useI18n()
  const {
    autoKey,
    setAutoKey,
    phase,
    remaining,
    firmware,
    baud,
    setBaud,
    pacing,
    server,
    logs,
    busy,
    timestampOn,
    toggleTimestamp,
    hitTotal,
    connected,
    sessionBaud,
    send,
    stopAutoKey,
    armAutoKey,
    applyBaud,
    fireBreak,
    pickFirmware,
    toggleServer,
    ipHint
  } = boot

  return (
    <div className="motion-reveal flex flex-col gap-2 px-3 pb-2.5">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className={cn(
            'flex h-6 items-center gap-1 rounded-sm border px-1.5 text-2xs transition-colors duration-fast',
            timestampOn
              ? 'border-accent/60 bg-accent/10 text-accent'
              : 'border-edge bg-raised text-ink-3 hover:text-ink-2'
          )}
          title={t('term.serial.timestampHint')}
          onClick={() => toggleTimestamp(session.id)}
        >
          <Clock size={11} />
          {t('term.serial.timestamp')}
        </button>
        <button
          type="button"
          className={cn(
            'flex h-6 items-center gap-1 rounded-sm border px-1.5 text-2xs transition-colors duration-fast',
            hitTotal > 0
              ? 'border-warning/60 bg-warning/10 text-warning'
              : 'border-edge bg-raised text-ink-3 hover:text-ink-2'
          )}
          title={t('term.serial.keywordHits', { count: hitTotal })}
          onClick={() => {
            window.dispatchEvent(
              new CustomEvent('portix:serial-keyword-search', {
                detail: { sessionId: session.id }
              })
            )
          }}
        >
          <AlertTriangle size={11} />
          {hitTotal}
        </button>
      </div>
      {/*
       * 串口参数：与刷机三步分开，因为「设备不吐字」和「刷机」是两件事。
       * 波特率错了的表现就是一片空白或满屏乱码 —— 这里能就地试另一个速率，
       * 不用断开重连；BREAK 用来打断已经在自动启动的板子。
       */}
      <div className="flex flex-wrap items-center gap-1.5">
        <Gauge size={11} className="text-ink-3" />
        <span className="text-2xs text-ink-2">{t('term.serial.baudLabel')}</span>
        <input
          type="number"
          className="input h-6 w-20 px-1 text-center font-mono text-2xs"
          value={baud}
          min={50}
          max={4000000}
          step={1}
          onChange={(e) => setBaud(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === 'Enter') void applyBaud()
          }}
          disabled={!connected || pacing}
          title={t('term.serial.baudInputTitle')}
        />
        <select
          className="input h-6 px-1 text-2xs"
          value=""
          onChange={(e) => {
            if (e.target.value) setBaud(e.target.value)
          }}
          disabled={!connected || pacing}
          title={t('term.serial.baudPresetTitle')}
        >
          <option value="">{t('term.serial.baudPresetPlaceholder')}</option>
          {SERIAL_BAUD_PRESETS.map((v) => (
            <option key={v} value={v}>
              {v}
            </option>
          ))}
        </select>
        <button
          className="btn h-6 px-2 text-2xs"
          onClick={() => void applyBaud()}
          disabled={!connected || pacing || String(sessionBaud ?? '') === baud}
          title={t('term.serial.baudApplyTitle')}
        >
          {pacing ? t('term.serial.switching') : t('term.serial.apply')}
        </button>
        <button
          className="btn ml-2 h-6 px-2 text-2xs"
          onClick={() => void fireBreak()}
          disabled={!connected}
          title={t('term.serial.breakTitle')}
        >
          <Zap size={10} />
          BREAK
        </button>
      </div>
      <div className="pl-5 text-3xs leading-relaxed text-ink-3">
        {t('term.serial.baudHelp')}
      </div>

      {
        /* 第一步：进 U-Boot 命令行 */
      }
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="w-4 text-2xs text-ink-3">1</span>
        <span className="text-2xs text-ink-2">{t('term.serial.step1Text')}</span>
        <code className="rounded bg-raised px-1 py-0.5 font-mono text-2xs text-accent">2</code>
        <label className="ml-1 flex items-center gap-1 text-2xs text-ink-3">
          <input
            type="checkbox"
            className="h-3 w-3 shrink-0 accent-accent"
            checked={autoKey}
            onChange={(e) => {
              setAutoKey(e.target.checked)
              if (!e.target.checked) stopAutoKey()
            }}
          />
          {t('term.serial.autoBurst')}
        </label>
        {phase !== 'idle' ? (
          <button className="btn h-6 px-2 text-2xs" onClick={stopAutoKey}>
            <Square size={10} />
            {phase === 'wait'
              ? t('term.serial.cancelWaitBurst', {
                  sec: (Math.ceil(remaining / 100) / 10).toFixed(1)
                })
              : t('term.serial.stopBurst')}
          </button>
        ) : (
          <button
            className="btn h-6 px-2 text-2xs"
            onClick={() => (autoKey ? armAutoKey() : send('2'))}
            disabled={!connected}
            title={
              autoKey
                ? t('term.serial.armBurstTitle', {
                    sec: AUTOKEY_DELAY_MS / 1000,
                    shots: BURST_SHOTS
                  })
                : t('term.serial.send2Title')
            }
          >
            <Play size={10} />
            {autoKey ? t('term.serial.armBurstBtn') : t('term.serial.send2Btn')}
          </button>
        )}
      </div>

      <div className="pl-5 text-3xs leading-relaxed text-ink-3">
        {t('term.serial.step1Help')}
      </div>

      {
        /* 第二步：Y（不带回车） */
      }
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="w-4 text-2xs text-ink-3">2</span>
        <span className="text-2xs text-ink-2">{t('term.serial.step2Text')}</span>
        <code className="rounded bg-raised px-1 py-0.5 font-mono text-2xs text-accent">Y</code>
        <span className="text-2xs text-ink-3">{t('term.serial.noEnter')}</span>
        <button
          className="btn h-6 px-2 text-2xs"
          onClick={() => send('Y')}
          disabled={!connected}
        >
          <Send size={10} />
          {t('term.serial.sendY')}
        </button>
      </div>

      {
        /* 第三步：两次回车 + 固件名 */
      }
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="w-4 text-2xs text-ink-3">3</span>
        <span className="text-2xs text-ink-2">{t('term.serial.step3Text')}</span>
        <button className="btn h-6 px-2 text-2xs" onClick={() => send('\r')} disabled={!connected}>
          {t('term.serial.enter')}
        </button>
        <button
          className="btn h-6 px-2 text-2xs"
          onClick={() => send(`${server?.file ?? DEFAULT_FIRMWARE_HINT}\r`)}
          disabled={!connected}
          title={t('term.serial.sendFirmwareTitle')}
        >
          {t('term.serial.sendFirmwareBtn')}
        </button>
        <span className="font-mono text-2xs text-ink-3">
          {server?.file ?? DEFAULT_FIRMWARE_HINT}
        </span>
      </div>

      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 border-t border-edge/60 pt-2">
        <span className="text-2xs text-ink-2">{t('term.serial.tftpServer')}</span>
        <button className="btn h-6 px-2 text-2xs" onClick={() => void pickFirmware()}>
          <HardDriveDownload size={10} />
          {firmware ? t('term.serial.changeFirmware') : t('term.serial.chooseFirmware')}
        </button>
        <button
          className={cn('btn h-6 px-2 text-2xs', server?.running && 'text-danger')}
          onClick={() => void toggleServer()}
          disabled={busy}
        >
          {server?.running ? t('term.serial.stop') : t('term.serial.start')}
        </button>
        {firmware && (
          <span className="selectable font-mono text-2xs text-ink-3" title={firmware.path}>
            {firmware.name} · {formatBytes(firmware.size)}
          </span>
        )}
        {server?.running && (
          <span className="selectable text-2xs text-ink-3">
            {t('term.serial.localIp')}{' '}
            <span className="font-mono text-accent">{ipHint}</span>
          </span>
        )}
      </div>

      {server?.running && (
        <div className="text-3xs leading-relaxed text-ink-3">
          {t('term.serial.tftpHelp')}
        </div>
      )}

      {
        /* 最近几条日志：现场排错就看这里 */
      }
      {logs.length > 0 && (
        <div className="scroll-thin max-h-20 overflow-y-auto rounded border border-edge bg-app px-2 py-1">
          {logs.slice(-6).map((line, i) => (
            <div
              key={`${line.at}-${i}`}
              className={cn(
                'whitespace-pre-wrap break-all font-mono text-2xs leading-relaxed',
                line.level === 'error' ? 'text-danger' : 'text-ink-3'
              )}
            >
              {line.message}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
