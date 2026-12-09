import { randomUUID } from 'node:crypto'
import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { listenEphemeral } from './localForward'
import { releaseResources, snapshot } from './runtime'
import type { TunnelContext, TunnelRuntime } from './types'

/**
 * 会话级临时转发（远端端口探测后一键转发）。
 *
 * 端口策略：优先用目标端口（用户能从 URL 直接猜到映射关系），但低端口
 * （< 1024）在部分设备与本机上要特权，被占用更是常态 —— 这两种情况都
 * 回退到 0 让系统分配，再把真实端口写进 actualPort / ephemeralConfig，
 * 界面按 actualPort 展示。
 *
 * 绝不写 tunnels.json：这是「现在就看一眼」的东西，不是配置。
 */
export async function startQuickForward(
  ctx: TunnelContext,
  sessionId: string,
  input: { targetHost: string; targetPort: number; process?: string }
): Promise<TunnelRuntimeInfo> {
  if (!Number.isInteger(input.targetPort) || input.targetPort <= 0 || input.targetPort > 65535) {
    throw new Error('目标端口不合法')
  }
  const targetHost = input.targetHost || '127.0.0.1'
  // 双击 / 连点会在两次 IPC 之间各起一个 net.Server：同一个端口只可能抢到一个，
  // 另一个要么 EADDRINUSE（回退到随机端口），要么干脆抢到别的端口 —— 界面上就是
  // 两条一模一样的临时转发。同会话同目标已有可用条目时直接复用，不再新建监听。
  for (const existing of ctx.runtimes.values()) {
    if (existing.sessionId !== sessionId) continue
    if (existing.ephemeral !== true) continue
    if (existing.ephemeralConfig?.targetHost !== targetHost) continue
    if (existing.ephemeralConfig?.targetPort !== input.targetPort) continue
    if (
      existing.status !== 'active' &&
      existing.status !== 'starting' &&
      existing.status !== 'reconnecting'
    ) {
      continue
    }
    return snapshot(existing)
  }

  const { sessionManager } = ctx.deps
  const client = sessionManager.getClient(sessionId)
  if (!client) throw new Error('会话不存在或已断开，请先打开 SSH 连接')

  const tunnelId = 'ephemeral:' + randomUUID()
  const label = input.process ? input.process + ':' + input.targetPort : '临时转发 ' + input.targetPort
  const session = sessionManager.list().find((s) => s.id === sessionId)
  const config: TunnelConfig = {
    id: tunnelId,
    name: label,
    type: 'local',
    bindHost: '127.0.0.1',
    bindPort: input.targetPort,
    targetHost,
    targetPort: input.targetPort,
    connectionId: session?.connectionId,
    createdAt: Date.now(),
    updatedAt: Date.now()
  }
  const runtime: TunnelRuntime = {
    tunnelId,
    sessionId,
    sessionTitle: session?.title,
    status: 'starting',
    connectionCount: 0,
    sockets: new Set(),
    channels: new Set(),
    ephemeral: true,
    ephemeralConfig: {
      name: label,
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: input.targetPort,
      targetHost,
      targetPort: input.targetPort,
      process: input.process,
      connectionId: session?.connectionId
    }
  }
  ctx.runtimes.set(tunnelId, runtime)
  ctx.emit(runtime)

  try {
    runtime.client = client
    await listenEphemeral(runtime, config, client, input.targetPort, ctx.emit)
    if (runtime.stale || ctx.runtimes.get(tunnelId) !== runtime) {
      releaseResources(runtime)
      return snapshot(runtime)
    }
    runtime.status = 'active'
    runtime.startedAt = Date.now()
    runtime.error = undefined
  } catch (err) {
    runtime.status = 'error'
    runtime.error = err instanceof Error ? err.message : String(err)
    releaseResources(runtime)
    // 一个监听都没建起来的临时转发留在 runtimes 里只能变成永远点不动的错误行
    // （临时转发是内存对象，没有「删除」入口）。推一帧失败快照后立刻摘键，
    // 界面表现为「转发失败 → 行消失」，用户再按一次可以干净重试。
    const failed = snapshot(runtime)
    ctx.emit(runtime)
    ctx.runtimes.delete(tunnelId)
    ctx.emitRemoved(tunnelId)
    return failed
  }
  ctx.emit(runtime)
  return snapshot(runtime)
}

/**
 * 把临时转发「原地过户」成持久隧道。
 *
 * 关键在「原地」：不复用 start() 的重新监听路径，而是把现成的 server /
 * sockets / channels 直接换一个 Map 键。重新监听会留下两段窗口 ——
 * 先是旧端口释放（用户正在用的页面立刻断开），再抢端口（可能已被别人占走，
 * EADDRINUSE）。过户期间已建立的连接也必须活着，否则「存下来」这个动作会
 * 顺带打断用户手上的操作。
 */
export async function promoteQuickForward(
  ctx: TunnelContext,
  ephemeralId: string,
  customName?: string
): Promise<{ config: TunnelConfig; runtime: TunnelRuntimeInfo }> {
  const runtime = ctx.runtimes.get(ephemeralId)
  if (!runtime || !runtime.ephemeral || !runtime.ephemeralConfig) {
    throw new Error('临时转发不存在或已失效')
  }
  const snapshotCfg = runtime.ephemeralConfig
  const port = runtime.actualPort ?? snapshotCfg.bindPort
  const config = await ctx.deps.saveTunnel({
    name: customName?.trim() ? customName.trim() : snapshotCfg.name,
    type: 'local',
    bindHost: snapshotCfg.bindHost,
    bindPort: port,
    targetHost: snapshotCfg.targetHost,
    targetPort: snapshotCfg.targetPort,
    connectionId: snapshotCfg.connectionId
  })

  ctx.runtimes.delete(ephemeralId)
  runtime.tunnelId = config.id
  runtime.ephemeral = undefined
  runtime.ephemeralConfig = undefined
  runtime.actualPort = port
  ctx.runtimes.set(config.id, runtime)

  ctx.emitRemoved(ephemeralId)
  ctx.emit(runtime)
  return { config, runtime: snapshot(runtime) }
}
