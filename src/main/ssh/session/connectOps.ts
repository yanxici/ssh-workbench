import { sshConnectionPool, type SshHop, type SshPoolLease } from '../connectionPool'
import type { AppSettings, ConnStatus, Connection } from '@shared/types'
import { SshTransport } from '../../transport/sshTransport'
import { getConnection, getKnownHost, getSettings, touchConnection } from '../../store/repository'
import { recordError } from '../../store/errorLog'
import { getSecret } from '../../store/vault'
import { recorder } from '../recorder'
import { trzszManager } from '../trzszBridge'
import { zmodemManager } from '../zmodemBridge'
import {
  buildConnectConfig,
  humanizeConnectError,
  takeHostKeyMismatch,
  type HostKeyFailureReason
} from '../connectConfig'
import {
  HOSTKEY_MESSAGE_PREFIX,
  READY_TIMEOUT_MS,
  createSessionRecord,
  type ConnectOpsContext,
  type ReadyWaiter,
  type SessionRecord
} from './types'

const JUMP_REVOKED_PREFIX = '跳板机主机密钥已被吊销'
const JUMP_CERT_INVALID_PREFIX = '跳板机主机证书校验失败'

/**
 * 指纹冲突 / 吊销 / 证书无效的统一措辞。
 * isJump 决定主语是「跳板机」还是「目标机」，避免把跳板机问题归咎到目标主机。
 */
export function hostKeyMismatchMessage(
  conn: { host: string; port: number },
  mismatch: {
    actual: string
    known: string | null
    reason?: HostKeyFailureReason
    detail?: string
  },
  isJump: boolean
): string {
  const reason = mismatch.reason ?? 'mismatch'
  const where = isJump ? '跳板机' : '设备'
  if (reason === 'revoked') {
    const title = isJump ? JUMP_REVOKED_PREFIX : '主机密钥已被吊销'
    const detail = mismatch.detail ?? '命中 OpenSSH known_hosts 中的 @revoked 规则'
    return (
      `${title}（${conn.host}:${conn.port}）\n` +
      `${where}当前：${mismatch.actual}\n` +
      `原因：${detail}\n` +
      '该密钥已被显式吊销，禁止通过更新指纹绕过，请联系管理员核查。'
    )
  }
  if (reason === 'cert-invalid') {
    const title = isJump ? JUMP_CERT_INVALID_PREFIX : '主机证书校验失败'
    const detail = mismatch.detail ?? '服务端主机证书无效、已过期或与目标主机不匹配'
    return (
      `${title}（${conn.host}:${conn.port}）\n` +
      `${where}当前：${mismatch.actual}\n` +
      `原因：${detail}\n` +
      '请检查服务端主机证书与 ~/.ssh/known_hosts 的 @cert-authority 配置。'
    )
  }
  const who = isJump ? HOSTKEY_MESSAGE_PREFIX : '主机指纹已变化'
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
  // 跳板机指纹/吊销/证书错误已在 jumpError 里成文，别再套一层目标机的措辞
  if (
    raw.startsWith(HOSTKEY_MESSAGE_PREFIX) ||
    raw.startsWith(JUMP_REVOKED_PREFIX) ||
    raw.startsWith(JUMP_CERT_INVALID_PREFIX)
  ) {
    return raw
  }
  if (/host key|verif|Host denied/i.test(raw)) {
    const mismatch = takeHostKeyMismatch(conn.host, conn.port)
    if (mismatch) {
      return hostKeyMismatchMessage(conn, mismatch, false)
    }
    return `主机指纹校验未通过（${conn.host}:${conn.port}）。若设备已重装或固件升级导致密钥变化，请在 设置 → 已知主机 中更新该记录后重试。`
  }
  return humanizeConnectError(raw)
}

function jumpError(hop: SshHop, error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error)
  if (/host key|verif|Host denied/i.test(raw)) {
    const mismatch = takeHostKeyMismatch(hop.host, hop.port)
    if (mismatch) return new Error(hostKeyMismatchMessage(hop, mismatch, true))
  }
  return new Error(`跳板机 ${hop.host}:${hop.port} 连接失败：${humanizeConnectError(raw)}`)
}

async function buildHop(
  conn: Connection,
  secret: Awaited<ReturnType<typeof getSecret>>,
  settings: AppSettings
): Promise<SshHop> {
  // hostVerifier 会长期持有 target，只传校验所需的连接字段，避免捕获代理密码。
  const {
    host,
    port,
    username,
    authType,
    privateKeyPath,
    legacyAlgorithms,
    forwardAgent,
    compression
  } = conn
  const target = {
    host,
    port,
    username,
    authType,
    privateKeyPath,
    legacyAlgorithms,
    forwardAgent,
    compression
  }
  const hostKey = {
    fingerprint: settings.strictHostKey ? (await getKnownHost(host, port))?.fingerprint : undefined,
    async refresh() {
      hostKey.fingerprint = (await getKnownHost(host, port))?.fingerprint
    }
  }
  const hop: SshHop = {
    ...target,
    hostKey,
    config: {},
    strictHostKey: settings.strictHostKey,
    // 主线严格模式首次信任会写入已知主机，关闭校验时则仅本次有效。
    acceptOnce: !settings.strictHostKey
  }
  hop.config = await buildConnectConfig(target, secret, settings, (fingerprint, meta) => {
    // CA 信任的主机证书不落入 known-hosts.json，若本地无同指纹记录则绕过连接池，
    // 防止下次 acquire() 的 refresh() 与池内 trustedChain 永久失配。
    if (meta?.caTrusted && hostKey.fingerprint !== fingerprint) {
      hop.acceptOnce = true
    }
    hostKey.fingerprint = fingerprint
  })
  return hop
}

async function openChannel(
  ctx: ConnectOpsContext,
  record: SessionRecord,
  lease: SshPoolLease
): Promise<void> {
  record.lease = lease
  const client = lease.client
  record.client = client
  const transport = new SshTransport(
    { getClient: () => Promise.resolve(client) },
    ctx.transportEvents(record)
  )
  record.transport = transport
  // 握手期间的断线交给本次 open 处理，避免 teardown 抢先安排自动重连。
  if (lease.isDead()) throw new Error('SSH 连接已断开')
  const disconnected = new Promise<never>((_, reject) => {
    lease.observe((error) => reject(error ?? new Error('SSH 连接已断开')))
  })
  await Promise.race([transport.open({ cols: record.cols, rows: record.rows }), disconnected])
  if (record.closed) return
  if (lease.isDead()) throw new Error('SSH 连接已断开')
  lease.observe((error) => {
    if (!record.closed) ctx.teardown(record, error ? 'error' : 'disconnected', error?.message)
  })
}

function releaseChannel(record: SessionRecord): void {
  record.transport?.close()
  record.lease?.release()
  record.lease = undefined
  record.client = undefined
  record.transport = undefined
}

const CHANNEL_FAILURE = /MaxSessions|channel open fail|open failed|administratively prohibited|not connected|connection (?:lost|closed|reset)|ECONNRESET|EPIPE/i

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
    const target = await buildHop(conn, secret, settings)
    if (record.closed) return
    ctx.emitStatus(record, 'connecting', undefined, 'handshake')
    const chain: SshHop[] = []
    if (conn.proxyJump?.length) {
      ctx.emitStatus(record, 'connecting', undefined, 'jump')
      const seen = new Set<string>([connectionId])
      for (const id of conn.proxyJump) {
        if (record.closed) return
        if (seen.has(id)) throw new Error(`跳板机链路存在循环引用（id: ${id}）`)
        seen.add(id)
        const jump = await getConnection(id)
        if (!jump) throw new Error(`跳板机连接不存在（id: ${id}）`)
        if (jump.kind !== 'ssh') throw new Error(`跳板机「${jump.name}」不是 SSH 连接`)
        chain.push(await buildHop(jump, await getSecret(id), settings))
      }
    }
    chain.push(target)
    chain[0].proxy = conn.proxy
    chain[0].proxyPassword = secret.proxyPassword

    for (const forceFresh of [false, true]) {
      const lease = await sshConnectionPool.acquire(chain, {
        forceFresh,
        cancelled: () => record.closed,
        jumpError
      })
      if (record.closed) {
        lease.release()
        return
      }
      ctx.emitStatus(record, 'connecting', undefined, 'shell')
      try {
        await openChannel(ctx, record, lease)
        break
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        if (record.closed || !lease.isReused() || (!lease.isDead() && !CHANNEL_FAILURE.test(detail))) {
          throw error
        }
        releaseChannel(record)
        void recordError({
          level: 'warn',
          source: 'session',
          title: '复用 SSH 通道失败，改用独立连接重试',
          detail
        })
      }
    }
    if (record.closed) return
    ctx.emitStatus(record, 'connected')
    // 交互式提示符绝对优先：等 connected 广播出去并让出 300ms 后再在后台预热 SFTP
    record.prewarmTimer = setTimeout(() => {
      if (!record.closed) void ctx.prewarmSftp(record.id)
    }, 300)
    record.prewarmTimer.unref?.()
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
    if (record.closed) throw new Error(message)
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
    throw new Error(
      host.kind === 'local'
        ? '本地终端不支持复用 SSH 通道，请直接新建本地终端'
        : '串口会话不支持多终端，请直接使用当前终端'
    )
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
  if (!host.lease) throw new Error('所属会话未连接')
  ctx.sessions.set(sessionId, record)
  ctx.emitStatus(record, 'connecting')

  try {
    await openChannel(ctx, record, host.lease.clone())
    if (record.closed) return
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
  clearTimeout(record.prewarmTimer)
  zmodemManager.drop(record.id)
  trzszManager.drop(record.id)
  if (record.flushTimer) clearTimeout(record.flushTimer)
  record.flushTimer = undefined
  record.probedAt = undefined
  record.probing = false
  let live = 0
  for (const r of sessions.values()) if (!r.closed && r.kind === 'ssh') live++
  if (live === 0) stopProbe()

  releaseChannel(record)
}
