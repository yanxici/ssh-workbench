import type { AppSettings } from '@shared/types'
import { getSettings } from '../../store/repository'
import type { ReconnectContext, SessionRecord } from './types'

/**
 * 串口断开后挂起，等设备插回来。
 * 只登记、不重试：真正拉起重开的是 resumeSerialSessions()，由热插拔监听调用。
 */
export function waitForDevice(ctx: ReconnectContext, record: SessionRecord): void {
  const cfg = record.serialConfig
  ctx.serialWaiting.set(record.id, {
    connectionId: record.connectionId,
    title: record.connectionName,
    cols: record.cols,
    rows: record.rows,
    serialConfig: cfg ? { ...cfg } : undefined
  })
  const hint = cfg?.path ? `请检查 ${cfg.path} 的连接线` : '请检查设备连接线'
  ctx.getOnReconnect()?.({
    sessionId: record.id,
    phase: 'waiting-device',
    message: `串口已断开，${hint}；设备插回后会自动重连`,
    attempt: 0
  })
}

/**
 * 热插拔监听回调：有新设备出现时尝试恢复挂起的串口会话。
 * 交给 open 里的 resolveSerialPath 按 serialNumber/pnpId 匹配，避免两处判定分叉。
 */
export async function resumeSerialSessions(ctx: ReconnectContext): Promise<void> {
  // 重入锁 + 合并重跑：Windows 插拔通知常成对到来，期间新到达的设备在本轮结束后补扫一遍（R-H16）
  if (ctx.resumingSerial) {
    ctx.resumeSerialQueued = true
    return
  }
  if (ctx.serialWaiting.size === 0) return
  ctx.resumingSerial = true
  try {
    do {
      ctx.resumeSerialQueued = false
      await resumeSerialSessionsLocked(ctx)
    } while (ctx.resumeSerialQueued && ctx.serialWaiting.size > 0)
  } finally {
    ctx.resumingSerial = false
  }
}

export async function resumeSerialSessionsLocked(ctx: ReconnectContext): Promise<void> {
  const pending = [...ctx.serialWaiting.keys()]
  for (const sessionId of pending) {
    const st = ctx.serialWaiting.get(sessionId)
    if (!st) continue
    if (ctx.cancelled.delete(sessionId)) {
      ctx.serialWaiting.delete(sessionId)
      ctx.pendingSizes.delete(sessionId)
      continue
    }
    ctx.getOnReconnect()?.({
      sessionId,
      phase: 'connecting',
      message: '检测到设备，正在恢复串口…',
      attempt: 0
    })
    try {
      await ctx.open(sessionId, st.connectionId, st.cols, st.rows, st.serialConfig)
      if (ctx.sessions.get(sessionId)?.status !== 'connected') continue
      ctx.serialWaiting.delete(sessionId)
      ctx.pendingSizes.delete(sessionId)
      ctx.getOnReconnect()?.({
        sessionId,
        phase: 'restored',
        message: '串口已自动恢复',
        attempt: 0
      })
      // 硬回车唤醒：让长时间无输入的串口控制台重新吐出提示符
      ctx.write(sessionId, '\r')
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      ctx.getOnReconnect()?.({
        sessionId,
        phase: 'failed',
        message: `恢复串口失败：${message}`,
        attempt: 0
      })
    }
  }
}

/**
 * 安排一次自动重连（指数退避：1, 2, 4, 8, 16，上限 30s，默认最多 5 次）。
 */
export async function scheduleReconnect(
  ctx: ReconnectContext,
  record: SessionRecord
): Promise<void> {
  const existing = ctx.reconnectState.get(record.id)
  const attempt = (existing?.attempt ?? 0) + 1
  const epoch = ctx.reconnectEpoch.get(record.id) ?? 0

  let settings: AppSettings
  try {
    settings = await getSettings()
  } catch {
    // 读配置失败是终局，必须清理 pendingReconnect 并通知下游，否则隧道/SFTP 永久挂起
    if ((ctx.reconnectEpoch.get(record.id) ?? 0) === epoch) {
      ctx.reconnectState.delete(record.id)
      ctx.pendingReconnect.delete(record.id)
      ctx.pendingSizes.delete(record.id)
      ctx.getOnReconnectGaveUp()?.(record.id)
    }
    return
  }
  // await 期间用户关了标签：只清残留标记，不再重复调用 onReconnectGaveUp
  if ((ctx.reconnectEpoch.get(record.id) ?? 0) !== epoch) {
    ctx.pendingReconnect.delete(record.id)
    ctx.pendingSizes.delete(record.id)
    ctx.reconnectState.delete(record.id)
    return
  }
  if (settings.autoReconnect === false) {
    ctx.pendingReconnect.delete(record.id)
    ctx.pendingSizes.delete(record.id)
    ctx.getOnReconnectGaveUp()?.(record.id)
    return
  }

  const max = Math.max(1, Math.min(settings.autoReconnectMax ?? 5, 20))
  if (attempt > max) {
    ctx.reconnectState.delete(record.id)
    ctx.pendingReconnect.delete(record.id)
    ctx.pendingSizes.delete(record.id)
    ctx.getOnReconnectGaveUp()?.(record.id)
    ctx.getOnReconnect()?.({
      sessionId: record.id,
      phase: 'gave-up',
      message: `已自动重试 ${max} 次仍未成功，请检查网络或手动重连`,
      attempt: attempt - 1
    })
    return
  }

  const connectionId = record.connectionId
  const title = record.connectionName
  const pendingSize = ctx.pendingSizes.get(record.id)
  ctx.pendingSizes.delete(record.id)
  const cols = pendingSize?.cols ?? record.cols
  const rows = pendingSize?.rows ?? record.rows

  const delaySec = Math.min(2 ** (attempt - 1), 30)
  const prev = ctx.reconnectState.get(record.id)
  if (prev?.timer) clearTimeout(prev.timer)
  const entry = {
    attempt,
    connectionId,
    title,
    cols,
    rows,
    timer: undefined as NodeJS.Timeout | undefined
  }
  ctx.reconnectState.set(record.id, entry)
  // reconnectState 已接棒，isReconnecting 从这一刻起靠它，标记可以摘了
  ctx.pendingReconnect.delete(record.id)

  ctx.getOnReconnect()?.({
    sessionId: record.id,
    phase: 'scheduled',
    message: `连接已断开，${delaySec} 秒后自动重连（第 ${attempt}/${max} 次）`,
    attempt
  })

  const timer = setTimeout(() => {
    void runReconnect(ctx, record.id)
  }, delaySec * 1000)
  timer.unref?.()
  if (ctx.reconnectState.get(record.id) === entry) entry.timer = timer
  else clearTimeout(timer)
}

/** 真正执行一次重连；成功后清空状态，失败则排下一次 */
export async function runReconnect(ctx: ReconnectContext, sessionId: string): Promise<void> {
  const st = ctx.reconnectState.get(sessionId)
  if (!st) return
  const epoch = ctx.reconnectEpoch.get(sessionId) ?? 0

  ctx.getOnReconnect()?.({
    sessionId,
    phase: 'connecting',
    message: `正在重连（第 ${st.attempt} 次）…`,
    attempt: st.attempt
  })

  try {
    await ctx.open(sessionId, st.connectionId, st.cols, st.rows)
    if ((ctx.reconnectEpoch.get(sessionId) ?? 0) !== epoch) return
    if (ctx.statusOf(sessionId) !== 'connected') return
    ctx.reconnectState.delete(sessionId)
    ctx.getOnReconnect()?.({
      sessionId,
      phase: 'restored',
      message: '已自动重连',
      attempt: st.attempt
    })
    return
  } catch (err) {
    if ((ctx.reconnectEpoch.get(sessionId) ?? 0) !== epoch) return
    const message = err instanceof Error ? err.message : String(err)
    ctx.getOnReconnect()?.({
      sessionId,
      phase: 'failed',
      message: `重连失败：${message}`,
      attempt: st.attempt
    })
    await scheduleReconnectFromState(ctx, sessionId)
  }
}

/** record 已销毁时用快照继续排重试 */
export async function scheduleReconnectFromState(
  ctx: ReconnectContext,
  sessionId: string
): Promise<void> {
  const st = ctx.reconnectState.get(sessionId)
  if (!st) return
  const epoch = ctx.reconnectEpoch.get(sessionId) ?? 0

  let settings: AppSettings
  try {
    settings = await getSettings()
  } catch {
    if ((ctx.reconnectEpoch.get(sessionId) ?? 0) === epoch) {
      ctx.reconnectState.delete(sessionId)
      ctx.pendingReconnect.delete(sessionId)
      ctx.getOnReconnectGaveUp()?.(sessionId)
    }
    return
  }
  if ((ctx.reconnectEpoch.get(sessionId) ?? 0) !== epoch) return
  if (!ctx.reconnectState.has(sessionId)) return
  if (settings.autoReconnect === false) {
    ctx.reconnectState.delete(sessionId)
    ctx.pendingReconnect.delete(sessionId)
    ctx.getOnReconnectGaveUp()?.(sessionId)
    return
  }

  const max = Math.max(1, Math.min(settings.autoReconnectMax ?? 5, 20))
  const attempt = st.attempt + 1
  if (attempt > max) {
    ctx.reconnectState.delete(sessionId)
    ctx.pendingReconnect.delete(sessionId)
    ctx.getOnReconnectGaveUp()?.(sessionId)
    ctx.getOnReconnect()?.({
      sessionId,
      phase: 'gave-up',
      message: `已自动重试 ${max} 次仍未成功，请检查网络或手动重连`,
      attempt: st.attempt
    })
    return
  }

  const delaySec = Math.min(2 ** (attempt - 1), 30)
  if (st.timer) clearTimeout(st.timer)
  const entry = { ...st, attempt, timer: undefined as NodeJS.Timeout | undefined }
  ctx.reconnectState.set(sessionId, entry)
  ctx.getOnReconnect()?.({
    sessionId,
    phase: 'scheduled',
    message: `${delaySec} 秒后重试（第 ${attempt}/${max} 次）`,
    attempt
  })

  const timer = setTimeout(() => void runReconnect(ctx, sessionId), delaySec * 1000)
  timer.unref?.()
  if (ctx.reconnectState.get(sessionId) === entry) entry.timer = timer
  else clearTimeout(timer)
}

/** 取消自动重连（用户主动关闭标签、手动点重连、或连接成功时调用） */
export function cancelReconnect(ctx: ReconnectContext, sessionId: string): void {
  // 无论当前有没有重连状态都递增作废计数，避免漏掉正在 await getSettings() 的重连
  ctx.reconnectEpoch.set(sessionId, (ctx.reconnectEpoch.get(sessionId) ?? 0) + 1)
  const hadPending = ctx.pendingReconnect.delete(sessionId)
  ctx.pendingSizes.delete(sessionId)
  const st = ctx.reconnectState.get(sessionId)
  if (!st) {
    if (hadPending) ctx.getOnReconnectGaveUp()?.(sessionId)
    return
  }
  if (st.timer) clearTimeout(st.timer)
  ctx.reconnectState.delete(sessionId)
  ctx.getOnReconnectGaveUp()?.(sessionId)
}
