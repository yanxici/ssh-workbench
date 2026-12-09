/* ------------------------------------------------------------------ *
 *  端口转发 / 隧道
 * ------------------------------------------------------------------ */

/**
 * local   (-L)：本机监听 → 经 SSH 隧道 → 远端可访问的目标（如设备 Web UI / 内网服务）
 * remote  (-R)：远端监听 → 经 SSH 隧道 → 本机可访问的目标（把本机服务临时暴露给设备）
 * dynamic (-D)：本机建立 SOCKS5 代理，全部流量经 SSH 隧道出去（相当于简易 VPN）
 */
export type TunnelType = 'local' | 'remote' | 'dynamic'

export interface TunnelConfig {
  id: string
  name: string
  type: TunnelType
  /** local/dynamic = 本机监听地址；remote = 远端监听地址 */
  bindHost: string
  /** local/dynamic = 本机监听端口；remote = 远端监听端口（0 = 由服务端分配） */
  bindPort: number
  /** local = 相对远端可达的目标地址；remote = 相对本机可达的目标地址；dynamic 不用 */
  targetHost?: string
  targetPort?: number
  /** 关联的连接（启动时优先用该连接的在线会话；留空则用当前活动会话） */
  connectionId?: string
  remark?: string
  /**
   * 是否已授权非回环监听（持久化字段）。
   * 必须存下来：否则用户勾选保存 0.0.0.0 成功后，下次打开编辑框再保存时
   * allowLan 已丢失，saveTunnel 会重新校验并抛错 —— 改个名字都存不了。
   * 旧版本（v1.6.5 及之前无校验）已存的 0.0.0.0 配置同样依赖它放行。
   */
  allowLan?: boolean
  /**
   * 随所绑定的 connectionId 自动启动。
   *
   * 只在 connectionId 存在时有意义：没有绑定连接的隧道属于「临时手动开一个」，
   * 任何会话连上都去拉它会让用户莫名其妙多出一堆监听端口。
   */
  autoStart?: boolean
  createdAt: number
  updatedAt: number
}

export interface TunnelInput {
  id?: string
  name: string
  type: TunnelType
  bindHost: string
  bindPort: number
  targetHost?: string
  targetPort?: number
  connectionId?: string
  remark?: string
  /**
   * 允许监听非回环地址（默认 false）。
   * 不开这个开关时 bindHost 只能是 127.0.0.1 / ::1 / localhost，
   * 避免用户随手填 0.0.0.0 就把本机变成同网段可用的免认证 SOCKS5 出口。
   */
  allowLan?: boolean
  /** 随所绑定连接自动启动（仅当 connectionId 存在时保存） */
  autoStart?: boolean
}

/**
 * 远端上一个正在监听的端口（P0-3 快速转发的数据源）。
 *
 * targetHost 是经过归一化、可直接当作隧道目标的地址：
 * - 通配监听（0.0.0.0 / * / ::）说明同网段可达，但隧道目标是相对设备自身的，
 *   所以归一化为设备自己的回环 127.0.0.1；
 * - 具体内网 IP 原样保留（服务可能只认这个网卡）；
 * - 纯 IPv6 回环 [::1] 若同端口另有 IPv4 监听则折叠为 127.0.0.1，仅在独占时保留 ::1。
 * address 保留归一化后的同值，方便 UI 直接展示；isLoopback 说明它是否只在本机可达。
 */
export interface RemoteListeningPort {
  proto: 'tcp' | 'tcp6'
  address: string
  port: number
  /** 可直接用作隧道目标的地址（已归一化） */
  targetHost: string
  pid?: number
  process?: string
  isLoopback: boolean
}

/**
 * reconnecting：会话意外断开且正在自动重连，隧道挂起等恢复。
 *
 * 之所以不直接置 error/stopped：用户什么都没做，只是网络抖了一下；
 * 重连成功后这些隧道会被自动拉起来，界面需要表达「等一等就好」。
 */
export type TunnelStatus = 'stopped' | 'starting' | 'active' | 'reconnecting' | 'error'

/**
 * 临时转发（会话级快捷转发）的配置快照。
 *
 * 只活在内存里，绝不写 tunnels.json：用户点「转发」是为了立刻用一下，
 * 不是要往隧道列表里塞一堆一次性条目。需要长期保留的走 promote 转存。
 */
export interface EphemeralTunnelConfig {
  name: string
  type: 'local'
  bindHost: string
  bindPort: number
  targetHost: string
  targetPort: number
  /** 远端监听该端口的进程名（探测结果里带过来的，便于界面区分端口用途） */
  process?: string
  connectionId?: string
}

/** 隧道的实时运行状态（主进程维护，事件推送到渲染层） */
export interface TunnelRuntimeInfo {
  tunnelId: string
  status: TunnelStatus
  sessionId?: string
  sessionTitle?: string
  error?: string
  startedAt?: number
  /** 已转发的连接数 */
  connectionCount: number
  /** remote 类型 bindPort=0 时，服务端实际分配的端口；临时转发为真实监听端口 */
  actualPort?: number
  /** 会话级临时转发（不落盘） */
  ephemeral?: boolean
  /**
   * 该运行时已从内存中移除（关闭会话、放弃重连、停掉临时转发时推送）。
   * 渲染层收到后必须把这条从 Map 里删掉 —— 否则界面会留一条永远点不动的僵尸。
   */
  removed?: boolean
  /** 临时转发的配置快照（用于「保存为持久隧道」与界面展示） */
  ephemeralConfig?: EphemeralTunnelConfig
}
