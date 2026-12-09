import type { RemoteListeningPort, TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import type { useI18n } from '@/i18n'

export type TunnelTr = ReturnType<typeof useI18n>['t']

export interface PortForward {
  id: string
  localPort: number
  ephemeral: boolean
}

/** 活跃 / 启动中 / 重连中都算「在跑」：启停按钮与删除前是否先停都按这个口径 */
export function isTunnelRunning(runtime: TunnelRuntimeInfo | undefined): boolean {
  return (
    runtime?.status === 'active' ||
    runtime?.status === 'starting' ||
    runtime?.status === 'reconnecting'
  )
}

/** 端口行 ↔ 已有转发：同一会话上活跃/重连中的临时转发与已保存 -L 隧道都算 */
export function findForward(
  p: RemoteListeningPort,
  sessionId: string | null,
  runtimes: Record<string, TunnelRuntimeInfo>,
  tunnels: TunnelConfig[]
): PortForward | null {
  if (sessionId === null) return null
  for (const r of Object.values(runtimes)) {
    if (r.sessionId !== sessionId) continue
    if (r.status !== 'active' && r.status !== 'starting' && r.status !== 'reconnecting') continue
    if (r.ephemeral) {
      // 多网卡的同端口很常见（uhttpd 同时监听 0.0.0.0 与 ::），只比端口会把
      // 另一张网卡的行也点亮成已转发，点进去却连不通。
      if (
        r.ephemeralConfig?.targetPort === p.port &&
        r.ephemeralConfig?.targetHost === p.targetHost
      ) {
        return {
          id: r.tunnelId,
          localPort: r.actualPort ?? r.ephemeralConfig.bindPort,
          ephemeral: true
        }
      }
      continue
    }
    const cfg = tunnels.find((x) => x.id === r.tunnelId)
    if (
      cfg &&
      cfg.type === 'local' &&
      cfg.targetPort === p.port &&
      cfg.targetHost === p.targetHost
    ) {
      return { id: cfg.id, localPort: r.actualPort ?? cfg.bindPort, ephemeral: false }
    }
  }
  return null
}

/* TLS 端口就用 https，其余按 http 打开 —— 只是给「打开」按钮一个合理默认值 */
export const protocolFor = (port: number): 'http' | 'https' =>
  port === 443 || port === 8443 ? 'https' : 'http'
