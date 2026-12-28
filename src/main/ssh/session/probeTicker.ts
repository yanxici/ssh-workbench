import {
  PROBE_MIN_GAP_MS,
  PROBE_TICK_MS,
  type ProbeTickerContext,
  type SessionRecord
} from './types'

/**
 * 全局轮转探针：单一节拍器每秒只探一个会话，按会话列表轮转，
 * 避免连接数多时 exec('echo') 同时压满链路与主进程。
 */
export function ensureProbeTicker(ctx: ProbeTickerContext): void {
  if (ctx.probeTimer) return
  ctx.probeTimer = setInterval(() => probeTick(ctx), PROBE_TICK_MS)
  ctx.probeTimer.unref?.()
}

export function stopProbeTicker(ctx: ProbeTickerContext): void {
  if (!ctx.probeTimer) return
  clearInterval(ctx.probeTimer)
  ctx.probeTimer = null
  ctx.probeCursor = 0
}

export function probeTick(ctx: ProbeTickerContext): void {
  const live = [...ctx.sessions.values()].filter((r) => r.kind === 'ssh' && !r.closed)
  if (live.length === 0) {
    stopProbeTicker(ctx)
    return
  }
  ctx.probeCursor = (ctx.probeCursor + 1) % live.length
  const record = live[ctx.probeCursor]
  if (!record || record.closed || record.status !== 'connected') return
  if (Date.now() - (record.probedAt ?? 0) < PROBE_MIN_GAP_MS) return
  if (ctx.getProbeBusyChecker()?.(record.id)) return
  probeOne(ctx, record)
}

export function probeOne(ctx: ProbeTickerContext, record: SessionRecord): void {
  // busy 标记避免慢设备上一次没回来又发下一次导致请求堆积
  if (record.probing) return
  record.probing = true
  record.probedAt = Date.now()
  const t0 = record.probedAt
  const finish = (): void => {
    record.probing = false
  }
  try {
    const client = record.client
    if (!client) {
      finish()
      return
    }
    client.exec('echo', (err, stream) => {
      if (err || !stream) {
        finish()
        return
      }
      let done = false
      const complete = (): void => {
        if (done) return
        done = true
        clearTimeout(guard)
        const ms = Date.now() - t0
        record.latencyMs = ms
        ctx.getHandlers()?.onLatency(record.id, ms)
        finish()
      }
      // 部分设备 exec 不返回 close，3s 后主动收尾，只丢弃本次结果
      const guard = setTimeout(() => {
        if (done) return
        done = true
        try {
          stream.close()
        } catch {
          /* ignore */
        }
        finish()
      }, 3000)
      guard.unref?.()

      stream.on('data', () => {})
      stream.stderr.on('data', () => {})
      stream.on('error', () => {
        if (done) return
        done = true
        clearTimeout(guard)
        finish()
      })
      stream.on('close', complete)
    })
  } catch {
    finish()
  }
}
