import type { Client, ClientChannel } from 'ssh2'
import type { MetricsEvent } from '@shared/types'
import {
  METRICS_SAMPLE_COMMAND,
  METRICS_STREAM_COMMAND,
  parseSample,
  splitMetricsFrames,
  type ProcSnapshot
} from '../util/parseProcSample'
import { createCancelToken, execCollect } from './exec'
import { sessionManager } from './sessionManager'

const DEFAULT_INTERVAL_MS = 3000
const SAMPLE_TIMEOUT_MS = 5000
const MAX_CONSECUTIVE_FAILURES = 3

interface Monitor {
  intervalMs: number
  cancel?: () => void
}

function closeChannel(channel: ClientChannel): void {
  try {
    channel.signal?.('TERM')
  } catch {
    // 部分精简 SSH 服务不支持 signal 请求或通道已关闭。
  }
  try {
    channel.close()
  } catch {
    // 连接可能已先于采样器关闭。
  }
  try {
    channel.destroy?.()
  } catch {
    /* ignore */
  }
}

export class MetricsSampler {
  private monitors = new Map<string, Monitor>()
  private onEvent?: (event: MetricsEvent) => void
  private suspended = false

  setEventHandler(cb: (event: MetricsEvent) => void): void {
    this.onEvent = cb
  }

  states(): string[] {
    return [...this.monitors.keys()]
  }

  start(sessionId: string, intervalMs = DEFAULT_INTERVAL_MS): void {
    if (this.monitors.has(sessionId)) return
    const kind = sessionManager.kindOf(sessionId)
    if (kind && kind !== 'ssh') throw new Error('只有 SSH 会话支持资源监控')
    const interval = Math.min(Math.max(intervalMs || DEFAULT_INTERVAL_MS, 1000), 60000)
    const monitor = { intervalMs: interval }
    this.monitors.set(sessionId, monitor)
    if (!this.suspended) this.run(sessionId, monitor)
  }

  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return
    this.suspended = suspended
    for (const [id, monitor] of this.monitors) {
      if (suspended) {
        monitor.cancel?.()
        monitor.cancel = undefined
      } else {
        const status = sessionManager.statusOf(id)
        if ((status === 'connected' && sessionManager.getClient(id)) || status === 'connecting') {
          this.run(id, monitor)
        } else {
          this.stop(id)
        }
      }
    }
  }

  stop(sessionId: string, error?: string): void {
    const monitor = this.monitors.get(sessionId)
    if (!monitor) return
    this.monitors.delete(sessionId)
    monitor.cancel?.()
    this.onEvent?.({ sessionId, running: false, error })
  }

  onSessionClosed(sessionId: string): void {
    this.stop(sessionId, this.suspended ? undefined : '会话已断开，监控已停止')
  }

  // 每次恢复都创建独立的令牌和差分基线，旧通道迟到的回调无法写入新一轮。
  private run(sessionId: string, monitor: Monitor): void {
    const token = createCancelToken()
    const { intervalMs } = monitor
    let snapshot: ProcSnapshot | null = null
    let failures = 0
    let timer: NodeJS.Timeout | undefined
    let channel: ClientChannel | undefined
    let buffer = ''
    let polling = false

    const schedule = (callback: () => void, delay: number): void => {
      clearTimeout(timer)
      timer = setTimeout(callback, delay)
      timer.unref?.()
    }

    const release = (): void => {
      clearTimeout(timer)
      buffer = ''
      if (channel) closeChannel(channel)
      channel = undefined
    }

    monitor.cancel = () => {
      token.cancel()
      release()
    }

    const publish = (raw: string): boolean => {
      const frame = parseSample(raw, snapshot)
      if (!frame.snapshot) return false
      snapshot = frame.snapshot
      failures = 0
      this.onEvent?.({ sessionId, running: true, sample: { ts: snapshot.ts, ...frame.metrics } })
      return true
    }

    const poll = async (): Promise<void> => {
      if (token.cancelled) return
      const started = Date.now()
      try {
        const client = sessionManager.getClient(sessionId)
        if (!client || sessionManager.statusOf(sessionId) !== 'connected') {
          throw new Error('会话不可用')
        }
        const out = await execCollect(client, METRICS_SAMPLE_COMMAND, SAMPLE_TIMEOUT_MS, token, 64 * 1024)
        if (token.cancelled) return
        if (out.status !== 'done') {
          throw new Error(out.status === 'timeout' ? '采样超时' : (out.error ?? '采样失败'))
        }
        // 无温度传感器会令最后一条 cat 非零退出，仍应接受有效的 proc 数据。
        if (!publish(out.stdout)) throw new Error('无法读取 /proc/stat（设备可能不支持或权限受限）')
      } catch (err) {
        if (token.cancelled) return
        if (++failures >= MAX_CONSECUTIVE_FAILURES) {
          this.stop(sessionId, err instanceof Error ? err.message : String(err))
          return
        }
      }
      if (!token.cancelled) schedule(() => void poll(), Math.max(0, intervalMs - (Date.now() - started)))
    }

    const fallback = (): void => {
      if (token.cancelled || polling) return
      polling = true
      release()
      snapshot = null
      void poll()
    }

    const stream = (client: Client): void => {
      schedule(fallback, SAMPLE_TIMEOUT_MS)
      client.exec(METRICS_STREAM_COMMAND(intervalMs / 1000), (err, remote) => {
        if (err) return fallback()
        remote.on('error', fallback)
        if (token.cancelled || polling) return closeChannel(remote)
        channel = remote
        remote.once('exit', fallback)
        remote.once('close', fallback)
        remote.once('end', fallback)
        remote.stderr?.resume?.()
        remote.on('data', (chunk: Buffer) => {
          if (token.cancelled || polling) return
          const result = splitMetricsFrames(buffer, chunk.toString('utf8'))
          if (result.overflow) return fallback()
          buffer = result.buffer
          for (const frame of result.frames) {
            if (token.cancelled || polling) return
            if (!publish(frame)) return fallback()
            if (!token.cancelled) schedule(fallback, intervalMs + SAMPLE_TIMEOUT_MS)
          }
        })
      })
    }

    const deadline = Date.now() + 10000
    const connect = (): void => {
      if (token.cancelled) return
      const status = sessionManager.statusOf(sessionId)
      if (status === 'connecting' && Date.now() < deadline) {
        schedule(connect, 250)
        return
      }
      const client = sessionManager.getClient(sessionId)
      if (!client || status !== 'connected') return fallback()
      try {
        stream(client)
      } catch {
        fallback()
      }
    }
    connect()
  }
}

export const metricsSampler = new MetricsSampler()
