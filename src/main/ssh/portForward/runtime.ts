import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { removeReverseHandler } from './remoteForward'
import type { PortForwardDeps, TunnelRuntime } from './types'

export function snapshot(runtime: TunnelRuntime): TunnelRuntimeInfo {
  return {
    tunnelId: runtime.tunnelId,
    status: runtime.status,
    sessionId: runtime.sessionId,
    sessionTitle: runtime.sessionTitle,
    error: runtime.error,
    startedAt: runtime.startedAt,
    connectionCount: runtime.connectionCount,
    actualPort: runtime.actualPort,
    ephemeral: runtime.ephemeral,
    ephemeralConfig: runtime.ephemeralConfig
  }
}

/** 运行时对应的配置：临时转发来自内存快照，持久隧道回读 tunnels.json */
export async function configOf(
  runtime: TunnelRuntime,
  getTunnel: PortForwardDeps['getTunnel']
): Promise<TunnelConfig | null> {
  if (runtime.ephemeral && runtime.ephemeralConfig) {
    const e = runtime.ephemeralConfig
    return {
      id: runtime.tunnelId,
      name: e.name,
      type: 'local',
      bindHost: e.bindHost,
      bindPort: runtime.actualPort ?? e.bindPort,
      targetHost: e.targetHost,
      targetPort: e.targetPort,
      connectionId: e.connectionId,
      createdAt: 0,
      updatedAt: 0
    }
  }
  try {
    return (await getTunnel(runtime.tunnelId)) ?? null
  } catch {
    return null
  }
}

export function releaseResources(runtime: TunnelRuntime): void {
  // 作废标记：让还在 await 里的 start/restore 返回后不要再 bind
  runtime.stale = true
  if (runtime.server) {
    try {
      runtime.server.close()
    } catch {
      /* ignore */
    }
    runtime.server = undefined
  }
  if (runtime.client && runtime.reverseHandler) {
    removeReverseHandler(runtime.client, runtime.reverseHandler)
    runtime.reverseHandler = undefined
  }
  if (runtime.client && runtime.remoteBind) {
    const { host, port } = runtime.remoteBind
    try {
      runtime.client.unforwardIn(host, port, () => {})
    } catch {
      /* ignore */
    }
    runtime.remoteBind = undefined
  }
  for (const socket of runtime.sockets) {
    try {
      socket.destroy()
    } catch {
      /* ignore */
    }
  }
  for (const channel of runtime.channels) {
    try {
      channel.end()
    } catch {
      /* ignore */
    }
  }
  runtime.sockets.clear()
  runtime.channels.clear()
}
