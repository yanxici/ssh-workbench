import type { MetricsEvent } from '@shared/types'
import { METRICS_SAMPLE_COMMAND, parseSample, type ProcSnapshot } from '../util/parseProcSample'
import { execCollect } from './exec'
import { sessionManager } from './sessionManager'

/**
 * 资源仪表盘采样器 —— 在监控中的会话上周期性执行轻量采样命令。
 *
 * - 一帧只跑一条组合命令（cat /proc/* + df + thermal），对嵌入式设备负担小；
 * - 连续 3 次采样失败自动停止并上报错误（设备掉线 / 命令被限制等）；
 * - 会话关闭时由 sessionManager.setOnClosed 钩子自动停表。
 */

const DEFAULT_INTERVAL_MS = 3000
const SAMPLE_TIMEOUT_MS = 5000
const MAX_CONSECUTIVE_FAILURES = 3

type EventHandler = (event: MetricsEvent) => void

interface Monitor {
  intervalMs: number
  timer: NodeJS.Timeout
  snapshot: ProcSnapshot | null
  busy: boolean
  failures: number
}

class MetricsSampler {
  private monitors = new Map<string, Monitor>()
  private onEvent: EventHandler | null = null

  setEventHandler(cb: EventHandler): void {
    this.onEvent = cb
  }

  /** 正在监控的会话 id 列表（渲染层初始化时同步） */
  states(): string[] {
    return [...this.monitors.keys()]
  }

  async start(sessionId: string, intervalMs = DEFAULT_INTERVAL_MS): Promise<void> {
    if (this.monitors.has(sessionId)) return
    const kind = sessionManager.kindOf(sessionId)
    if (kind && kind !== 'ssh') throw new Error('只有 SSH 会话支持资源监控')
    const interval = Math.min(Math.max(intervalMs || DEFAULT_INTERVAL_MS, 1000), 60000)

    const timer = setInterval(() => void this.tick(sessionId), interval)
    /*
     * 采样定时器不该把进程钉住。应用退出时 index.ts 会先 stop 掉监控，
     * 但「用户在设置里关掉窗口 / 主进程进入退出流程」的那一瞬间如果还有
     * 一个 3 秒节拍在排队，未 unref 的定时器会让 process 多活一拍，
     * 表现为退出慢、或退出过程中还发出一条 exec 采样的报错。
     */
    timer.unref?.()
    const monitor: Monitor = {
      intervalMs: interval,
      timer,
      snapshot: null,
      busy: false,
      failures: 0
    }
    this.monitors.set(sessionId, monitor)
    // 立即出一帧（首帧无差分字段，但内存/磁盘/温度/负载即时可见）
    await this.tick(sessionId)
  }

  stop(sessionId: string, error?: string): void {
    const monitor = this.monitors.get(sessionId)
    if (!monitor) return
    clearInterval(monitor.timer)
    this.monitors.delete(sessionId)
    this.onEvent?.({ sessionId, running: false, error })
  }

  onSessionClosed(sessionId: string): void {
    this.stop(sessionId, '会话已断开，监控已停止')
  }

  private async tick(sessionId: string): Promise<void> {
    const monitor = this.monitors.get(sessionId)
    if (!monitor || monitor.busy) return
    monitor.busy = true

    try {
      await sessionManager.waitUntilReady(sessionId, 10000)
      const client = sessionManager.getClient(sessionId)
      if (!client) throw new Error('会话不可用')

      const out = await execCollect(client, METRICS_SAMPLE_COMMAND, SAMPLE_TIMEOUT_MS, undefined, 64 * 1024)
      if (out.status !== 'done') {
        throw new Error(out.status === 'timeout' ? '采样超时' : (out.error ?? '采样失败'))
      }

      // 采样期间用户可能已经停止监控（或会话已断开，stop 把 monitor 删了）。
      // 这时仍然推一帧 running: true，渲染层刚清掉的卡片会自己长回来。
      if (this.monitors.get(sessionId) !== monitor) return
      const { snapshot, metrics } = parseSample(out.stdout, monitor.snapshot)
      if (!snapshot) {
        // /proc/stat 都读不到：设备环境不支持
        throw new Error('无法读取 /proc/stat（设备可能不支持或权限受限）')
      }
      monitor.snapshot = snapshot
      monitor.failures = 0
      this.onEvent?.({ sessionId, running: true, sample: { ts: Date.now(), ...metrics } })
    } catch (err) {
      /*
       * 采样期间用户可能已经 stop() 重启监控（新的 monitor 对象已经登记），
       * 此时拿旧对象累加 failures 会直接把新监控按「连续失败」掐掉；
       * 而 finally 里按 sessionId 取 current 置 busy=false，又会把新监控
       * 的 busy 抹掉，导致同一会话并发跑两次采样。两边都只认自己那个对象。
       */
      if (this.monitors.get(sessionId) !== monitor) return
      monitor.failures += 1
      if (monitor.failures >= MAX_CONSECUTIVE_FAILURES) {
        this.stop(sessionId, err instanceof Error ? err.message : String(err))
      }
    } finally {
      monitor.busy = false
    }
  }
}

export const metricsSampler = new MetricsSampler()
