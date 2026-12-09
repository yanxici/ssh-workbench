import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { SERIAL_BAUD_PRESETS } from '@shared/serialBaud'
import type { SessionUi } from '@/stores/sessionStore'
import { useSessionStore } from '@/stores/sessionStore'
import type { DomRef } from '@/lib/domRef'
import { call } from '@/lib/ipc'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { Sep } from './statusMeta'

export interface BaudMenu {
  baudOpen: boolean
  setBaudOpen: (next: boolean | ((v: boolean) => boolean)) => void
  baudRef: DomRef<HTMLDivElement>
}

/**
 * 波特率下拉的开合状态与外部点击/Esc 关闭。
 *
 * 由 StatusBar 持有（不放进 SerialSegment）：串口段只在串口会话时挂载，
 * 状态留在常驻的状态栏里，切走再切回时与拆分前表现一致。
 */
export function useBaudMenu(): BaudMenu {
  const [baudOpen, setBaudOpen] = useState(false)
  const baudRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!baudOpen) return
    const onDown = (e: MouseEvent): void => {
      if (!baudRef.current?.contains(e.target as Node)) setBaudOpen(false)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setBaudOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [baudOpen])

  return { baudOpen, setBaudOpen, baudRef }
}

/** 状态栏右侧的串口段：SERIAL 徽标 · 波特率（可切换）· 帧格式 · 字符集 · 换行 · 尺寸 */
export function SerialSegment({
  session,
  connected,
  menu
}: {
  session: SessionUi
  connected: boolean
  menu: BaudMenu
}): React.JSX.Element {
  const { t } = useI18n()
  const applySerialBaud = useSessionStore((s) => s.applySerialBaud)
  const { baudOpen, setBaudOpen, baudRef } = menu

  const serialCfg = session.kind === 'serial' ? session.serialConfig : undefined
  const serialFrame = serialCfg
    ? `${serialCfg.baudRate ?? 115200} ${serialCfg.dataBits ?? 8}${(serialCfg.parity ?? 'none')[0].toUpperCase()}${serialCfg.stopBits ?? 1}`
    : null

  const switchBaud = async (baud: number): Promise<void> => {
    if (!connected || baud === serialCfg?.baudRate) {
      setBaudOpen(false)
      return
    }
    const applied = await call(window.api.session.setBaud(session.id, baud), {
      errorTitle: t('term.serial.setBaudFailed')
    })
    if (applied === null) return
    applySerialBaud(session.id, applied)
    setBaudOpen(false)
  }

  return (
    <>
      <span className="rounded bg-chrome px-1.5 py-px font-mono text-3xs font-medium text-ink-2">
        SERIAL
      </span>
      {serialFrame && (
        <>
          <Sep />
          <div ref={baudRef} className="relative">
            <button
              type="button"
              className="rounded-sm px-1 font-mono tabular-nums text-ink-2 transition-colors duration-150 hover:bg-hover hover:text-ink"
              title={t('common.status.switchBaud')}
              aria-haspopup="menu"
              aria-expanded={baudOpen}
              onClick={() => setBaudOpen((v) => !v)}
            >
              {serialCfg?.baudRate ?? 115200}
            </button>
            {baudOpen && (
              <div
                role="menu"
                className="absolute bottom-full right-0 z-50 mb-1 max-h-64 w-32 overflow-auto rounded-md border border-edge bg-panel p-1 shadow-pop"
              >
                {SERIAL_BAUD_PRESETS.map((baud) => (
                  <button
                    key={baud}
                    type="button"
                    role="menuitem"
                    disabled={!connected}
                    className={cn(
                      'flex h-6 w-full min-w-0 items-center justify-between rounded-sm px-2 text-left font-mono text-2xs tabular-nums transition-colors duration-150',
                      baud === (serialCfg?.baudRate ?? 115200)
                        ? 'bg-accent/15 text-accent'
                        : 'text-ink-2 hover:bg-hover',
                      !connected && 'cursor-not-allowed opacity-50'
                    )}
                    onClick={() => void switchBaud(baud)}
                  >
                    <span className="truncate">{baud}</span>
                    {baud === (serialCfg?.baudRate ?? 115200) && <Check size={10} />}
                  </button>
                ))}
              </div>
            )}
          </div>
          <span className="font-mono">
            {(serialCfg?.dataBits ?? 8)}
            {(serialCfg?.parity ?? 'none')[0].toUpperCase()}
            {(serialCfg?.stopBits ?? 1)}
          </span>
        </>
      )}
      <Sep />
      <span className="font-mono">{(serialCfg?.charset ?? 'utf-8').toUpperCase()}</span>
      <Sep />
      <span className="font-mono">{(serialCfg?.newline ?? 'cr').toUpperCase()}</span>
      <Sep />
      <span className="font-mono tabular-nums">
        {session.cols}×{session.rows}
      </span>
    </>
  )
}
