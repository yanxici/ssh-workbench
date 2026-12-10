import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { startDynamic } from './dynamicSocks5'
import { listenEphemeral, startLocal } from './localForward'
import { startRemote } from './remoteForward'
import { configOf, releaseResources, snapshot } from './runtime'
import type { TunnelContext, TunnelRuntime, TunnelSessionClosedReason } from './types'

export async function startTunnel(
  ctx: TunnelContext,
  tunnelId: string,
  sessionId: string
): Promise<TunnelRuntimeInfo> {
  const { sessionManager, getTunnel, handleSocks5 } = ctx.deps
  const existing = ctx.runtimes.get(tunnelId)
  if (existing) {
    if (
      (existing.status === 'active' || existing.status === 'starting') &&
      existing.sessionId === sessionId
    ) {
      return snapshot(existing)
    }
    // 换会话 / 从 stopped、error、reconnecting 重来：先摘干净旧资源再重建
    releaseResources(existing)
  }
  /*
   * 用户点了「启动」——这是明确表达「我要它跑」，与之前那次手动停止无关了。
   * 不擦掉这条记忆的话，手动停过一次的 autoStart 隧道之后连手动都拉不动：
   * 每次 start 都能成功，但下一次重连时它又会被当成「用户关过」而跳过。
   */
  ctx.manuallyStopped.get(sessionId)?.delete(tunnelId)

  const runtime: TunnelRuntime = {
    tunnelId,
    sessionId,
    sessionTitle: sessionManager.list().find((s) => s.id === sessionId)?.title,
    status: 'starting',
    connectionCount: 0,
    sockets: new Set(),
    channels: new Set()
  }
  /*
   * 先占位再 await。
   *
   * 并发双调是常态（autoStart 在会话就绪后自动拉起 + 用户同时手点「启动」）。
   * 不占位的话两次调用都读不到 existing，各自 await getTunnel 回来后再各写一次
   * runtimes：后写的那份把先写的顶掉，而先写的那份已经 bind 了 net.Server，
   * 于是端口被一个 Map 里再也找不到的 runtime 占死（没有入口能关），
   * 后来的那次启动还会收到假的 EADDRINUSE。占位后第二次调用在开头的
   * existing 分支就看见 'starting' 直接返回同一份快照。
   */
  ctx.runtimes.set(tunnelId, runtime)
  ctx.emit(runtime)

  let config: TunnelConfig | undefined
  try {
    config = await getTunnel(tunnelId)
  } catch {
    config = undefined
  }
  if (!config) {
    // 配置读不出来（被删 / 磁盘错误）：别在列表里留一条点不动的错误行
    if (ctx.runtimes.get(tunnelId) === runtime) ctx.runtimes.delete(tunnelId)
    runtime.status = 'error'
    runtime.error = '隧道配置不存在，可能已被删除'
    ctx.emit(runtime)
    throw new Error('隧道配置不存在，可能已被删除')
  }

  try {
    await sessionManager.waitUntilReady(sessionId)
    // 等会话就绪期间用户可能已经点了停止：认准「本 runtime 还是当前那条」
    if (ctx.runtimes.get(tunnelId) !== runtime || runtime.stale) return snapshot(runtime)
    const client = sessionManager.getClient(sessionId)
    if (!client) throw new Error('会话不存在或已断开，请先打开 SSH 连接')
    runtime.client = client
    runtime.sessionTitle = sessionManager.list().find((s) => s.id === sessionId)?.title

    if (config.type === 'local') {
      await startLocal(runtime, config, client, config.bindPort, ctx.emit)
    } else if (config.type === 'dynamic') {
      await startDynamic(runtime, config, client, handleSocks5, ctx.emit)
    } else {
      await startRemote(runtime, config, client)
    }

    if (ctx.runtimes.get(tunnelId) !== runtime || runtime.stale) {
      // 监听已经建好了但没人要了：当场释放，别留下关不掉的端口
      releaseResources(runtime)
      return snapshot(runtime)
    }
    runtime.status = 'active'
    runtime.startedAt = Date.now()
    runtime.error = undefined
    runtime.resumeOnReconnect = false
  } catch (err) {
    /*
     * 失败可能只是「我们自己被取消了」：用户等会话就绪期间点了停止，
     * 或者这条 runtime 已被后一次 start 顶掉。此时把状态改成 error 再 emit，
     * 会把用户刚点的「已停止」翻回错误态，已 dispose 的隧道也会被推回前端。
     */
    if (runtime.stale || ctx.runtimes.get(tunnelId) !== runtime) return snapshot(runtime)
    runtime.status = 'error'
    runtime.error = err instanceof Error ? err.message : String(err)
    releaseResources(runtime)
  }

  ctx.emit(runtime)
  return snapshot(runtime)
}

/**
 * 停止并**彻底移除**运行时（配置被删除时用这个）。
 *
 * stop() 会保留 runtime 只为让 UI 显示「已停止」状态 —— 配置还在，
 * 用户随时能再启动。但配置被删掉之后，留着 runtime 就是幽灵：
 * TUNNEL_LIST 已经列不出这条配置，用户界面上再也找不到入口去关它，
 * 而 net.Server 还在监听本机端口、forwardIn 还绑在远端，
 * 只能重启应用才能释放。-D 类型尤其危险：一个关不掉的 SOCKS5 监听。
 */
export function disposeTunnel(ctx: TunnelContext, tunnelId: string): void {
  const runtime = ctx.runtimes.get(tunnelId)
  if (!runtime) return
  releaseResources(runtime)
  runtime.status = 'stopped'
  ctx.emit(runtime)
  ctx.runtimes.delete(tunnelId)
}

/**
 * 手动停止。
 *
 * 与 dispose 的差别不只是「留不留 runtime」：这里是用户明确表达
 * 「这条我不想跑」，所以要两件事都做到 ——
 *   1. 清掉 resumeOnReconnect，断线重连后不会自己爬起来；
 *   2. 持久隧道记进 manuallyStopped，重连成功时的 autoStart 也跳过它。
 * 临时转发没有「配置」可留，直接删运行时并推 removed。
 */
export function stopTunnel(ctx: TunnelContext, tunnelId: string): void {
  const runtime = ctx.runtimes.get(tunnelId)
  if (!runtime) return
  runtime.resumeOnReconnect = false
  if (runtime.ephemeral) {
    releaseResources(runtime)
    ctx.emit(runtime)
    ctx.emitRemoved(tunnelId)
    ctx.runtimes.delete(tunnelId)
    return
  }
  const stopped = ctx.manuallyStopped.get(runtime.sessionId) ?? new Set<string>()
  stopped.add(tunnelId)
  ctx.manuallyStopped.set(runtime.sessionId, stopped)
  releaseResources(runtime)
  runtime.status = 'stopped'
  runtime.error = undefined
  runtime.startedAt = undefined
  ctx.emit(runtime)
}

/**
 * 会话断开。
 *
 * 两种截然不同的结局，由 reason 决定：
 * - 意外断线且还会自动重连 → 全部挂起成 reconnecting，端口先释放（避免幽灵监听
 *   占着端口让重连后的自己起不来），等 onSessionConnected 再原地拉起；
 * - 用户关标签 / 断线但不重连 → 临时转发直接消失，持久隧道落 stopped / error。
 *
 * reason 缺省时按老语义务处理（error + 固定文案）：verify-tunnel.cjs 与
 * verify-tunnel-lifecycle.cjs 都在用单参调用，语义不能漂。
 */
export function onSessionClosed(
  ctx: TunnelContext,
  sessionId: string,
  reason?: TunnelSessionClosedReason
): void {
  const hang = Boolean(reason && !reason.byUser && reason.willReconnect)

  if (hang) {
    for (const runtime of ctx.runtimes.values()) {
      if (runtime.sessionId !== sessionId) continue
      if (runtime.status !== 'active' && runtime.status !== 'starting') continue
      releaseResources(runtime)
      runtime.status = 'reconnecting'
      runtime.error = '连接已断开，等待重连后自动恢复'
      runtime.resumeOnReconnect = true
      ctx.emit(runtime)
    }
    return
  }

  const byUser = Boolean(reason?.byUser)
  for (const runtime of [...ctx.runtimes.values()]) {
    if (runtime.sessionId !== sessionId) continue
    runtime.resumeOnReconnect = false
    releaseResources(runtime)
    if (runtime.ephemeral) {
      ctx.emit(runtime)
      ctx.emitRemoved(runtime.tunnelId)
      ctx.runtimes.delete(runtime.tunnelId)
      continue
    }
    runtime.status = byUser ? 'stopped' : 'error'
    runtime.error = byUser ? undefined : '会话已断开，隧道已停止'
    runtime.startedAt = byUser ? undefined : runtime.startedAt
    ctx.emit(runtime)
  }
  ctx.manuallyStopped.delete(sessionId)
}

/**
 * 会话连上了（首次连接或自动重连成功）。
 *
 * 两件事按顺序做，且都必须在拿到新 client 之后：
 *   1. 恢复挂起的隧道（resumeOnReconnect）—— 它们本来就该活着；
 *   2. 拉起 autoStart 的隧道 —— 用户表达过「连上就跑」。
 * 串口会话一律不进（红线）：串口没有 SSH 通道，隧道在语义上不存在。
 */
export async function onSessionConnected(
  ctx: TunnelContext,
  sessionId: string,
  connectionId: string,
  isReconnect: boolean
): Promise<void> {
  const { sessionManager, listTunnels } = ctx.deps
  let kind: string | undefined
  try {
    kind = sessionManager.kindOf(sessionId)
  } catch {
    kind = undefined
  }
  if (kind === 'serial') return
  if (kind === 'local') return

  for (const runtime of [...ctx.runtimes.values()]) {
    if (runtime.sessionId !== sessionId) continue
    if (!runtime.resumeOnReconnect) continue
    await restoreTunnel(ctx, runtime)
  }

  let configs: TunnelConfig[] = []
  try {
    configs = await listTunnels()
  } catch {
    configs = []
  }
  const stopped = ctx.manuallyStopped.get(sessionId)
  for (const config of configs) {
    if (config.autoStart !== true) continue
    if (!config.connectionId || config.connectionId !== connectionId) continue
    if (stopped?.has(config.id)) continue
    const current = ctx.runtimes.get(config.id)
    /*
     * 正在跑（或正在起）就跳过，不管挂在哪个会话上。
     * 旧实现多加了一条「sessionId 不同就跳过」，而关标签后 runtime 会以
     * 旧 sessionId、status='stopped' 一直留在表里 —— 于是同一连接第二次
     * 打开标签时，这条 autoStart 隧道被永久跳过，只有手动点启动才回来。
     * 未运行的 runtime 直接交给 start() 重建（它会先 releaseResources）。
     */
    if (current && (current.status === 'active' || current.status === 'starting')) continue
    try {
      await startTunnel(ctx, config.id, sessionId)
    } catch {
      /* 单条自启失败不该影响其它隧道；错误已经通过 status 事件下发 */
    }
  }
  void isReconnect
}

/** 重连彻底放弃：挂起的临时转发直接消失，持久隧道落 error 等用户处置 */
export function onReconnectGaveUp(ctx: TunnelContext, sessionId: string): void {
  for (const runtime of [...ctx.runtimes.values()]) {
    if (runtime.sessionId !== sessionId) continue
    if (!runtime.resumeOnReconnect) continue
    runtime.resumeOnReconnect = false
    releaseResources(runtime)
    if (runtime.ephemeral) {
      ctx.emit(runtime)
      ctx.emitRemoved(runtime.tunnelId)
      ctx.runtimes.delete(runtime.tunnelId)
      continue
    }
    runtime.status = 'error'
    runtime.error = '重连失败，隧道已停止'
    ctx.emit(runtime)
  }
}

/** 重连成功后把一条挂起的隧道重新拉起来（临时转发与持久隧道同一条路径） */
async function restoreTunnel(ctx: TunnelContext, runtime: TunnelRuntime): Promise<void> {
  const { sessionManager, getTunnel, handleSocks5 } = ctx.deps
  const config = await configOf(runtime, getTunnel)
  /*
   * configOf 是 await 的（持久隧道要回读 tunnels.json）。这期间用户完全可能
   * 已经 stop()/dispose() 掉这条隧道，或者它已被一条新的 runtime 顶掉。
   * 不在这里拦一道，下面的 `runtime.stale = false` 会把刚打上的作废标记擦掉，
   * 然后照原样把端口重新监听起来 —— 变成一个界面上已经不存在的幽灵监听。
   */
  if (ctx.runtimes.get(runtime.tunnelId) !== runtime || !runtime.resumeOnReconnect) return
  if (!config) {
    runtime.resumeOnReconnect = false
    runtime.status = 'error'
    runtime.error = '隧道配置不存在，可能已被删除'
    ctx.emit(runtime)
    return
  }
  /*
   * 重新武装：上一条生命周期（断线挂起 / 用户停止）在 releaseResources 里
   * 打过 stale 标记，不擦掉的话这次恢复会在 waitUntilReady 之后当作废处理
   * 直接返回，隧道永远停在 starting。
   */
  runtime.stale = false
  runtime.status = 'starting'
  ctx.emit(runtime)
  try {
    await sessionManager.waitUntilReady(runtime.sessionId)
    // 恢复也是异步的：等就绪期间用户可能 stop/dispose 了这条隧道
    if (runtime.stale || ctx.runtimes.get(runtime.tunnelId) !== runtime) return
    const client = sessionManager.getClient(runtime.sessionId)
    if (!client) throw new Error('会话不存在或已断开，请先打开 SSH 连接')
    runtime.client = client
    runtime.connectionCount = 0
    runtime.sessionTitle = sessionManager.list().find((s) => s.id === runtime.sessionId)?.title
    if (runtime.ephemeral && runtime.ephemeralConfig) {
      await listenEphemeral(runtime, config, client, runtime.ephemeralConfig.bindPort, ctx.emit)
    } else if (config.type === 'local') {
      await startLocal(runtime, config, client, config.bindPort, ctx.emit)
    } else if (config.type === 'dynamic') {
      await startDynamic(runtime, config, client, handleSocks5, ctx.emit)
    } else {
      await startRemote(runtime, config, client)
    }
    /*
     * 监听建好之后再确认一次归属。startLocal/startRemote 都是异步的
     * （listen 回调、forwardIn 往返），这期间用户点了停止就是停掉了；
     * 少了这一道，stop() 会看到「还没 bind」而直接返回，我们随后才把端口
     * 监听起来并标成 active —— 一个谁都关不掉的幽灵端口（-D 尤其危险）。
     */
    if (runtime.stale || ctx.runtimes.get(runtime.tunnelId) !== runtime) {
      releaseResources(runtime)
      return
    }
    runtime.status = 'active'
    runtime.startedAt = Date.now()
    runtime.error = undefined
    runtime.resumeOnReconnect = false
  } catch (err) {
    // 同上：取消导致的失败不该覆写成 error
    if (runtime.stale || ctx.runtimes.get(runtime.tunnelId) !== runtime) return
    runtime.status = 'error'
    runtime.error = err instanceof Error ? err.message : String(err)
    runtime.resumeOnReconnect = false
    releaseResources(runtime)
  }
  ctx.emit(runtime)
}
