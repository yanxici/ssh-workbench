import { useEffect, useRef, useState, type RefObject } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
// 回放窗口同样是 xterm 实例：样式随本懒加载 chunk 走（main.tsx 已不再全局引入）
import '@xterm/xterm/css/xterm.css'
import { call } from '@/lib/ipc'
import { resolveDark, useSettingsStore } from '@/stores/settingsStore'
import { getXtermTheme } from '@/theme/colorThemes'
import { PREFETCH_AHEAD, createCursor, totalEvents, type PlayerCursor } from './cursor'
import { startLogLoad } from './indexedLoader'

export interface LogPlayerState {
  containerRef: RefObject<HTMLDivElement | null>
  ready: boolean
  error: string | null
  playing: boolean
  progress: number
  elapsed: number
  speed: number
  duration: number
  setSpeed: (v: number) => void
  restart: () => void
  togglePlay: () => void
}

/**
 * 回放器的全部状态与副作用：只读 xterm 的生命周期、日志加载、按时间轴播放的 rAF 循环。
 * 组件只负责渲染，逻辑都在这里，便于单独审阅时间轴相关的坑。
 */
export function useLogPlayer(path: string): LogPlayerState {
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const cursorRef = useRef<PlayerCursor>(createCursor())

  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [speed, setSpeed] = useState(2)
  const [duration, setDuration] = useState(0.1)

  /**
   * 倍速换算的时刻基准。
   *
   * 播放循环里的 evt 是「base.evt + 真实经过时间 × 倍速」。倍速一改，
   * 若还沿用启动时那个 base，整段已播放的时间会被新倍速重算一遍 ——
   * 从 2x 切到 8x，evt 立刻跳到 4 倍位置；切回 1x 反而倒退到起点之后，
   * 而事件游标只前不后，于是「倒退就卡住不动」。
   * 换速率时把当前时刻固化成新的基准，时间轴才能连续。
   */
  const rebaseRef = useRef<() => void>(() => {})
  useEffect(() => {
    cursorRef.current.speed = speed
    rebaseRef.current()
  }, [speed])

  /* 初始化终端 + 加载日志数据 */
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const c = cursorRef.current
    let disposed = false
    c.generation += 1
    c.events = []
    c.eventMap.clear()
    c.handleId = null
    c.idx = 0
    c.currentEvt = 0
    c.nextIndex = 0
    c.total = 0
    c.endReached = false
    c.fetching = false
    c.failed = false
    c.duration = 0.1
    setReady(false)
    setError(null)
    setElapsed(0)
    setProgress(0)

    const { settings } = useSettingsStore.getState()
    const term = new Terminal({
      fontFamily: settings.terminal.fontFamily,
      fontSize: settings.terminal.fontSize,
      lineHeight: settings.terminal.lineHeight,
      theme: getXtermTheme(settings.colorTheme, resolveDark(settings.theme)),
      disableStdin: true,
      cursorBlink: false,
      scrollback: 10000
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.open(el)
    termRef.current = term
    requestAnimationFrame(() => {
      try {
        fit.fit()
      } catch {
        /* ignore */
      }
    })
    const ro = new ResizeObserver(() => {
      try {
        fit.fit()
      } catch {
        /* ignore */
      }
    })
    ro.observe(el)

    let cancelLegacy: (() => void) | null = null
    void startLogLoad({
      path,
      cursor: c,
      isDisposed: () => disposed,
      setters: { setReady, setError, setDuration, setPlaying },
      onCancelable: (cancel) => {
        cancelLegacy = cancel
      }
    })

    return () => {
      disposed = true
      cancelLegacy?.()
      ro.disconnect()
      term.dispose()
      termRef.current = null
      const handleId = c.handleId
      c.handleId = null
      if (handleId) void call(window.api.logs.closeIndex(handleId), { silent: true })
    }
  }, [path])

  /* 播放循环：按时间轴重放输出事件 */
  useEffect(() => {
    if (!playing || !ready) return
    const c = cursorRef.current
    const base = { wall: Date.now(), evt: c.currentEvt }
    rebaseRef.current = () => {
      base.evt = c.currentEvt
      base.wall = Date.now()
    }
    let raf = 0
    let lastUi = 0

    const tick = (): void => {
      const term = termRef.current
      if (!term) return
      if (c.failed) {
        setPlaying(false)
        return
      }
      const evt = base.evt + ((Date.now() - base.wall) / 1000) * c.speed
      if (c.handleId) {
        const events = c.eventMap
        let drained = 0
        while (c.idx < c.total) {
          const e = events.get(c.idx)
          if (!e || e.t > evt) break
          if (e.kind === 'o') term.write(e.data)
          events.delete(c.idx)
          c.idx += 1
          drained += 1
          // 一次写太多会变成 100ms+ 长任务；剩下的下一帧继续。
          if (drained >= 1500) break
        }
        if (
          c.idx < c.total &&
          !c.endReached &&
          (!events.has(c.idx) || c.idx > c.nextIndex - PREFETCH_AHEAD)
        ) {
          void c.fetchMore()
        }
      } else {
        const events = c.events
        while (c.idx < events.length && events[c.idx].t <= evt) {
          const e = events[c.idx]
          if (e.kind === 'o') term.write(e.data)
          c.idx += 1
        }
      }
      c.currentEvt = Math.min(evt, c.duration)

      const now = Date.now()
      if (now - lastUi > 150) {
        lastUi = now
        setElapsed(c.currentEvt)
        setProgress(Math.min(c.currentEvt / c.duration, 1))
      }

      const total = totalEvents(c)
      if (total === 0 || c.idx >= total) {
        setPlaying(false)
        setElapsed(c.duration)
        setProgress(1)
        return
      }
      raf = requestAnimationFrame(tick)
    }

    raf = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(raf)
      rebaseRef.current = () => {}
    }
  }, [playing, ready])

  const restart = (): void => {
    const c = cursorRef.current
    c.generation += 1
    c.failed = false
    setError(null)
    c.idx = 0
    c.currentEvt = 0
    c.eventMap.clear()
    c.nextIndex = 0
    c.endReached = c.total === 0
    c.fetching = false
    setElapsed(0)
    setProgress(0)
    termRef.current?.reset()
    if (c.handleId) {
      void c.fetchMore()
    }
    // 播放中点头「从头重播」时把速度基准也归零，否则 base.evt 还是旧位置
    rebaseRef.current()
    setPlaying(true)
  }

  const togglePlay = (): void => {
    if (!ready) return
    const c = cursorRef.current
    const total = totalEvents(c)
    if (total > 0 && c.idx >= total) {
      restart()
      return
    }
    setPlaying((p) => !p)
  }

  return {
    containerRef,
    ready,
    error,
    playing,
    progress,
    elapsed,
    speed,
    duration,
    setSpeed,
    restart,
    togglePlay
  }
}
