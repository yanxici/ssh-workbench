import { useCallback, useEffect, useRef, useState } from 'react'
import type { SessionUi } from '@/stores/sessionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useTftpStore } from '@/stores/tftpStore'
import { useToastStore } from '@/stores/toastStore'
import { SERIAL_ALERT_KEYWORDS, useSerialMonitorStore } from '@/stores/serialMonitorStore'
import { call } from '@/lib/ipc'
import { useI18n } from '@/i18n'

/**
 * 倒计时总时长。
 *
 * U-Boot 的窗口是「上电后 2 秒」，而这里的计时起点是**点按钮那一刻**，
 * 不是上电那一刻 —— 中间还隔着人去拨电源开关的动作。所以不能按 2 秒设，
 * 否则人还没摸到开关，`2` 就已经发完了。6 秒是「够拨开关、又不至于忘掉」的量。
 */
export const AUTOKEY_DELAY_MS = 6000
/** 倒计时结束后每 250ms 补一发，持续 4 秒 —— 见 armAutoKey 的注释 */
const BURST_INTERVAL_MS = 250
export const BURST_SHOTS = 16
export const DEFAULT_FIRMWARE_HINT = 'openwrt-21.02.2-7628n-PgwayCount.bin'

export type SerialBoot = ReturnType<typeof useSerialBoot>

/**
 * 刷机引导条的全部状态与动作：折叠开关、自动连发、波特率、BREAK、固件与 TFTP 服务。
 * 视图拆在 SerialBootBar（折叠头）与 SerialBootPanel（展开内容）。
 */
export function useSerialBoot(session: SessionUi) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const [autoKey, setAutoKey] = useState(false)
  const [phase, setPhase] = useState<'idle' | 'wait' | 'burst'>('idle')
  const [remaining, setRemaining] = useState(0)
  const [firmware, setFirmware] = useState<{ path: string; name: string; size: number } | null>(null)
  const [baud, setBaud] = useState<string>('')
  const [pacing, setPacing] = useState(false)
  const tickRef = useRef<number | null>(null)
  const burstRef = useRef<number | null>(null)
  const applySerialBaud = useSessionStore((s) => s.applySerialBaud)

  const server = useTftpStore((s) => s.server)
  const logs = useTftpStore((s) => s.logs)
  const busy = useTftpStore((s) => s.busy)
  const refresh = useTftpStore((s) => s.refresh)
  const startServer = useTftpStore((s) => s.start)
  const stopServer = useTftpStore((s) => s.stop)
  const push = useToastStore((s) => s.push)
  const timestampOn = useSerialMonitorStore((s) => s.timestampById[session.id] === true)
  const hits = useSerialMonitorStore((s) => s.hitsById[session.id])
  const toggleTimestamp = useSerialMonitorStore((s) => s.toggleTimestamp)
  const hitTotal = hits ? SERIAL_ALERT_KEYWORDS.reduce((sum, k) => sum + (hits[k] ?? 0), 0) : 0

  const connected = session.status === 'connected'
  // 连发期间可能断线；用 ref 让定时器回调看到最新状态，断线就收手，而不是刷一屏 toast
  const connectedRef = useRef(connected)
  connectedRef.current = connected

  useEffect(() => {
    if (open) void refresh()
  }, [open, refresh])

  // 当前速率跟着会话走：主进程是权威（拔插恢复、别人改了连接都可能变），
  // 这里只做镜像。用字符串存是因为输入框允许「正在输入的中间态」（如空串）。
  const sessionBaud = session.serialConfig?.baudRate
  useEffect(() => {
    if (sessionBaud !== undefined) setBaud(String(sessionBaud))
  }, [sessionBaud])

  // 组件卸载 / 换会话时清掉所有定时器，避免把字符打到已关闭的会话上
  useEffect(() => {
    return () => {
      if (tickRef.current !== null) window.clearInterval(tickRef.current)
      if (burstRef.current !== null) window.clearInterval(burstRef.current)
    }
  }, [])

  const send = useCallback(
    (text: string): void => {
      if (!connected) {
        push({
          kind: 'error',
          title: t('term.serial.notConnected'),
          detail: t('term.serial.waitConnectSend')
        })
        return
      }
      void window.api.session.write(session.id, text)
    },
    [connected, push, session.id, t]
  )

  const stopAutoKey = useCallback((): void => {
    if (tickRef.current !== null) window.clearInterval(tickRef.current)
    if (burstRef.current !== null) window.clearInterval(burstRef.current)
    tickRef.current = null
    burstRef.current = null
    setPhase('idle')
    setRemaining(0)
  }, [])

  /**
   * 倒计时 → 连发。
   *
   * 只发一次 `2` 是不够的：U-Boot 的窗口只有 2 秒，而人对「拨开关」这个动作
   * 的反应误差远大于 2 秒。发一次等于赌自己恰好卡在窗口里。改成连发 ——
   * 倒计时结束后每 250ms 发一个 `2`，持续 4 秒，16 次里只要有一次落进窗口
   * 就进命令行；进了命令行之后多余的 `2` 只是回显，按一次回车就清干净。
   */
  const armAutoKey = useCallback((): void => {
    if (tickRef.current !== null) window.clearInterval(tickRef.current)
    if (burstRef.current !== null) window.clearInterval(burstRef.current)
    const burst = (): void => {
      if (burstRef.current !== null) window.clearInterval(burstRef.current)
      burstRef.current = null
      setPhase('idle')
    }
    let left = AUTOKEY_DELAY_MS
    setPhase('wait')
    setRemaining(left)
    tickRef.current = window.setInterval(() => {
      left -= 100
      if (left > 0) {
        setRemaining(left)
        return
      }
      if (tickRef.current !== null) window.clearInterval(tickRef.current)
      tickRef.current = null
      if (!connectedRef.current) {
        setPhase('idle')
        setRemaining(0)
        return
      }
      setPhase('burst')
      send('2')
      let shots = 1
      burstRef.current = window.setInterval(() => {
        shots += 1
        // 中途断线就停：继续发只会堆一屏「串口未连接」的提示
        if (shots > BURST_SHOTS || !connectedRef.current) {
          burst()
          return
        }
        send('2')
      }, BURST_INTERVAL_MS)
    }, 100)
  }, [send])

  /**
   * 应用波特率。
   *
   * 成功后只有两件事要跟着变：本组件的输入框（用主进程返回的真实生效值回填，
   * 不是用户填的那个）与会话 store 里的 target（标签栏 / 状态栏都读它）。
   * 切换失败不改任何显示 —— 显示成新值而驱动还在旧速率上，比不切更坑。
   */
  const applyBaud = useCallback(async (): Promise<void> => {
    if (!connected) {
      push({
        kind: 'error',
        title: t('term.serial.notConnected'),
        detail: t('term.serial.waitConnectBaud')
      })
      return
    }
    const next = Number(baud)
    if (!Number.isInteger(next) || next <= 0) {
      push({
        kind: 'error',
        title: t('term.serial.invalidBaud'),
        detail: t('term.serial.invalidBaudHint')
      })
      return
    }
    if (next === sessionBaud) return
    setPacing(true)
    try {
      const applied = await call(window.api.session.setBaud(session.id, next), {
        errorTitle: t('term.serial.setBaudFailed')
      })
      if (applied === null) return
      setBaud(String(applied))
      applySerialBaud(session.id, applied)
      push({
        kind: 'success',
        title: t('term.serial.baudApplied', { baud: applied }),
        detail: t('term.serial.baudAppliedDetail')
      })
    } finally {
      setPacing(false)
    }
  }, [applySerialBaud, baud, connected, push, session.id, sessionBaud, t])

  /**
   * 发 BREAK。
   *
   * 不提示「成功」：BREAK 的价值在于对端有没有反应（有没有掉进 U-Boot、
   * 有没有进维护模式），本地成功只代表线被拉低过头，说明不了任何事。
   * 反倒是失败要提示 —— 那多半是驱动不支持或端口已断。
   */
  const fireBreak = useCallback(async (): Promise<void> => {
    if (!connected) {
      push({
        kind: 'error',
        title: t('term.serial.notConnected'),
        detail: t('term.serial.waitConnectBreak')
      })
      return
    }
    await call(window.api.session.break(session.id), { errorTitle: t('term.serial.breakFailed') })
  }, [connected, push, session.id, t])

  const pickFirmware = useCallback(async (): Promise<void> => {
    const picked = await call(window.api.firmware.pickFile(), {
      errorTitle: t('term.serial.pickFirmwareFailed')
    })
    if (!picked || picked.canceled || !picked.file) return
    setFirmware(picked.file)
  }, [t])

  const toggleServer = useCallback(async (): Promise<void> => {
    if (server?.running) {
      await stopServer()
      return
    }
    if (!firmware) {
      push({
        kind: 'error',
        title: t('term.serial.pickFirmwareFirst'),
        detail: t('term.serial.tftpSingleFile')
      })
      return
    }
    await startServer(firmware.path, undefined, session.id)
  }, [firmware, push, server?.running, session.id, startServer, stopServer, t])

  const ipHint = server?.addresses?.[0] ?? t('term.serial.noNic')

  return {
    open,
    setOpen,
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
  }
}
