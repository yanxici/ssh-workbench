import type { Client, ConnectConfig } from 'ssh2'
import type { AppSettings, ConnStatus, Connection } from '@shared/types'
import { SshTransport } from '../../transport/sshTransport'
import { getConnection, getSettings, touchConnection } from '../../store/repository'
import { recordError } from '../../store/errorLog'
import { getSecret } from '../../store/vault'
import { recorder } from '../recorder'
import { trzszManager } from '../trzszBridge'
import { zmodemManager } from '../zmodemBridge'
import {
  buildConnectConfig,
  connectClient,
  connectWithOptionalProxy,
  forwardThrough,
  humanizeConnectError,
  takeHostKeyMismatch
} from '../connectConfig'
import {
  HOSTKEY_MESSAGE_PREFIX,
  READY_TIMEOUT_MS,
  createSessionRecord,
  type ConnectOpsContext,
  type ReadyWaiter,
  type SessionRecord
} from './types'

/**
 * 指纹冲突的统一措辞。
 * isJump 决定主语是「跳板机」还是「目标机」，避免把跳板机指纹冲突归咎到目标主机。
 */
export function hostKeyMismatchMessage(
  conn: { host: string; port: number },
  mismatch: { actual: string; known: string | null },
  isJump: boolean
): string {
  const who = isJump ? HOSTKEY_MESSAGE_PREFIX : '主机指纹已变化'
  const where = isJump ? '跳板机' : '设备'
  const tip = isJump
    ? '请到 设置 → 已知主机指纹 找到这台跳板机，确认新指纹后再连接。'
    : '若设备确实重装系统或升级过固件，请到 设置 → 已知主机指纹 点该记录上的指纹按钮确认更新。'
  return (
    `${who}（${conn.host}:${conn.port}）\n` +
    `记录中：${mismatch.known ?? '（无）'}\n` +
    `${where}当前：${mismatch.actual}\n` +
    tip
  )
}

export function describeError(err: unknown, conn: Connection): string {
  const raw = err instanceof Error ? err.message : String(err)
  // 跳板机指纹冲突已在 connectThroughJumps 里成文，别再套一层目标机的措辞
  if (raw.startsWith(HOSTKEY_MESSAGE_PREFIX)) return raw
  if (/host key|verif|Host denied/i.test(raw)) {
    const mismatch = takeHostKeyMismatch(conn.host, conn.port)
    if (mismatch) {
      return hostKeyMismatchMessage(conn, mismatch, false)
    }
    return `主机指纹校验未通过（${conn.host}:${conn.port}）。若设备已重装或固件升级导致密钥变化，请在 设置 → 已知主机 中更新该记录后重试。`
  }
  return humanizeConnectError(raw)
}

/**
 * 关掉主连接与整条跳板链。
 * client 允许为空：跳到一半失败时 record.client 还是 undefined，
 * 但 jumpClients 里已经有连上的跳板机，必须照样关掉。
 */
export function endQuietly(client: Client | null | undefined, jumps: Client[]): void {
  for (const c of [...(client ? [client] : []), ...jumps]) {
    try {
      // end() 之后 ssh2 仍可能派发迟到的 'error'，监听为 0 会触发 uncaughtException
      if (c.listenerCount('error') === 0) c.on('error', () => {})
      c.end()
    } catch {
      /* ignore */
    }
  }
}

/** 逐跳建立 ProxyJump 链，返回最终到目标主机的连接 */
export async function connectThroughJumps(
  ctx: ConnectOpsContext,
  record: SessionRecord,
  target: Connection,
  targetCfg: ConnectConfig,
  settings: AppSettings,
  targetProxyPassword?: string
): Promise<Client> {
  let prev: Client | null = null

  for (const jumpId of target.proxyJump ?? []) {
    // 每一跳开始前先看标签还在不在（R-H16），避免中途关标签后继续建链泄漏 Client
    if (record.closed) throw new Error('会话已关闭')
    const jumpConn = await getConnection(jumpId)
    if (!jumpConn) throw new Error(`跳板机连接不存在（id: ${jumpId}）`)
    const jumpSecret = await getSecret(jumpId)
    const jumpCfg = await buildConnectConfig(jumpConn, jumpSecret, settings)

    let client: Client
    try {
      if (!prev) {
        // 第一跳：目标连接配置的代理作用于它（后续跳走 SSH 隧道）
        client = await connectWithOptionalProxy(jumpCfg, {
          host: jumpConn.host,
          port: jumpConn.port,
          proxy: target.proxy,
          proxyPassword: targetProxyPassword
        })
      } else {
        const tunnel = await forwardThrough(prev, jumpConn.host, jumpConn.port)
        client = await connectClient(jumpCfg, tunnel)
      }
    } catch (err) {
      // 仅在错误文本像主机密钥校验失败时才查跳板机冲突表，避免把超时/密码错误报成指纹冲突
      const raw = err instanceof Error ? err.message : String(err)
      if (/host key|verif|Host denied/i.test(raw)) {
        const hint = takeHostKeyMismatch(jumpConn.host, jumpConn.port)
        if (hint) {
          throw new Error(hostKeyMismatchMessage(jumpConn, hint, true))
        }
      }
      // 建链失败时，已建立的跳板机连接必须被清理（调用方的 openSsh 会 endQuietly）
      throw new Error(`跳板机 ${jumpConn.host}:${jumpConn.port} 连接失败：${humanizeConnectError(raw)}`)
    }
    // 跳板机 Client 必须绑 'error'，避免网络抖动时 ssh2 抛出未捕获异常（R-C4）
    client.on('error', (err: Error) => {
      if (record.closed || record.closedByUser) return
      void recordError({
        level: 'warn',
        source: 'session',
        title: `跳板机 ${jumpConn.host}:${jumpConn.port} 运行期异常`,
        detail: err.message
      })
      // 跳板机运行期错误会导致整条链路不可用，触发主连接清理
      ctx.teardown(record, 'error', `跳板机 ${jumpConn.host}:${jumpConn.port} 异常：${err.message}`)
    })
    client.on('close', () => {
      // 只报意外掉线；用户主动关或会话已 teardown 属于正常收尾
      if (record.closedByUser || record.closed) return
      void recordError({
        level: 'warn',
        source: 'session',
        title: `跳板机 ${jumpConn.host}:${jumpConn.port} 连接已关闭`
      })
      // 跳板机意外断开会导致整条链路不可用，触发主连接清理
      ctx.teardown(record, 'disconnected', `跳板机 ${jumpConn.host}:${jumpConn.port} 已断开`)
    })
    if (record.closed) {
      endQuietly(client, [])
      throw new Error('会话已关闭')
    }
    record.jumpClients.push(client)
    prev = client
  }

  if (!prev) {
    return connectWithOptionalProxy(targetCfg, {
      host: target.host,
      port: target.port,
      proxy: target.proxy,
      proxyPassword: targetProxyPassword
    })
  }
  const tunnel = await forwardThrough(prev, target.host, target.port)
  return connectClient(targetCfg, tunnel)
}

/** 连接建立后的掉线处理 */
export function wireClientEvents(ctx: ConnectOpsContext, record: SessionRecord): void {
  const client = record.client
  if (!client) return
  const onClose = (): void => {
    if (!record.closedByUser) ctx.teardown(record, 'disconnected')
  }
  const onError = (err: Error): void => {
    if (!record.closedByUser) ctx.teardown(record, 'error', err.message)
  }
  client.on('close', onClose)
  client.on('error', onError)
  record.offClient = () => {
    client.off('close', onClose)
    client.off('error', onError)
  }
}

/** 建立 SSH 会话与交互式 shell */
export async function openSsh(
  ctx: ConnectOpsContext,
  sessionId: string,
  connectionId: string,
  conn: Connection,
  secret: Awaited<ReturnType<typeof getSecret>>,
  settings: AppSettings,
  cols: number,
  rows: number
): Promise<void> {
  const record = createSessionRecord({
    id: sessionId,
    connectionId,
    connectionName: conn.name,
    kind: 'ssh',
    host: conn.host,
    username: conn.username,
    target: `${conn.username}@${conn.host}`,
    cols,
    rows
  })
  ctx.sessions.set(sessionId, record)
  ctx.emitStatus(record, 'connecting', undefined, 'tcp')

  try {
    const cfg = await buildConnectConfig(conn, secret, settings)
    ctx.emitStatus(record, 'connecting', undefined, 'handshake')
    const useJump = conn.proxyJump && conn.proxyJump.length > 0
    if (useJump) ctx.emitStatus(record, 'connecting', undefined, 'jump')
    const client = useJump
      ? await connectThroughJumps(ctx, record, conn, cfg, settings, secret.proxyPassword)
      : await connectWithOptionalProxy(cfg, {
          host: conn.host,
          port: conn.port,
          proxy: conn.proxy,
          proxyPassword: secret.proxyPassword
        })

    if (record.closed) {
      endQuietly(client, record.jumpClients)
      record.jumpClients = []
      return
    }

    client.setMaxListeners(0)
    record.client = client
    wireClientEvents(ctx, record)
    ctx.emitStatus(record, 'connecting', undefined, 'shell')

    const transport = new SshTransport(
      { getClient: () => Promise.resolve(client) },
      ctx.transportEvents(record)
    )
    record.transport = transport
    await transport.open({ cols: record.cols, rows: record.rows })
    ctx.emitStatus(record, 'connected')
    // 交互式提示符绝对优先：等 connected 广播出去并让出 300ms 后再在后台预热 SFTP
    const prewarmTimer = setTimeout(() => {
      if (!record.closed) void ctx.prewarmSftp(record.id)
    }, 300)
    prewarmTimer.unref?.()
    ctx.getOnConnected()?.(record.id, connectionId, ctx.reconnectState.has(record.id))

    await touchConnection(connectionId)
    if (record.closed) return
    if (settings.latencyProbe) ctx.ensureProbeTicker()

    if (settings.autoLog) {
      void recorder
        .start(sessionId, conn.name, record.cols, record.rows, {
          plainText: settings.logPlainText,
          timestamp: settings.logTimestamp
        })
        .catch(() => {})
    }
  } catch (err) {
    const message = describeError(err, conn)
    if (record.closed) {
      endQuietly(record.client, record.jumpClients)
      record.client = undefined
      record.jumpClients = []
      throw new Error(message)
    }
    ctx.failRecord(record, message)
    throw new Error(message)
  }
}

/** 在已建立的 SSH 连接上再开一个交互式 shell，共享底层连接 */
export async function openShell(
  ctx: ConnectOpsContext,
  sessionId: string,
  connectionId: string,
  hostSessionId: string,
  cols: number,
  rows: number
): Promise<void> {
  if (ctx.sessions.has(sessionId)) return
  const host = ctx.sessions.get(hostSessionId)
  if (!host || host.status !== 'connected' || host.closed) {
    throw new Error('所属会话未连接，无法在其上新建终端')
  }
  if (host.connectionId !== connectionId) throw new Error('终端与所属会话的连接不一致')
  if (host.kind !== 'ssh' || !host.client) {
    throw new Error('串口会话不支持多终端，请直接使用当前终端')
  }

  const record = createSessionRecord({
    id: sessionId,
    connectionId: host.connectionId,
    connectionName: host.connectionName,
    kind: 'ssh',
    host: host.host,
    username: host.username,
    target: host.target,
    cols,
    rows,
    latencyMs: host.latencyMs
  })
  record.client = host.client
  record.jumpClients = host.jumpClients
  record.shared = host.shared
  record.shared.refs++
  ctx.sessions.set(sessionId, record)
  ctx.emitStatus(record, 'connecting')

  try {
    wireClientEvents(ctx, record)
    const client = host.client
    const transport = new SshTransport(
      { getClient: () => Promise.resolve(client) },
      ctx.transportEvents(record)
    )
    record.transport = transport
    await transport.open({ cols: record.cols, rows: record.rows })
    ctx.emitStatus(record, 'connected')
    void ctx.prewarmSftp(record.id)

    const settings = await getSettings()
    if (settings.autoLog && !record.closed) {
      void recorder
        .start(sessionId, record.connectionName, record.cols, record.rows, {
          plainText: settings.logPlainText,
          timestamp: settings.logTimestamp
        })
        .catch(() => {})
    }
  } catch (err) {
    const message = humanizeConnectError(err instanceof Error ? err.message : String(err))
    if (record.closed) throw new Error(message)
    ctx.failRecord(record, message)
    throw new Error(message)
  }
}

export function waitUntilReady(
  sessions: Map<string, SessionRecord>,
  readyWaiters: Map<string, Set<ReadyWaiter>>,
  sessionId: string,
  timeoutMs = READY_TIMEOUT_MS
): Promise<void> {
  const record = sessions.get(sessionId)
  if (!record) return Promise.reject(new Error('会话不存在或已断开，请先打开 SSH 连接'))
  if (record.status === 'connected') return Promise.resolve()
  if (record.status === 'error') return Promise.reject(new Error(record.error ?? '会话连接失败'))
  if (record.status === 'disconnected') return Promise.reject(new Error('会话已断开'))

  return new Promise<void>((resolve, reject) => {
    const waiter: ReadyWaiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        removeReadyWaiter(readyWaiters, sessionId, waiter)
        reject(new Error('等待会话就绪超时，设备响应较慢，请稍后重试'))
      }, timeoutMs)
    }
    const set = readyWaiters.get(sessionId) ?? new Set<ReadyWaiter>()
    set.add(waiter)
    readyWaiters.set(sessionId, set)
  })
}

export function settleReadyWaiters(
  readyWaiters: Map<string, Set<ReadyWaiter>>,
  sessionId: string,
  status: ConnStatus,
  error?: string
): void {
  const set = readyWaiters.get(sessionId)
  if (!set || set.size === 0) return
  if (status !== 'connected' && status !== 'error' && status !== 'disconnected') return
  readyWaiters.delete(sessionId)
  for (const waiter of set) {
    clearTimeout(waiter.timer)
    if (status === 'connected') {
      waiter.resolve()
    } else {
      waiter.reject(new Error(error ?? (status === 'error' ? '会话连接失败' : '会话已断开')))
    }
  }
}

function removeReadyWaiter(
  readyWaiters: Map<string, Set<ReadyWaiter>>,
  sessionId: string,
  waiter: ReadyWaiter
): void {
  const set = readyWaiters.get(sessionId)
  if (!set) return
  set.delete(waiter)
  if (set.size === 0) readyWaiters.delete(sessionId)
}

export function cleanupRecord(
  sessions: Map<string, SessionRecord>,
  stopProbe: () => void,
  record: SessionRecord
): void {
  if (record.cleaned) return
  record.cleaned = true
  zmodemManager.drop(record.id)
  trzszManager.drop(record.id)
  if (record.flushTimer) clearTimeout(record.flushTimer)
  record.flushTimer = undefined
  record.probedAt = undefined
  record.probing = false
  let live = 0
  for (const r of sessions.values()) if (!r.closed) live++
  if (live === 0) stopProbe()

  record.transport?.close()
  record.shared.refs--
  if (record.shared.refs > 0) {
    record.offClient?.()
  } else {
    endQuietly(record.client, record.jumpClients)
    record.jumpClients.length = 0
  }
  record.jumpClients = []
}
