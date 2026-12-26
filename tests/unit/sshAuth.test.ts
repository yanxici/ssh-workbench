import { PassThrough } from 'node:stream'
import { Server, utils, type ConnectConfig } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/types'

vi.mock('../../src/main/store/repository', () => ({
  getKnownHost: vi.fn(),
  hostKey: (host: string, port: number) => `${host}:${port}`,
  upsertKnownHost: vi.fn()
}))

import { buildConnectConfig, connectClient } from '../../src/main/ssh/connectConfig'
import {
  OPENSSH_AGENT_PIPE,
  PAGEANT_AGENT_SPEC,
  agentCacheKey,
  createFallbackAgent,
  resolveAgentCandidates,
  type AgentLike
} from '../../src/main/ssh/connectConfig/agent'
import { sshPoolKey, type SshHop } from '../../src/main/ssh/connectionPool'

const TEST_SETTINGS = { strictHostKey: false } as AppSettings
function generateValidEd25519Private(): string {
  for (let i = 0; i < 16; i += 1) {
    const pair = utils.generateKeyPairSync('ed25519')
    if (!(utils.parseKey(pair.private) instanceof Error)) return pair.private
  }
  throw new Error('failed to generate valid ed25519 key')
}
const HOST_KEY = generateValidEd25519Private()

async function startAuthServer(opts: {
  acceptNone?: boolean
  password?: string
  methodsSeen: string[]
}): Promise<{ server: Server; port: number }> {
  const server = new Server({ hostKeys: [HOST_KEY] }, (client) => {
    client.on('authentication', (ctx) => {
      opts.methodsSeen.push(ctx.method)
      if (ctx.method === 'none') {
        if (opts.acceptNone) ctx.accept()
        else ctx.reject(['password'])
        return
      }
      if (ctx.method === 'password') {
        if (opts.password !== undefined && ctx.password === opts.password) ctx.accept()
        else ctx.reject(['password'])
        return
      }
      ctx.reject(['password'])
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address()
  if (!addr || typeof addr === 'string') throw new Error('server failed to bind')
  return { server, port: addr.port }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SSH 无密码 none 认证与前置探测', () => {
  it('none 认证可直连无密码设备，且在需要密码的设备上失败', async () => {
    const methodsA: string[] = []
    const open = await startAuthServer({ acceptNone: true, methodsSeen: methodsA })
    try {
      const cfg = await buildConnectConfig(
        { host: '127.0.0.1', port: open.port, username: 'root', authType: 'none' },
        {},
        TEST_SETTINGS
      )
      expect(cfg.tryKeyboard).toBe(false)
      expect(cfg.authHandler).toEqual(['none'])
      const client = await connectClient(cfg)
      client.end()
      expect(methodsA).toEqual(['none'])
    } finally {
      open.server.close()
    }

    const methodsB: string[] = []
    const locked = await startAuthServer({
      acceptNone: false,
      password: 'secret',
      methodsSeen: methodsB
    })
    try {
      const cfg = await buildConnectConfig(
        { host: '127.0.0.1', port: locked.port, username: 'root', authType: 'none' },
        {},
        TEST_SETTINGS
      )
      await expect(connectClient(cfg)).rejects.toThrow()
      expect(methodsB).toEqual(['none'])
    } finally {
      locked.server.close()
    }
  })

  it('password 认证按 RFC 4252 前置探测 none：无密码设备直连，密码设备继续走密码', async () => {
    const methodsOpen: string[] = []
    const open = await startAuthServer({ acceptNone: true, methodsSeen: methodsOpen })
    try {
      const cfg = await buildConnectConfig(
        { host: '127.0.0.1', port: open.port, username: 'root', authType: 'password' },
        { password: 'ignored-password' },
        TEST_SETTINGS
      )
      const client = await connectClient(cfg)
      client.end()
      expect(methodsOpen).toEqual(['none'])
    } finally {
      open.server.close()
    }

    const methodsLocked: string[] = []
    const locked = await startAuthServer({
      acceptNone: false,
      password: 'secret',
      methodsSeen: methodsLocked
    })
    try {
      const cfg = await buildConnectConfig(
        { host: '127.0.0.1', port: locked.port, username: 'root', authType: 'password' },
        { password: 'secret' },
        TEST_SETTINGS
      )
      const client = await connectClient(cfg)
      client.end()
      expect(methodsLocked).toEqual(['none', 'password'])
    } finally {
      locked.server.close()
    }
  })

  it('password 模式缺少密码时明确拒绝而非静默放行', async () => {
    await expect(
      buildConnectConfig(
        { host: '127.0.0.1', port: 22, username: 'root', authType: 'password' },
        {},
        TEST_SETTINGS
      )
    ).rejects.toThrow('无密码')
  })
})

describe('Windows SSH Agent 回退与 ForwardAgent', () => {
  it('resolveAgentCandidates 按平台生成去重候选列表', () => {
    expect(resolveAgentCandidates('win32', {})).toEqual([OPENSSH_AGENT_PIPE, PAGEANT_AGENT_SPEC])
    expect(
      resolveAgentCandidates('win32', { SSH_AUTH_SOCK: '\\\\.\\pipe\\custom-agent' })
    ).toEqual(['\\\\.\\pipe\\custom-agent', OPENSSH_AGENT_PIPE, PAGEANT_AGENT_SPEC])
    expect(
      resolveAgentCandidates('win32', { SSH_AUTH_SOCK: OPENSSH_AGENT_PIPE.toUpperCase() })
    ).toEqual([OPENSSH_AGENT_PIPE.toUpperCase(), PAGEANT_AGENT_SPEC])
    expect(resolveAgentCandidates('linux', {})).toEqual([])
    expect(resolveAgentCandidates('linux', { SSH_AUTH_SOCK: '/tmp/agent.sock' })).toEqual([
      '/tmp/agent.sock'
    ])
  })

  it('OpenSSH 管道失败或无密钥时自动回退 Pageant，并将签名路由给持有该密钥的 Agent', async () => {
    const keyOpen = Buffer.from('ssh-ed25519-openssh-key')
    const keyPageant = Buffer.from('ssh-ed25519-pageant-key')
    const signOpen = vi.fn((_k, _d, _o, cb) => cb?.(null, Buffer.from('sig-open')))
    const signPageant = vi.fn((_k, _d, _o, cb) => cb?.(null, Buffer.from('sig-pageant')))

    // 场景 1：OpenSSH 管道不可用，回退 Pageant
    const fallback1 = createFallbackAgent([OPENSSH_AGENT_PIPE, PAGEANT_AGENT_SPEC], {
      createSubAgent: (spec): AgentLike =>
        spec === OPENSSH_AGENT_PIPE
          ? {
              getIdentities: (cb) => cb(new Error('ENOENT')),
              sign: signOpen
            }
          : {
              getIdentities: (cb) => cb(null, [keyPageant]),
              sign: signPageant,
              getStream: (cb) => cb(null, new PassThrough())
            }
    })
    const keys1 = await new Promise<unknown[]>((resolve, reject) =>
      fallback1.getIdentities((err, ks) => (err ? reject(err) : resolve(ks ?? [])))
    )
    expect(keys1).toEqual([keyPageant])

    const sig1 = await new Promise<Buffer>((resolve, reject) =>
      fallback1.sign(keyPageant, Buffer.from('payload'), {}, (err, s) =>
        err || !s ? reject(err) : resolve(s)
      )
    )
    expect(sig1.toString()).toBe('sig-pageant')
    expect(signPageant).toHaveBeenCalledTimes(1)

    // 场景 2：OpenSSH 有密钥 A、Pageant 有密钥 B，均合并且按归属路由签名
    const fallback2 = createFallbackAgent([OPENSSH_AGENT_PIPE, PAGEANT_AGENT_SPEC], {
      createSubAgent: (spec): AgentLike =>
        spec === OPENSSH_AGENT_PIPE
          ? {
              getIdentities: (cb) => cb(null, [keyOpen]),
              sign: signOpen
            }
          : {
              getIdentities: (cb) => cb(null, [keyOpen, keyPageant]),
              sign: signPageant
            }
    })
    const keys2 = await new Promise<unknown[]>((resolve, reject) =>
      fallback2.getIdentities((err, ks) => (err ? reject(err) : resolve(ks ?? [])))
    )
    expect(keys2).toEqual([keyOpen, keyPageant])

    const sigOpenRes = await new Promise<Buffer>((resolve, reject) =>
      fallback2.sign(keyOpen, Buffer.from('a'), (err, s) =>
        err || !s ? reject(err) : resolve(s)
      )
    )
    expect(sigOpenRes.toString()).toBe('sig-open')
    expect(signOpen).toHaveBeenCalledTimes(1)

    // 场景 3：转发流优先选择已加载密钥的候选 Agent（OpenSSH 为空时转到 Pageant）
    const pageantStream = new PassThrough()
    const fallback3 = createFallbackAgent([OPENSSH_AGENT_PIPE, PAGEANT_AGENT_SPEC], {
      createSubAgent: (spec): AgentLike =>
        spec === OPENSSH_AGENT_PIPE
          ? {
              getIdentities: (cb) => cb(null, []),
              sign: signOpen,
              getStream: (cb) => cb(null, new PassThrough())
            }
          : {
              getIdentities: (cb) => cb(null, [keyPageant]),
              sign: signPageant,
              getStream: (cb) => cb(null, pageantStream)
            }
    })
    const stream = await new Promise<unknown>((resolve, reject) =>
      (
        fallback3 as unknown as {
          getStream: (cb: (err?: Error | null, s?: unknown) => void) => void
        }
      ).getStream((err, s) => (err ? reject(err) : resolve(s)))
    )
    expect(stream).toBe(pageantStream)
  })

  it('所有候选 Agent 均不可用时返回失败而非静默空列表', async () => {
    const fallback = createFallbackAgent([OPENSSH_AGENT_PIPE, PAGEANT_AGENT_SPEC], {
      createSubAgent: (): AgentLike => ({
        getIdentities: (cb) => cb(new Error('not running')),
        sign: (_k, _d, _o, cb) => cb?.(new Error('not running'))
      })
    })
    await expect(
      new Promise<unknown[]>((resolve, reject) =>
        fallback.getIdentities((err, ks) => (err ? reject(err) : resolve(ks ?? [])))
      )
    ).rejects.toThrow('not running')
  })

  it('forwardAgent 默认关闭，开启后挂载 agentForward 且不影响认证方式隔离与池键隔离', async () => {
    const prevSock = process.env.SSH_AUTH_SOCK
    process.env.SSH_AUTH_SOCK = '/tmp/test-agent.sock'
    try {
      const cfgOff = await buildConnectConfig(
        { host: '10.0.0.1', port: 22, username: 'ops', authType: 'password' },
        { password: 'pw' },
        TEST_SETTINGS
      )
      expect(cfgOff.agentForward).toBeUndefined()
      expect(cfgOff.agent).toBeUndefined()

      const cfgOn = await buildConnectConfig(
        {
          host: '10.0.0.1',
          port: 22,
          username: 'ops',
          authType: 'password',
          forwardAgent: true
        },
        { password: 'pw' },
        TEST_SETTINGS
      )
      expect(cfgOn.agentForward).toBe(true)
      expect(cfgOn.agent).toBeDefined()
      expect(agentCacheKey(cfgOn.agent)).toContain('/tmp/test-agent.sock')
      // 反例验证：密码认证开启 Agent 转发后，authHandler 仍限定为密码流，不得偷渡 agent 认证
      expect(cfgOn.authHandler).toEqual(['none', 'password', 'keyboard-interactive'])

      const baseHop: SshHop = {
        host: '10.0.0.1',
        port: 22,
        username: 'ops',
        authType: 'password',
        config: cfgOff as ConnectConfig,
        strictHostKey: true
      }
      const fwdHop: SshHop = {
        ...baseHop,
        forwardAgent: true,
        config: cfgOn as ConnectConfig
      }
      const noneHop: SshHop = {
        ...baseHop,
        authType: 'none',
        config: { authHandler: ['none'] }
      }
      expect(sshPoolKey(baseHop)).not.toBe(sshPoolKey(fwdHop))
      expect(sshPoolKey(baseHop)).not.toBe(sshPoolKey(noneHop))
    } finally {
      if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK
      else process.env.SSH_AUTH_SOCK = prevSock
    }
  })
})
