import type { TunnelConfig, TunnelRuntimeInfo } from '@shared/types'
import { getTunnel, listTunnels, saveTunnel } from '../store/repository'
import { handleSocks5 } from '../util/socks5'
import { sessionManager } from './sessionManager'
import {
  disposeTunnel,
  onReconnectGaveUp,
  onSessionClosed,
  onSessionConnected,
  startTunnel,
  stopTunnel
} from './portForward/lifecycle'
import { promoteQuickForward, startQuickForward } from './portForward/quickForward'
import { snapshot } from './portForward/runtime'
import type {
  StatusHandler,
  TunnelContext,
  TunnelRuntime,
  TunnelSessionClosedReason
} from './portForward/types'

export type { TunnelSessionClosedReason } from './portForward/types'

/**
 * 端口转发 / 隧道管理。
 *
 * 三种模式（与 ssh 命令行一致）：
 * - local   (-L)：本机监听 → 经 SSH 隧道 → 从远端可达的目标（访问设备 Web UI、内网服务）
 * - remote  (-R)：远端监听 → 经 SSH 隧道 → 从本机可达的目标（临时把本机服务暴露给设备）
 * - dynamic (-D)：本机 SOCKS5 代理，浏览器/工具把流量经隧道从远端出去
 *
 * 生命周期：
 * - 隧道始终挂在一个在线会话上；会话断开时所属隧道自动停止（默认状态置为 error 并提示）；
 * - 一份配置同一时刻只运行一个实例；重复 start 幂等。
 *
 * P0-3 之后多出三种运行时形态，都在这一个 Map 里统一管理：
 * - 持久隧道（配置落 tunnels.json）；
 * - 临时转发（`ephemeral: true`，只在内存里，绝不写盘）；
 * - 挂起态（`status = 'reconnecting'`）：断线但会自动重连时，隧道既不算活也不算死，
 *   等重连成功自动拉起，或等重连放弃后落 error。
 */
class TunnelManager {
  private runtimes = new Map<string, TunnelRuntime>()
  private onStatus: StatusHandler | null = null
  /**
   * 用户在某个会话上手动停掉的持久隧道。
   * 用 sessionId 索引：重连会换 connectionId 但 sessionId 不变，
   * 而「我刚才手动关了这条隧道」这件事必须跨重连保持 —— 否则用户
   * 手动停掉的隧道会在下一次重连成功时自己爬起来。
   */
  private manuallyStopped = new Map<string, Set<string>>()

  private readonly ctx: TunnelContext = {
    runtimes: this.runtimes,
    manuallyStopped: this.manuallyStopped,
    deps: {
      sessionManager,
      getTunnel: (id) => getTunnel(id),
      listTunnels: () => listTunnels(),
      saveTunnel: (input) => saveTunnel(input),
      handleSocks5: (socket, options) => handleSocks5(socket, options)
    },
    emit: (runtime) => this.emit(runtime),
    emitRemoved: (tunnelId) => this.emitRemoved(tunnelId)
  }

  setStatusHandler(cb: StatusHandler): void {
    this.onStatus = cb
  }

  /** 全部隧道的实时状态（渲染层初始化时同步一次） */
  states(): TunnelRuntimeInfo[] {
    return [...this.runtimes.values()].map((r) => snapshot(r))
  }

  start(tunnelId: string, sessionId: string): Promise<TunnelRuntimeInfo> {
    return startTunnel(this.ctx, tunnelId, sessionId)
  }

  dispose(tunnelId: string): void {
    disposeTunnel(this.ctx, tunnelId)
  }

  stop(tunnelId: string): void {
    stopTunnel(this.ctx, tunnelId)
  }

  onSessionClosed(sessionId: string, reason?: TunnelSessionClosedReason): void {
    onSessionClosed(this.ctx, sessionId, reason)
  }

  onSessionConnected(sessionId: string, connectionId: string, isReconnect: boolean): Promise<void> {
    return onSessionConnected(this.ctx, sessionId, connectionId, isReconnect)
  }

  onReconnectGaveUp(sessionId: string): void {
    onReconnectGaveUp(this.ctx, sessionId)
  }

  startQuickForward(
    sessionId: string,
    input: { targetHost: string; targetPort: number; process?: string }
  ): Promise<TunnelRuntimeInfo> {
    return startQuickForward(this.ctx, sessionId, input)
  }

  promoteQuickForward(
    ephemeralId: string,
    customName?: string
  ): Promise<{ config: TunnelConfig; runtime: TunnelRuntimeInfo }> {
    return promoteQuickForward(this.ctx, ephemeralId, customName)
  }

  private emit(runtime: TunnelRuntime): void {
    this.onStatus?.(snapshot(runtime))
  }

  /** 「这个键消失了」的信号：渲染层据此从 Map 里删条目而不是标成 stopped */
  private emitRemoved(tunnelId: string): void {
    this.onStatus?.({ tunnelId, status: 'stopped', removed: true, connectionCount: 0 })
  }
}

/**
 * 拼本地转发地址给「打开浏览器」用。
 *
 * 严格白名单：只认 http / https 与小写协议名，端口必须是 1..65535 的整数，
 * 主机名写死 127.0.0.1。隧道目标来自远端探测结果，把它拼进 URL 再交给
 * shell.openExternal 等于让远端设备决定本机打开什么 —— 协议位置一旦能注入
 * （javascript:、file:、data:），点一下「打开」就是本机执行。
 */
export function buildSafeLocalTunnelUrl(protocol: 'http' | 'https', port: number): string {
  if (protocol !== 'http' && protocol !== 'https') {
    throw new Error('不支持的协议：' + String(protocol))
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('端口不合法：' + String(port))
  }
  return protocol + '://127.0.0.1:' + port
}

export const tunnelManager = new TunnelManager()
