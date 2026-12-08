import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { Pause, Play, RotateCcw, ScrollText } from 'lucide-react'
import type { SessionLogEvent, SessionLogFile } from '@shared/types'
import { useI18n } from '@/i18n'
import { tNow } from '@/i18n/core'
import { call } from '@/lib/ipc'
import { resolveDark, useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { getXtermTheme } from '@/theme/colorThemes'
import { useOverlayEscape } from '@/lib/overlayKeys'

/** 索引模式下每页事件数：8x 播放时约够 2-5 秒，预取阈值再提前一页 */
const PAGE_EVENTS = 800
const PREFETCH_AHEAD = 250
const KEEP_BEHIND = 2400

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const m = Math.floor(s / 60)
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/**
 * 会话日志回放器：按录制时间轴把终端输出重放到只读 xterm。
 * 支持 播放/暂停、1x-8x 变速、从头重播；进度条只读展示。
 */
export function LogPlayerDialog({
  log,
  onClose
}: {
  log: SessionLogFile
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const eventsRef = useRef<SessionLogEvent[]>([])
  /** indexed 模式：已加载事件按绝对序号存放，播放时按需淘汰旧块 */
  const eventMapRef = useRef(new Map<number, SessionLogEvent>())
  const handleIdRef = useRef<string | null>(null)
  const nextIndexRef = useRef(0)
  const totalRef = useRef(0)
  const endReachedRef = useRef(false)
  const fetchingRef = useRef(false)
  /** 读页重开一次仍失败后置位：停止 rAF 重试，避免每帧打失效 IPC。 */
  const failedRef = useRef(false)
  const fetchMoreRef = useRef<() => Promise<void>>(async () => {})
  const generationRef = useRef(0)
  const idxRef = useRef(0)
  const currentEvtRef = useRef(0)
  const durationRef = useRef(0.1)
  const speedRef = useRef(2)

  const [ready, setReady] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [elapsed, setElapsed] = useState(0)
  const [speed, setSpeed] = useState(2)
  const [duration, setDuration] = useState(0.1)

  // 入弹层栈：回放器常驻在标签页里（不是条件渲染），必须入栈才能抢到 Esc 优先级
  useOverlayEscape(true, onClose)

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
    speedRef.current = speed
    rebaseRef.current()
  }, [speed])

  /* 初始化终端 + 加载日志数据 */
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let disposed = false
    generationRef.current += 1
    eventsRef.current = []
    eventMapRef.current.clear()
    handleIdRef.current = null
    idxRef.current = 0
    currentEvtRef.current = 0
    nextIndexRef.current = 0
    totalRef.current = 0
    endReachedRef.current = false
    fetchingRef.current = false
    failedRef.current = false
    durationRef.current = 0.1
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

    /*
     * 旧格式分批解析的挂起定时器与取消钩子：卸载/切换日志时必须真停掉剩余批次，
     * 并让 loadLegacy 的 Promise 以 false 落地，而不是永远挂起或「假成功」。
     */
    let legacyTimer: ReturnType<typeof setTimeout> | undefined
    let cancelLegacy: (() => void) | null = null

    const loadLegacy = async (): Promise<boolean> => {
      /*
       * 不走 call()：主进程对超过 64MB 的旧格式日志会抛 LEGACY_LOG_TOO_LARGE，
       * 经 call() 只会弹一条笼统的「读取失败」toast 并丢掉原因。这里自己拆 IpcResult，
       * 认出这个标记就给出可操作的提示（改用 .cast），其余错误仍按原样弹 toast。
       */
      let content: string
      try {
        const res = await window.api.logs.read(log.path)
        if (disposed) return false
        if (!res.ok) {
          if (res.error.includes('LEGACY_LOG_TOO_LARGE')) {
            setError(tNow('panel.logPlayer.legacyTooLarge'))
          } else {
            useToastStore.getState().push({
              kind: 'error',
              title: tNow('panel.logPlayer.readError'),
              detail: res.error
            })
          }
          return false
        }
        content = res.data
      } catch (err) {
        if (disposed) return false
        useToastStore.getState().push({
          kind: 'error',
          title: tNow('panel.logPlayer.readError'),
          detail: err instanceof Error ? err.message : String(err)
        })
        return false
      }
      if (!content) return false
      const lines = content.split('\n').filter((l) => l.trim())
      const generation = generationRef.current
      /*
       * 分批解析：几十万行的旧日志一次性 JSON.parse 会把主线程卡住数秒（弹窗都关不掉）。
       * 每批 5000 行后用 setTimeout(0) 让出主线程；generation/disposed 双校验保证
       * 关闭或切换日志后剩余批次立刻作废，不会把旧日志的事件写进新回放。
       * 包成 Promise：只有全部批次干净解析完才 resolve(true)，解析出错或被取消一律 false，
       * 否则调用方拿到的 true 只代表「开始解析」，出错也会被当成成功。
       */
      const CHUNK = 5000
      return new Promise<boolean>((resolve) => {
        const events: SessionLogEvent[] = []
        let maxT = 0
        let i = 0
        let settled = false
        const stale = (): boolean => disposed || generationRef.current !== generation
        const finish = (ok: boolean): void => {
          if (settled) return
          settled = true
          legacyTimer = undefined
          cancelLegacy = null
          resolve(ok)
        }
        cancelLegacy = () => {
          if (legacyTimer !== undefined) clearTimeout(legacyTimer)
          finish(false)
        }
        const parseChunk = (): void => {
          legacyTimer = undefined
          if (stale()) {
            finish(false)
            return
          }
          const end = Math.min(i + CHUNK, lines.length)
          try {
            for (; i < end; i += 1) {
              if (i === 0) continue
              const row = JSON.parse(lines[i]) as unknown
              if (Array.isArray(row) && typeof row[0] === 'number' && typeof row[2] === 'string') {
                events.push({
                  index: events.length,
                  t: row[0],
                  kind: row[1] === 'i' ? 'i' : 'o',
                  data: row[2]
                })
                maxT = Math.max(maxT, row[0])
              }
            }
          } catch {
            if (!stale()) setError(tNow('panel.logPlayer.parseError'))
            finish(false)
            return
          }
          if (i >= lines.length) {
            if (stale()) {
              finish(false)
              return
            }
            eventsRef.current = events
            durationRef.current = Math.max(maxT, 0.1)
            setDuration(Math.max(maxT, 0.1))
            setReady(true)
            finish(true)
          } else {
            legacyTimer = setTimeout(parseChunk, 0)
          }
        }
        parseChunk()
      })
    }

    void (async () => {
      try {
        const mode = await call(window.api.logs.replayMode(), { silent: true })
        if (disposed) return
        if (mode === 'legacy') {
          await loadLegacy()
          return
        }

        const session = await call(window.api.logs.openIndex(log.path), {
          errorTitle: tNow('panel.logPlayer.readError')
        })
        if (session && disposed) {
          void call(window.api.logs.closeIndex(session.handleId), { silent: true })
          return
        }
        if (!session) return
        handleIdRef.current = session.handleId
        totalRef.current = session.meta.events
        nextIndexRef.current = 0
        endReachedRef.current = session.meta.events === 0
        durationRef.current = Math.max(session.meta.duration, 0.1)
        setDuration(Math.max(session.meta.duration, 0.1))

        fetchMoreRef.current = async () => {
          const handleId = handleIdRef.current
          if (!handleId || fetchingRef.current || failedRef.current || endReachedRef.current) return
          const generation = generationRef.current
          fetchingRef.current = true
          try {
            const readPage = (id: string) =>
              call(
                window.api.logs.readIndex({
                  handleId: id,
                  start: nextIndexRef.current,
                  limit: PAGE_EVENTS
                }),
                { silent: true }
              )
            const failRead = (): void => {
              failedRef.current = true
              setError(tNow('panel.logPlayer.readError'))
              setPlaying(false)
            }

            let chunk = await readPage(handleId)
            if (!chunk) {
              // 句柄可能因空闲回收/并发淘汰失效：用原路径重开一次再重试当前页。
              const reopened = await call(window.api.logs.openIndex(log.path), { silent: true })
              if (!reopened) {
                failRead()
                return
              }
              if (disposed || generation !== generationRef.current) {
                void call(window.api.logs.closeIndex(reopened.handleId), { silent: true })
                return
              }
              void call(window.api.logs.closeIndex(handleId), { silent: true })
              handleIdRef.current = reopened.handleId
              totalRef.current = reopened.meta.events
              durationRef.current = Math.max(reopened.meta.duration, 0.1)
              setDuration(Math.max(reopened.meta.duration, 0.1))
              chunk = await readPage(reopened.handleId)
            }
            if (!chunk) {
              failRead()
              return
            }
            if (disposed || generation !== generationRef.current) {
              return
            }
            for (const event of chunk.events) eventMapRef.current.set(event.index, event)
            nextIndexRef.current = chunk.nextIndex
            totalRef.current = chunk.total
            endReachedRef.current = chunk.done
            const keepFrom = idxRef.current - KEEP_BEHIND
            for (const key of eventMapRef.current.keys()) {
              if (key < keepFrom) eventMapRef.current.delete(key)
            }
          } finally {
            if (generation === generationRef.current) fetchingRef.current = false
          }
        }

        if (!endReachedRef.current) await fetchMoreRef.current()
        if (disposed) return
        setReady(true)
      } catch {
        if (disposed) return
        setError(tNow('panel.logPlayer.parseError'))
      }
    })()

    return () => {
      disposed = true
      cancelLegacy?.()
      ro.disconnect()
      term.dispose()
      termRef.current = null
      const handleId = handleIdRef.current
      handleIdRef.current = null
      if (handleId) void call(window.api.logs.closeIndex(handleId), { silent: true })
    }
  }, [log.path])

  /* 播放循环：按时间轴重放输出事件 */
  useEffect(() => {
    if (!playing || !ready) return
    const base = { wall: Date.now(), evt: currentEvtRef.current }
    rebaseRef.current = () => {
      base.evt = currentEvtRef.current
      base.wall = Date.now()
    }
    let raf = 0
    let lastUi = 0

    const tick = (): void => {
      const term = termRef.current
      if (!term) return
      if (failedRef.current) {
        setPlaying(false)
        return
      }
      const evt = base.evt + ((Date.now() - base.wall) / 1000) * speedRef.current
      if (handleIdRef.current) {
        const events = eventMapRef.current
        let drained = 0
        while (idxRef.current < totalRef.current) {
          const e = events.get(idxRef.current)
          if (!e || e.t > evt) break
          if (e.kind === 'o') term.write(e.data)
          events.delete(idxRef.current)
          idxRef.current += 1
          drained += 1
          // 一次写太多会变成 100ms+ 长任务；剩下的下一帧继续。
          if (drained >= 1500) break
        }
        if (
          idxRef.current < totalRef.current &&
          !endReachedRef.current &&
          (!events.has(idxRef.current) || idxRef.current > nextIndexRef.current - PREFETCH_AHEAD)
        ) {
          void fetchMoreRef.current()
        }
      } else {
        const events = eventsRef.current
        while (idxRef.current < events.length && events[idxRef.current].t <= evt) {
          const e = events[idxRef.current]
          if (e.kind === 'o') term.write(e.data)
          idxRef.current += 1
        }
      }
      currentEvtRef.current = Math.min(evt, durationRef.current)

      const now = Date.now()
      if (now - lastUi > 150) {
        lastUi = now
        setElapsed(currentEvtRef.current)
        setProgress(Math.min(currentEvtRef.current / durationRef.current, 1))
      }

      const total = handleIdRef.current ? totalRef.current : eventsRef.current.length
      if (total === 0 || idxRef.current >= total) {
        setPlaying(false)
        setElapsed(durationRef.current)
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
    generationRef.current += 1
    failedRef.current = false
    setError(null)
    idxRef.current = 0
    currentEvtRef.current = 0
    eventMapRef.current.clear()
    nextIndexRef.current = 0
    endReachedRef.current = totalRef.current === 0
    fetchingRef.current = false
    setElapsed(0)
    setProgress(0)
    termRef.current?.reset()
    if (handleIdRef.current) {
      void fetchMoreRef.current()
    }
    // 播放中点头「从头重播」时把速度基准也归零，否则 base.evt 还是旧位置
    rebaseRef.current()
    setPlaying(true)
  }

  const togglePlay = (): void => {
    if (!ready) return
    const total = handleIdRef.current ? totalRef.current : eventsRef.current.length
    if (total > 0 && idxRef.current >= total) {
      restart()
      return
    }
    setPlaying((p) => !p)
  }

  return (
    <div
      className="modal-overlay items-start justify-center pt-[7vh]"
      style={{ zIndex: 46 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div className="modal max-w-4xl">
        <div className="modal-header">
          <div className="modal-title flex min-w-0 items-center gap-2">
            <ScrollText size={13} className="shrink-0 text-accent" />
            <span className="truncate font-mono text-2xs">{log.name}</span>
          </div>
          <span className="shrink-0 font-mono text-2xs text-ink-3">
            {formatDuration(elapsed)} / {formatDuration(duration)}
          </span>
        </div>

        <div className="modal-body p-0">
          <div ref={containerRef} className="h-[52vh] w-full bg-app p-2" />
        </div>

        <div className="modal-footer">
          <button
            className="btn"
            title={t('panel.logPlayer.restart')}
            onClick={restart}
            disabled={!ready}
          >
            <RotateCcw size={13} />
          </button>
          <button className="btn btn-primary" onClick={togglePlay} disabled={!ready}>
            {playing ? <Pause size={13} /> : <Play size={13} />}
            {playing ? t('panel.logPlayer.pause') : t('panel.logPlayer.play')}
          </button>

          <div className="mx-2 h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-raised">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-150"
              style={{ width: `${Math.round(progress * 100)}%` }}
            />
          </div>

          <select
            className="input h-7 w-[92px] shrink-0 px-1 text-2xs"
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
          >
            {[1, 2, 4, 8].map((s) => (
              <option key={s} value={s}>
                {t('panel.logPlayer.speed', { speed: s })}
              </option>
            ))}
          </select>
          <button className="btn" onClick={onClose}>
            {t('panel.logPlayer.close')}
          </button>
        </div>

        {error && <div className="border-t border-edge-soft px-4 py-2 text-2xs text-danger">{error}</div>}
      </div>
    </div>
  )
}
