import { createHash } from 'node:crypto'
import type { Client, ConnectConfig, KeyboardInteractiveAuthMethod } from 'ssh2'
import type { AuthType, ProxyConfig } from '@shared/types'
import {
  connectClient,
  connectWithOptionalProxy,
  consumeCaTrustedHostVerifier,
  forwardThrough
} from './connectConfig'
import { agentCacheKey } from './connectConfig/agent'

export const DEFAULT_MAX_CHANNELS_PER_CONN = 8
export const DEFAULT_IDLE_GRACE_MS = 30_000

export interface SshHop {
  host: string
  port: number
  username: string
  authType?: AuthType
  config: ConnectConfig
  privateKeyPath?: string
  legacyAlgorithms?: boolean
  forwardAgent?: boolean
  compression?: boolean
  strictHostKey: boolean
  hostKey?: {
    fingerprint?: string
    refresh?: () => Promise<void>
  }
  acceptOnce?: boolean
  proxy?: ProxyConfig
  proxyPassword?: string
}

interface AcquireOptions {
  forceFresh?: boolean
  acceptOnce?: boolean
  cancelled?: () => boolean
  jumpError?: (hop: SshHop, error: unknown) => Error
}

type ConnectHop = (hop: SshHop, upstream?: Client) => Promise<Client | {
  client: Client
  acceptOnce?: boolean
}>

function digest(...parts: (string | number | boolean | Buffer | undefined)[]): string {
  const hash = createHash('sha256')
  for (const part of parts) {
    const data = Buffer.isBuffer(part) ? part : String(part)
    hash.update(`${typeof part}:${Buffer.byteLength(data)}:`)
    hash.update(data)
  }
  return hash.digest('hex')
}

export function sshPoolKey(hop: SshHop, upstreamChainDigest?: string): string {
  const { config, proxy } = hop
  const agentKey = agentCacheKey(config.agent)
  const forwardAgent = !!hop.forwardAgent || config.agentForward === true
  const auth = digest('auth', hop.authType, config.password, hop.privateKeyPath, config.privateKey,
    config.passphrase, agentKey, forwardAgent)
  const route = proxy && digest('proxy', proxy.type, proxy.host.trim().toLowerCase(),
    proxy.port, proxy.username, proxy.password ?? hop.proxyPassword)
  return digest('hop', hop.host.trim().toLowerCase(), hop.port, hop.username, auth,
    route, upstreamChainDigest, !!hop.legacyAlgorithms, !!hop.compression, hop.strictHostKey)
}

// ssh2 的最后一次认证会被协议回调引用。使用可擦除的 Buffer，保持原有认证顺序。
function preparePassword(config: ConnectConfig, username: string): Buffer | undefined {
  if (!config.password) return
  if (
    config.authHandler &&
    !(
      Array.isArray(config.authHandler) &&
      config.authHandler.every((m) => typeof m === 'string') &&
      config.authHandler.includes('password')
    )
  ) {
    return
  }
  const password = Buffer.from(config.password)
  delete config.password
  const methods = [
    { type: 'none' as const, username },
    { type: 'password' as const, username, password }
  ]
  const keyboard: KeyboardInteractiveAuthMethod = {
    type: 'keyboard-interactive',
    username,
    prompt: (_name, _instructions, _lang, prompts, finish) => {
      finish(prompts.map(() => password.toString()))
    }
  }
  config.authHandler = config.tryKeyboard ? [...methods, keyboard] : methods
  return password
}

function cloneAuthHandler(authHandler: ConnectConfig['authHandler']): ConnectConfig['authHandler'] {
  if (!Array.isArray(authHandler)) return authHandler
  return authHandler.map((method) =>
    typeof method === 'object' && method !== null ? { ...method } : method
  ) as ConnectConfig['authHandler']
}

async function dial(
  hop: SshHop,
  upstream?: Client
): Promise<Client | { client: Client; acceptOnce?: boolean }> {
  // 深拷贝 authHandler 中的方法对象，避免 finally 里的 clearCredentials 破坏重试或下次 acquire 的 hop.config。
  const config: ConnectConfig = {
    ...hop.config,
    ...(hop.config.authHandler !== undefined
      ? { authHandler: cloneAuthHandler(hop.config.authHandler) }
      : {})
  }
  const password = preparePassword(config, hop.username)
  try {
    const client = upstream
      ? await connectClient(config, await forwardThrough(upstream, hop.host, hop.port))
      : await connectWithOptionalProxy(config, {
          host: hop.host,
          port: hop.port,
          proxy: hop.proxy,
          proxyPassword: hop.proxyPassword
        })
    if (consumeCaTrustedHostVerifier(hop.config.hostVerifier)) {
      return { client, acceptOnce: true }
    }
    return client
  } finally {
    password?.fill(0)
    clearCredentials(config)
  }
}

function clearCredentials(config?: ConnectConfig): void {
  if (!config) return
  delete config.password
  delete config.passphrase
  delete config.privateKey
  if (Array.isArray(config.authHandler)) {
    for (const method of config.authHandler) {
      if (typeof method === 'object' && method !== null && method.type === 'publickey') {
        const pk = method as { key?: unknown; passphrase?: unknown }
        delete pk.key
        delete pk.passphrase
      }
    }
  }
}

// ssh2 没有公开通道计数接口，兼容不提供内部计数的 Client，至少按租约限流。
type RuntimeClient = Client & {
  config?: ConnectConfig
  _chanMgr?: { _count: number }
  _sock?: { destroyed: boolean }
}

class Entry {
  refs = 0
  idleGen = 0
  timer?: NodeJS.Timeout
  closed = false
  failed = false
  readonly observers = new Set<(error?: Error) => void>()

  constructor(
    readonly client: RuntimeClient,
    readonly parent: SshPoolLease | undefined,
    readonly key: string | undefined,
    readonly trustedChain: string,
    readonly idleGraceMs: number,
    readonly evict: (entry: Entry) => void,
    readonly remove: (entry: Entry) => void
  ) {
    clearCredentials(client.config)
    client.setMaxListeners(0)
    client.on('error', this.onError)
    client.once('close', this.onClose)
    parent?.observe(this.onError)
  }

  get dead(): boolean {
    return this.closed || this.failed || !!this.client._sock?.destroyed
  }

  private onClose = (): void => {
    this.close(true)
  }

  private onError = (error?: Error): void => {
    if (this.failed || this.closed) return
    this.failed = true
    this.evict(this)
    for (const observer of [...this.observers]) observer(error)
    if (!this.refs) this.close()
  }

  close(alreadyClosed = false): void {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    this.evict(this)
    this.remove(this)
    this.client.off('error', this.onError)
    this.client.off('close', this.onClose)
    if (!this.client.listenerCount('error')) this.client.on('error', () => {})
    for (const observer of [...this.observers]) observer()
    this.observers.clear()
    if (!alreadyClosed) {
      try {
        this.client.end()
      } catch {
        // 已断开的 socket 仍需释放上游租约。
      }
    }
    this.parent?.release()
  }

  release(): void {
    if (--this.refs || this.closed) return
    if (!this.key || this.dead || !this.idleGraceMs) return this.close()
    const generation = ++this.idleGen
    this.timer = setTimeout(() => {
      if (!this.refs && generation === this.idleGen) this.close()
    }, this.idleGraceMs)
    this.timer.unref?.()
  }
}

export class SshPoolLease {
  private released = false
  private observer?: (error?: Error) => void

  constructor(private readonly entry: Entry, private readonly reused: boolean) {
    clearTimeout(entry.timer)
    entry.idleGen++
    entry.refs++
  }

  get client(): Client {
    return this.entry.client
  }

  get pooled(): boolean {
    return !!this.entry.key
  }

  isReused(): boolean {
    return this.reused
  }

  isDead(): boolean {
    return this.entry.dead
  }

  clone(): SshPoolLease {
    if (this.released || this.isDead()) throw new Error('SSH 连接已关闭')
    return new SshPoolLease(this.entry, true)
  }

  observe(observer: (error?: Error) => void): void {
    if (this.observer) this.entry.observers.delete(this.observer)
    this.observer = observer
    this.entry.observers.add(observer)
  }

  release(): void {
    if (this.released) return
    this.released = true
    if (this.observer) this.entry.observers.delete(this.observer)
    this.observer = undefined
    this.entry.release()
  }
}

export class SshConnectionPool {
  // 独立连接仅登记在 live 供退出清理，借用只查 buckets。
  private readonly live = new Set<Entry>()
  private readonly buckets = new Map<string, Set<Entry>>()
  private readonly pending = new Map<string, Promise<void>>()
  private readonly limit: number
  private readonly grace: number
  private readonly connectHop: ConnectHop
  private epoch = 0

  constructor(options: {
    maxChannelsPerConn?: number
    idleGraceMs?: number
    connectHop?: ConnectHop
  } = {}) {
    this.limit = Math.max(1, options.maxChannelsPerConn ?? DEFAULT_MAX_CHANNELS_PER_CONN)
    this.grace = Math.max(0, options.idleGraceMs ?? DEFAULT_IDLE_GRACE_MS)
    this.connectHop = options.connectHop ?? dial
  }

  get connectionCount(): number {
    let count = 0
    for (const bucket of this.buckets.values()) count += bucket.size
    return count
  }

  async acquire(chain: SshHop[], options: AcquireOptions = {}): Promise<SshPoolLease> {
    if (!chain.length) throw new Error('SSH 连接链为空')
    const epoch = this.epoch
    const check = (): void => {
      if (epoch !== this.epoch || options.cancelled?.()) throw new Error('会话已关闭')
    }
    let prefix: string | undefined
    let bypass = !!options.forceFresh
    const keys = chain.map((hop, index) => {
      // ssh2 对启用 agentForward 的连接会置 _agentFwdEnabled 并在复用通道上跳过转发请求，故绕过连接池。
      bypass ||= !!hop.acceptOnce || !hop.strictHostKey ||
        !!hop.forwardAgent || hop.config.agentForward === true ||
        (index === chain.length - 1 && !!options.acceptOnce)
      prefix = bypass ? undefined : sshPoolKey(hop, prefix)
      return prefix
    })

    // 与路由键分开，首次握手和旧指纹迁移后按实际通过校验的指纹登记。
    const trustedChain = (index: number): string =>
      digest(...chain.slice(0, index + 1).map(hop => hop.hostKey?.fingerprint))

    // 从目标向前查找，只有新开隧道才占用上游的一个名额。
    const checkout = async (index: number): Promise<SshPoolLease> => {
      check()
      const key = keys[index]
      if (key) {
        while (this.pending.has(key)) {
          await this.pending.get(key)
          check()
          // 等待期间首个握手可能已经保存新指纹，借出前重读整段前缀。
          const refreshes = chain.slice(0, index + 1).flatMap(item =>
            item.hostKey?.refresh ? [item.hostKey.refresh()] : []
          )
          await Promise.all(refreshes)
          check()
        }
        const trusted = trustedChain(index)
        for (const entry of this.buckets.get(key) ?? []) {
          if (entry.trustedChain !== trusted) continue
          if (entry.dead) {
            this.evict(entry)
            continue
          }
          const used = Math.max(entry.refs, entry.client._chanMgr?._count ?? 0)
          if (used < this.limit) return new SshPoolLease(entry, true)
        }
      }

      let unlock!: () => void
      if (key) this.pending.set(key, new Promise<void>((resolve) => { unlock = resolve }))
      let parent: SshPoolLease | undefined
      try {
        if (index) parent = await checkout(index - 1)
        check()
        if (parent?.isDead()) throw new Error('跳板机已断开')
        const hop = chain[index]
        let result: Awaited<ReturnType<ConnectHop>>
        try {
          result = await this.connectHop(hop, parent?.client)
        } catch (error) {
          if (index < chain.length - 1 && options.jumpError) throw options.jumpError(hop, error)
          throw error
        }
        const { client, acceptOnce } = 'client' in result ? result : { client: result }
        const pooled = !acceptOnce && !hop.acceptOnce && (!parent || parent.pooled)
        const entry = new Entry(
          client, parent, pooled ? key : undefined, trustedChain(index),
          this.grace, this.evict, this.remove
        )
        this.live.add(entry)
        try {
          check()
          if (entry.dead || parent?.isDead()) throw new Error('SSH 连接已断开')
          if (entry.key) {
            const bucket = this.buckets.get(entry.key) ?? new Set<Entry>()
            bucket.add(entry)
            this.buckets.set(entry.key, bucket)
          }
          return new SshPoolLease(entry, false)
        } catch (error) {
          entry.close()
          throw error
        }
      } catch (error) {
        parent?.release()
        throw error
      } finally {
        if (key) {
          if (epoch === this.epoch) this.pending.delete(key)
          unlock()
        }
      }
    }
    return checkout(chain.length - 1)
  }

  private evict = (entry: Entry): void => {
    if (!entry.key) return
    const bucket = this.buckets.get(entry.key)
    bucket?.delete(entry)
    if (!bucket?.size) this.buckets.delete(entry.key)
  }

  private remove = (entry: Entry): void => {
    this.live.delete(entry)
  }

  /** 立即按需回收所有引用计数归零的空闲连接（级联释放上游空跳板）；活跃连接不受影响 */
  closeIdle(): number {
    let closed = 0
    for (;;) {
      const idle = [...this.live].filter((entry) => entry.refs === 0 && !entry.closed)
      if (idle.length === 0) break
      for (const entry of idle) {
        entry.close()
        closed += 1
      }
    }
    return closed
  }

  closeAll(): void {
    this.epoch++
    this.pending.clear()
    for (const entry of [...this.live].reverse()) entry.close()
  }
}

export const sshConnectionPool = new SshConnectionPool()
