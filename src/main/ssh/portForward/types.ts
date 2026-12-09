import type net from 'node:net'
import type { Duplex } from 'node:stream'
import type { Client, ClientChannel, TcpConnectionDetails } from 'ssh2'
import type {
  EphemeralTunnelConfig,
  TunnelConfig,
  TunnelRuntimeInfo,
  TunnelStatus
} from '@shared/types'

export type StatusHandler = (info: TunnelRuntimeInfo) => void

/** 会话关闭/重连的时间线信息（由 sessionManager 决定，隧道层只消费） */
export interface TunnelSessionClosedReason {
  /** 用户主动关标签（不是意外断线） */
  byUser: boolean
  /** 断线后还会自动重连（true 时隧道挂起而不是判死） */
  willReconnect: boolean
}

/** -R 连接处理器：由分派器统一匹配，命中后自己开本地连接 */
export interface ReverseHandler {
  /** 归一化后的绑定地址；空串表示所有地址 */
  bindHost: string
  port: number
  open: (accept: () => ClientChannel, rejectConn: () => void) => void
}

export interface TcpDispatcher {
  handlers: Set<ReverseHandler>
  listener: (details: TcpConnectionDetails, accept: () => ClientChannel, reject: () => void) => void
}

export interface TunnelRuntime {
  tunnelId: string
  sessionId: string
  sessionTitle?: string
  status: TunnelStatus
  error?: string
  startedAt?: number
  connectionCount: number
  actualPort?: number
  /** 临时转发（远端端口探测后一键转发）：不落盘，随会话消失 */
  ephemeral?: boolean
  /** 临时转发的配置快照（promote 时据此写盘，重连恢复时据此重建） */
  ephemeralConfig?: EphemeralTunnelConfig
  /** 断线挂起后等重连自动恢复的标记；手动 stop 会把它清掉 */
  resumeOnReconnect?: boolean
  /** local / dynamic：本机监听 server */
  server?: net.Server
  /** remote：forwardIn 的绑定信息（停止时 unforwardIn） */
  remoteBind?: { host: string; port: number }
  /** remote：注册到该客户端分派器上的处理器（停止时撤销） */
  reverseHandler?: ReverseHandler
  client?: Client
  sockets: Set<net.Socket>
  channels: Set<Duplex>
  /**
   * 已作废：stop()/dispose()/会话断开在 start/restore 的 await 期间发生时置位。
   * 启动是异步的（先等会话就绪、等 forwardIn 回调），这期间用户完全可能点了停止。
   * 不检查的话，await 返回后照样 bind 本地端口 —— 变成一个谁都关不掉的幽灵监听
   * （-D 就是一个无认证的 SOCKS5 端口，最危险）。
   */
  stale?: boolean
}

export interface SessionSummary {
  id: string
  title?: string
  connectionId?: string
}

export interface SessionManagerDep {
  list: () => SessionSummary[]
  waitUntilReady: (sessionId: string) => Promise<unknown>
  getClient: (sessionId: string) => Client | null | undefined
  kindOf: (sessionId: string) => string | undefined
}

export interface Socks5HandlerOptions {
  open: (host: string, port: number) => Promise<Duplex>
  onOpen?: (channel: Duplex) => void
}

export type HandleSocks5Fn = (socket: net.Socket, options: Socks5HandlerOptions) => void

export interface SaveLocalTunnelInput {
  name: string
  type: 'local'
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
  connectionId?: string
}

export interface PortForwardDeps {
  sessionManager: SessionManagerDep
  getTunnel: (id: string) => Promise<TunnelConfig | undefined>
  listTunnels: () => Promise<TunnelConfig[]>
  saveTunnel: (input: SaveLocalTunnelInput) => Promise<TunnelConfig>
  handleSocks5: HandleSocks5Fn
}

export interface TunnelContext {
  runtimes: Map<string, TunnelRuntime>
  manuallyStopped: Map<string, Set<string>>
  deps: PortForwardDeps
  emit: (runtime: TunnelRuntime) => void
  emitRemoved: (tunnelId: string) => void
}
