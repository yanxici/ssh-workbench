import type {
  BaseAgent,
  ConnectConfig,
  IdentityCallback,
  ParsedKey,
  SignCallback,
  SigningRequestOptions
} from 'ssh2'
import type { Duplex } from 'node:stream'
import { loadSsh2 } from '../ssh2Loader'

export const OPENSSH_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent'
export const PAGEANT_AGENT_SPEC = 'pageant'
export const AGENT_PROBE_TIMEOUT_MS = 2000

export interface AgentLike {
  getIdentities(cb: (err?: Error | null, keys?: unknown[]) => void): void
  sign(
    pubKey: unknown,
    data: Buffer,
    options: unknown,
    cb?: (err?: Error | null, sig?: Buffer) => void
  ): void
  getStream?(cb: (err?: Error | null, stream?: Duplex) => void): void
}

/**
 * 按优先级枚举本机 SSH Agent 候选路径。
 * Windows 下优先 SSH_AUTH_SOCK，再依次尝试 OpenSSH Authentication Agent 命名管道与 Pageant。
 */
export function resolveAgentCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const list: string[] = []
  const pushUnique = (value: string): void => {
    const trimmed = value.trim()
    if (!trimmed) return
    const exists =
      platform === 'win32'
        ? list.some((item) => item.toLowerCase() === trimmed.toLowerCase())
        : list.includes(trimmed)
    if (!exists) list.push(trimmed)
  }

  if (env.SSH_AUTH_SOCK) pushUnique(env.SSH_AUTH_SOCK)
  if (platform === 'win32') {
    pushUnique(OPENSSH_AGENT_PIPE)
    pushUnique(PAGEANT_AGENT_SPEC)
  }
  return list
}

/** 提取 Agent 的池化缓存键：兼容字符串路径与 FallbackAgent 实例 */
export function agentCacheKey(agent: ConnectConfig['agent']): string | undefined {
  if (typeof agent === 'string') return agent
  const raw = agent as unknown as { poolKey?: unknown } | undefined
  if (raw && typeof raw.poolKey === 'string') {
    return raw.poolKey
  }
  return undefined
}

function keyBlobHex(pubKey: unknown): string {
  if (Buffer.isBuffer(pubKey)) return pubKey.toString('hex')
  if (typeof pubKey === 'string') return Buffer.from(pubKey).toString('hex')
  if (pubKey && typeof (pubKey as { getPublicSSH?: unknown }).getPublicSSH === 'function') {
    const raw = (pubKey as { getPublicSSH: () => Buffer }).getPublicSSH()
    if (Buffer.isBuffer(raw)) return raw.toString('hex')
  }
  return String(pubKey)
}

function queryIdentities(agent: AgentLike, timeoutMs: number): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('SSH Agent 响应超时'))
    }, timeoutMs)
    timer.unref?.()
    try {
      agent.getIdentities((err, keys) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(Array.isArray(keys) ? keys : [])
      })
    } catch (err) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

function openAgentStream(agent: AgentLike, timeoutMs: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    if (typeof agent.getStream !== 'function') {
      reject(new Error('SSH Agent 不支持流式转发'))
      return
    }
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error('SSH Agent 转发连接超时'))
    }, timeoutMs)
    timer.unref?.()
    try {
      agent.getStream((err, stream) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err || !stream) reject(err ?? new Error('无法打开 SSH Agent 转发通道'))
        else resolve(stream)
      })
    } catch (err) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

export interface FallbackAgentOptions {
  createSubAgent?: (spec: string) => AgentLike
  timeoutMs?: number
}

/**
 * 组合式回退 Agent：继承 ssh2.BaseAgent，依次尝试候选 Agent（Windows: OpenSSH 管道 → Pageant）。
 * 认证阶段合并可用密钥并记住归属子 Agent；转发阶段优先选择已加载密钥的可达 Agent。
 */
export function createFallbackAgent(
  candidates: string[],
  options: FallbackAgentOptions = {}
): BaseAgent & { readonly poolKey: string; readonly candidates: readonly string[] } {
  const { BaseAgent: Ssh2BaseAgent, createAgent } = loadSsh2()
  const makeAgent: (spec: string) => AgentLike =
    options.createSubAgent ?? ((spec) => createAgent(spec))
  const timeoutMs = options.timeoutMs ?? AGENT_PROBE_TIMEOUT_MS
  const specs = [...candidates]
  const poolKey = specs.join('\0')

  class FallbackSshAgent extends Ssh2BaseAgent {
    readonly poolKey = poolKey
    readonly candidates: readonly string[] = specs
    private readonly subAgents = new Map<string, AgentLike>()
    private readonly keyOwners = new Map<string, AgentLike>()

    private agentFor(spec: string): AgentLike {
      let existing = this.subAgents.get(spec)
      if (!existing) {
        existing = makeAgent(spec)
        this.subAgents.set(spec, existing)
      }
      return existing
    }

    override getIdentities(cb: IdentityCallback<string | Buffer | ParsedKey>): void {
      void (async () => {
        const merged: Array<string | Buffer | ParsedKey> = []
        const seen = new Set<string>()
        let anyOk = false
        let lastErr: Error | undefined

        for (const spec of specs) {
          const sub = this.agentFor(spec)
          try {
            const keys = await queryIdentities(sub, timeoutMs)
            anyOk = true
            for (const key of keys) {
              const id = keyBlobHex(key)
              if (seen.has(id)) continue
              seen.add(id)
              this.keyOwners.set(id, sub)
              merged.push(key as string | Buffer | ParsedKey)
            }
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error(String(err))
          }
        }

        if (anyOk) {
          cb(null, merged)
          return
        }
        cb(lastErr ?? new Error('SSH Agent 不可用（OpenSSH Agent / Pageant 未运行）'))
      })()
    }

    override sign(
      pubKey: string | Buffer | ParsedKey,
      data: Buffer,
      options?: SigningRequestOptions | SignCallback,
      maybeCb?: SignCallback
    ): void {
      let signOptions: SigningRequestOptions | undefined
      let cb: SignCallback | undefined = maybeCb
      if (typeof options === 'function') {
        cb = options
        signOptions = undefined
      } else {
        signOptions = options
      }
      if (!cb) return

      const owner = this.keyOwners.get(keyBlobHex(pubKey))
      if (owner) {
        owner.sign(pubKey, data, signOptions, cb)
        return
      }
      // 未先调用 getIdentities 时兜底走第一个候选
      if (specs.length === 0) {
        cb(new Error('SSH Agent 不可用'))
        return
      }
      this.agentFor(specs[0]).sign(pubKey, data, signOptions, cb)
    }

    getStream(cb: (err?: Error | null, stream?: Duplex) => void): void {
      void (async () => {
        let fallbackSpec: string | undefined
        let lastErr: Error | undefined

        for (const spec of specs) {
          const sub = this.agentFor(spec)
          try {
            const keys = await queryIdentities(sub, timeoutMs)
            if (keys.length > 0) {
              const stream = await openAgentStream(sub, timeoutMs)
              cb(null, stream)
              return
            }
            if (!fallbackSpec) fallbackSpec = spec
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error(String(err))
          }
        }

        if (fallbackSpec) {
          try {
            const stream = await openAgentStream(this.agentFor(fallbackSpec), timeoutMs)
            cb(null, stream)
            return
          } catch (err) {
            lastErr = err instanceof Error ? err : new Error(String(err))
          }
        }

        cb(lastErr ?? new Error('SSH Agent 不可用（OpenSSH Agent / Pageant 未运行）'))
      })()
    }
  }

  return new FallbackSshAgent()
}
