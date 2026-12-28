import type { AppSettings, Connection, SerialConfig } from '@shared/types'
import { describeSerialTarget } from '@shared/serialDisplay'
import { resolveSerialPath } from '../../transport/serialResolve'
import { clearSerialPathPending, markSerialPathPending, touchConnection } from '../../store/repository'
import { recorder } from '../recorder'
import type { SerialOpsContext } from './types'

/** 串口会话：解析端口 → 打开 → 广播 connected。没有握手，成功与否在一次 open 内定论 */
export async function openSerial(
  ctx: SerialOpsContext,
  sessionId: string,
  connectionId: string,
  conn: Connection,
  settings: AppSettings,
  cols: number,
  rows: number,
  override?: SerialConfig
): Promise<void> {
  // 浅拷贝避免就地改掉 store 里的连接对象；热插拔恢复时沿用断开前在线改过的波特率
  const cfg = override ? { ...override } : conn.serial ? { ...conn.serial } : undefined
  const record = ctx.newRecord({
    id: sessionId,
    connectionId,
    connectionName: conn.name,
    kind: 'serial',
    host: '',
    username: '',
    target: '',
    cols,
    rows,
    serialConfig: cfg ? { ...cfg } : undefined
  })
  // 不预先造 transport：端口解析通过后再创建，避免 cleanup 去关从未打开的句柄
  ctx.sessions.set(sessionId, record)
  ctx.emitStatus(record, 'connecting')

  try {
    if (!cfg) throw new Error('串口连接缺少参数配置')
    if (!cfg.path) throw new Error('未选择串口端口，请先在连接设置里选择')

    // 端口重解析：有 USB 身份时按身份找回同一台设备，找不到则报错并置 pathPending
    const ports = await ctx.listPorts()
    const resolved = resolveSerialPath(cfg, ports)
    if (!resolved.ok) {
      cfg.pathPending = true
      await markSerialPathPending(connectionId).catch(() => {})
      throw new Error(
        resolved.reason === 'ambiguous'
          ? `有 ${resolved.candidates.length} 个串口匹配同一台设备（${resolved.candidates.map((c) => c.path).join(' / ')}），请重新选择端口`
          : `串口 ${cfg.path} 当前不存在，设备可能已拔出或端口号已变化，请重新选择端口`
      )
    }
    if (resolved.path !== cfg.path) {
      cfg.path = resolved.path
      if (record.serialConfig) record.serialConfig.path = resolved.path
    }

    // 解析端口期间用户可能已关标签，必须提前返回防止永久占着 COM 口
    if (record.closed) return

    record.target = describeSerialTarget(cfg)
    const transport = ctx.makeSerialTransport(cfg, ctx.transportEvents(record))
    record.transport = transport
    await transport.open({ cols, rows })

    if (record.closed) return

    if (conn.serial?.pathPending === true || (conn.serial && resolved.path !== conn.serial.path)) {
      await clearSerialPathPending(connectionId, resolved.path).catch(() => {})
    }
    await touchConnection(connectionId)
    if (record.closed) return
    if (settings.autoLog) {
      void recorder
        .start(sessionId, conn.name, record.cols, record.rows, {
          plainText: settings.logPlainText,
          timestamp: settings.logTimestamp
        })
        .catch(() => {})
    }
    ctx.serialWaiting.delete(sessionId)
    ctx.pendingSizes.delete(sessionId)
    ctx.emitStatus(record, 'connected')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (record.closed) throw new Error(message)
    ctx.failRecord(record, message)
    throw new Error(message)
  }
}

/**
 * 取出这个会话的串口传输层。
 * 用能力探测而非 instanceof，便于测试注入的假传输层直接驱动。
 */
export function requireSerialTransport(
  ctx: Pick<SerialOpsContext, 'sessions'>,
  sessionId: string
): {
  setBaudRate?: (baud: number) => Promise<number>
  sendBreak?: (ms?: number) => Promise<void>
} {
  const record = ctx.sessions.get(sessionId)
  if (!record) throw new Error('会话不存在或已断开，请先打开连接')
  if (record.kind !== 'serial') throw new Error('只有串口会话可以切换波特率或发 BREAK')
  const transport = record.transport as unknown as {
    setBaudRate?: (baud: number) => Promise<number>
    sendBreak?: (ms?: number) => Promise<void>
  }
  if (!transport) throw new Error('串口尚未打开，请稍后重试')
  return transport
}

/**
 * 在线切换波特率，成功后同步写回 serialConfig 快照并重算显示名。
 */
export async function setSerialBaudRate(
  ctx: Pick<SerialOpsContext, 'sessions'>,
  sessionId: string,
  baudRate: number
): Promise<number> {
  const record = ctx.sessions.get(sessionId)
  if (!record) throw new Error('会话不存在或已断开，请先打开连接')
  if (record.status !== 'connected') throw new Error('串口尚未连接，请先打开会话')
  const transport = requireSerialTransport(ctx, sessionId)
  if (typeof transport.setBaudRate !== 'function') {
    throw new Error('当前串口传输层不支持在线改波特率')
  }
  const applied = await transport.setBaudRate(baudRate)
  if (record.serialConfig) {
    record.serialConfig.baudRate = applied
    record.target = describeSerialTarget(record.serialConfig)
  }
  return applied
}

/** 发 BREAK。时长由界面给（默认 250ms），传输层负责夹到 50..2000 */
export async function sendSerialBreak(
  ctx: Pick<SerialOpsContext, 'sessions'>,
  sessionId: string,
  durationMs?: number
): Promise<void> {
  const record = ctx.sessions.get(sessionId)
  if (!record) throw new Error('会话不存在或已断开，请先打开连接')
  if (record.status !== 'connected') throw new Error('串口尚未连接，请先打开会话')
  const transport = requireSerialTransport(ctx, sessionId)
  if (typeof transport.sendBreak !== 'function') {
    throw new Error('当前串口传输层不支持发送 BREAK')
  }
  await transport.sendBreak(durationMs)
}
