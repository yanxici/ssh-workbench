import { EventEmitter, once } from 'node:events'
import { Server, utils, type Client, type ConnectConfig } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings, Connection } from '../../src/shared/types'
import {
  SshConnectionPool,
  sshConnectionPool,
  sshPoolKey,
  type SshHop
} from '../../src/main/ssh/connectionPool'
import { cleanupRecord, openShell, openSsh } from '../../src/main/ssh/session/connectOps'
import type { ConnectOpsContext, SessionRecord } from '../../src/main/ssh/session/types'
import { recordError } from '../../src/main/store/errorLog'
import { connectWithOptionalProxy } from '../../src/main/ssh/connectConfig'

vi.mock('../../src/main/store/repository', () => ({
  touchConnection: vi.fn(),
  getKnownHost: vi.fn(),
  getSettings: async () => ({})
}))
vi.mock('../../src/main/store/vault', () => ({ getSecret: vi.fn() }))
vi.mock('../../src/main/store/errorLog', () => ({ recordError: vi.fn() }))
vi.mock('../../src/main/ssh/recorder', () => ({ recorder: {} }))
vi.mock('../../src/main/ssh/trzszBridge', () => ({ trzszManager: { drop: vi.fn() } }))
vi.mock('../../src/main/ssh/zmodemBridge', () => ({ zmodemManager: { drop: vi.fn() } }))
vi.mock('../../src/main/ssh/connectConfig', () => ({
  buildConnectConfig: async (_target: Connection, secret: ConnectConfig) => ({ ...secret }),
  connectWithOptionalProxy: vi.fn(),
  consumeCaTrustedHostVerifier: () => false,
  humanizeConnectError: (message: string) => message
}))

class FakeClient extends EventEmitter {
  config: ConnectConfig = {}
  end = vi.fn()
  channel = Object.assign(new EventEmitter(), {
    stderr: new EventEmitter(),
    end: vi.fn(),
    write: vi.fn()
  })
  shell = vi.fn((_opts: unknown, done: (error: Error | null, channel?: EventEmitter) => void) => {
    done(null, this.channel)
  })

  asClient(): Client {
    return this as unknown as Client
  }
}

function hop(host = 'target', options: Partial<SshHop> = {}): SshHop {
  return {
    host, port: 22, username: 'ops', strictHostKey: true,
    config: { password: 'login-secret' },
    ...options
  }
}

function fixture(idleGraceMs = 0, maxChannelsPerConn = 8) {
  const clients: FakeClient[] = []
  const connectHop = vi.fn(async (_hop: SshHop, _upstream?: Client) => {
    const client = new FakeClient()
    clients.push(client)
    return client.asClient()
  })
  const pool = new SshConnectionPool({ connectHop, idleGraceMs, maxChannelsPerConn })
  return { pool, clients, connectHop }
}

afterEach(() => {
  sshConnectionPool.closeAll()
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.useRealTimers()
})

describe('SSH 逐跳租约', () => {
  it('并发请求合并，归一化主机名，达到上限后另建连接', async () => {
    const { pool, clients } = fixture(0, 2)
    const [a, b, c] = await Promise.all(['Target', ' target ', 'target'].map(host =>
      pool.acquire([hop(host)])))
    expect(a.client).toBe(b.client)
    expect(b.isReused()).toBe(true)
    expect(c.client).not.toBe(a.client)
    expect(clients).toHaveLength(2)
    a.release()
    a.release()
    expect(clients[0].end).not.toHaveBeenCalled()
    b.release()
    c.release()
    expect(pool.connectionCount).toBe(0)
  })

  it('凭据、代理、算法、校验策略和前缀均隔离，键只含摘要', async () => {
    const proxy = { type: 'http' as const, host: 'proxy', port: 8080, username: 'alice' }
    const base = hop('server', { proxy, proxyPassword: 'proxy-secret' })
    const variants = [
      base,
      { ...base, config: { password: 'other' } },
      { ...base, username: 'Ops' },
      { ...base, port: 2222 },
      { ...base, proxy: { ...proxy, type: 'socks5' as const } },
      { ...base, proxyPassword: 'another' },
      { ...base, legacyAlgorithms: true },
      { ...base, strictHostKey: false },
      { ...base, config: { privateKey: Buffer.from('key'), passphrase: 'key-secret' } },
      { ...base, config: { privateKey: Buffer.from('key'), passphrase: 'other' } }
    ]
    const keys = variants.map(item => sshPoolKey(item))
    expect(new Set(keys).size).toBe(keys.length)
    for (const key of keys) {
      expect(key).toMatch(/^[0-9a-f]{64}$/)
      expect(key).not.toContain('secret')
    }
    const { pool } = fixture()
    const leases = await Promise.all(variants.map(item => pool.acquire([item])))
    expect(new Set(leases.map(item => item.client)).size).toBe(leases.length)
    pool.closeAll()
  })

  it('并发首次信任时等待者重读指纹，两个目标仍只建一次跳板', async () => {
    let saved: string | undefined
    const dial = vi.fn(async (item: SshHop) => {
      if (item.hostKey) {
        saved = 'verified'
        item.hostKey.fingerprint = saved
      }
      return new FakeClient().asClient()
    })
    const pool = new SshConnectionPool({ connectHop: dial })
    const open = (host: string) => {
      const hostKey = {
        fingerprint: undefined as string | undefined,
        async refresh() {
          hostKey.fingerprint = saved
        }
      }
      return pool.acquire([hop('jump', { hostKey }), hop(host)])
    }
    await Promise.all([open('a'), open('b')])
    expect(dial).toHaveBeenCalledTimes(3)
    pool.closeAll()
  })

  it('更新或删除跳板机指纹会隔离整条链，已打开的会话继续可用', async () => {
    const { pool } = fixture()
    const open = (fingerprint?: string) =>
      pool.acquire([hop('gateway', { hostKey: { fingerprint } }), hop()])
    const first = await open('saved')
    expect((await open('saved')).client).toBe(first.client)
    expect((await open('updated')).client).not.toBe(first.client)
    expect((await open()).client).not.toBe(first.client)
    expect(first.isDead()).toBe(false)
    pool.closeAll()
  })

  it('两目标只建立一条共享前缀，换首跳会隔离后续所有跳', async () => {
    const { pool, clients, connectHop } = fixture()
    const prefix = [hop('gateway'), hop('jump')]
    const [a, b] = await Promise.all(['a', 'b'].map(host => pool.acquire([...prefix, hop(host)])))
    expect(clients).toHaveLength(4)
    expect(connectHop.mock.calls.slice(2).map(call => call[1])).toEqual([clients[1], clients[1]])
    const other = await pool.acquire([hop('different'), hop('jump'), hop('a')])
    expect(clients).toHaveLength(7)
    expect(other.client).not.toBe(a.client)
    a.release()
    expect(clients[1].end).not.toHaveBeenCalled()
    expect(b.isDead()).toBe(false)
    b.release()
    expect(clients[1].end).toHaveBeenCalledOnce()
    expect(clients[0].end).toHaveBeenCalledOnce()
    other.release()
  })

  it.each([{ acceptOnce: true }, { strictHostKey: false }])('单次信任 %o 隔离自身和下游', async flags => {
    const { pool, clients } = fixture(30_000)
    const once = hop('once', flags)
    for (const chain of [[once], [once, hop()]]) {
      const a = await pool.acquire(chain)
      const b = await pool.acquire(chain)
      expect(pool.connectionCount).toBe(0)
      expect(a.client).not.toBe(b.client)
      a.release()
      b.release()
    }
    for (const client of clients) expect(client.end).toHaveBeenCalledOnce()
  })

  it('握手时才得知的 AcceptOnce 也禁止下游入池和并发复用', async () => {
    const pool = new SshConnectionPool({
      connectHop: async item => ({ client: new FakeClient().asClient(), acceptOnce: item.host === 'jump' })
    })
    const chain = [hop('jump'), hop()]
    const [a, b] = await Promise.all([pool.acquire(chain), pool.acquire(chain)])
    expect(a.client).not.toBe(b.client)
    expect(pool.connectionCount).toBe(0)
    a.release()
    b.release()
  })

  it('强制独立连接绕过整条热链，单次目标仅共享上游', async () => {
    const { pool, clients } = fixture(1000)
    const chain = [hop('jump'), hop()]
    const warm = await pool.acquire(chain)
    const fresh = await pool.acquire(chain, { forceFresh: true })
    const once = await pool.acquire(chain, { acceptOnce: true })
    expect(clients).toHaveLength(5)
    expect(pool.connectionCount).toBe(2)
    fresh.release()
    once.release()
    for (const client of clients.slice(2)) expect(client.end).toHaveBeenCalledOnce()
    expect(warm.isDead()).toBe(false)
    pool.closeAll()
  })

  it('重借后即使旧定时器迟到且再次空闲，也只按新代次回收', async () => {
    vi.useFakeTimers()
    const timer = vi.spyOn(globalThis, 'setTimeout')
    const { pool, clients } = fixture(100)
    const first = await pool.acquire([hop()])
    first.release()
    const stale = timer.mock.calls.at(-1)![0] as () => void
    vi.advanceTimersByTime(60)
    const next = await pool.acquire([hop()])
    expect(next.client).toBe(first.client)
    stale()
    next.release()
    stale()
    vi.advanceTimersByTime(99)
    expect(clients[0].end).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(clients[0].end).toHaveBeenCalledOnce()
    expect(pool.connectionCount).toBe(0)
  })

  it.each(['error', 'close'])('%s 立即驱逐并保留迟到错误兜底', async event => {
    const { pool, clients } = fixture(1000)
    const first = await pool.acquire([hop()])
    const other = first.clone()
    clients[0].emit(event, new Error('offline'))
    expect(pool.connectionCount).toBe(0)
    const next = await pool.acquire([hop()])
    expect(first.client).not.toBe(next.client)
    first.release()
    expect(clients[0].end).not.toHaveBeenCalled()
    other.release()
    if (event === 'error') expect(clients[0].end).toHaveBeenCalledOnce()
    clients[0].emit('error', new Error('late'))
    pool.closeAll()
  })

  it('跳板断开后其下游也不能再次借出', async () => {
    const { pool, clients } = fixture()
    const chain = [hop('jump'), hop()]
    const first = await pool.acquire(chain)
    clients[0].emit('close')
    expect(first.isDead()).toBe(true)
    expect((await pool.acquire(chain)).client).not.toBe(first.client)
    first.release()
    pool.closeAll()
  })

  it('下游握手失败会归还上游名额，下一次可重新建链', async () => {
    const { pool, clients, connectHop } = fixture()
    connectHop.mockImplementationOnce(async () => {
      const jump = new FakeClient()
      clients.push(jump)
      return jump.asClient()
    }).mockRejectedValueOnce(new Error('握手失败'))
    const chain = [hop('jump'), hop()]
    await expect(pool.acquire(chain)).rejects.toThrow('握手失败')
    expect(clients[0].end).toHaveBeenCalledOnce()
    expect(pool.connectionCount).toBe(0)
    const next = await pool.acquire(chain)
    expect(next.isDead()).toBe(false)
    next.release()
  })

  it('closeIdle 仅回收空闲连接并级联释放空跳板，活跃租约不受影响', async () => {
    const { pool, clients } = fixture(30_000)
    const active = await pool.acquire([hop('active')])
    const chained = await pool.acquire([hop('jump'), hop('target')])
    chained.release()
    expect(pool.connectionCount).toBe(3)
    // closeIdle 仅关闭 refs === 0 的 target 及级联归零的 jump，保留活跃的 active
    expect(pool.closeIdle()).toBe(2)
    expect(pool.connectionCount).toBe(1)
    expect(active.isDead()).toBe(false)
    expect(clients[0].end).not.toHaveBeenCalled()
    expect(clients[1].end).toHaveBeenCalledOnce()
    expect(clients[2].end).toHaveBeenCalledOnce()
    active.release()
    expect(pool.closeIdle()).toBe(1)
    expect(pool.connectionCount).toBe(0)
    expect(clients[0].end).toHaveBeenCalledOnce()
  })

  it('closeAll 清空活跃、空闲、独立和在途连接', async () => {
    vi.useFakeTimers()
    const { pool, clients } = fixture(1000)
    const active = await pool.acquire([hop()])
    const idle = await pool.acquire([hop('idle')])
    idle.release()
    await pool.acquire([hop()], { forceFresh: true })
    const pending = pool.acquire([hop('pending')])
    pool.closeAll()
    await expect(pending).rejects.toThrow('关闭')
    active.release()
    pool.closeAll()
    expect(pool.connectionCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    for (const client of clients) expect(client.end).toHaveBeenCalledOnce()
  })

  it.each([
    { forwardAgent: true },
    { config: { password: 'login-secret', agentForward: true } }
  ])('启用 agentForward (%o) 绕过连接池，不在多通道间复用', async overrides => {
    const { pool, clients } = fixture(30_000)
    const fwdHop = hop('agent-host', overrides)
    for (const chain of [[fwdHop], [fwdHop, hop('downstream')]]) {
      const a = await pool.acquire(chain)
      const b = await pool.acquire(chain)
      expect(pool.connectionCount).toBe(0)
      expect(a.client).not.toBe(b.client)
      a.release()
      b.release()
    }
    for (const client of clients) expect(client.end).toHaveBeenCalledOnce()
  })

  it('dial() 深拷贝 authHandler 对象数组，finally 清理凭据不得污染 hop.config 导致重试失效', async () => {
    const keyBuf = Buffer.from('-----BEGIN PRIVATE KEY-----\ntest\n-----END PRIVATE KEY-----')
    const passedConfigs: ConnectConfig[] = []
    vi.mocked(connectWithOptionalProxy).mockImplementation(async (config) => {
      passedConfigs.push(config)
      const client = new FakeClient()
      client.config = config
      return client.asClient()
    })
    const pool = new SshConnectionPool({ idleGraceMs: 0 })
    const authMethod = {
      type: 'publickey' as const,
      username: 'ops',
      key: keyBuf,
      passphrase: 'secret-passphrase'
    }
    const targetHop = hop('cert-host', {
      strictHostKey: false,
      config: { authHandler: [authMethod] }
    })

    const l1 = await pool.acquire([targetHop])
    // dial 的 finally 擦除了传入给 ssh2 的副本，但原始 hop.config.authHandler 必须保持完好供重试/下次 acquire 使用
    const cloned1 = passedConfigs[0].authHandler as Array<{ key?: unknown; passphrase?: unknown }>
    expect(cloned1[0].key).toBeUndefined()
    expect(cloned1[0].passphrase).toBeUndefined()
    expect(authMethod.key).toBe(keyBuf)
    expect(authMethod.passphrase).toBe('secret-passphrase')

    const l2 = await pool.acquire([targetHop])
    expect(passedConfigs).toHaveLength(2)
    l1.release()
    l2.release()
  })
})

function sessionFixture() {
  vi.useFakeTimers()
  const sessions = new Map<string, SessionRecord>()
  const close = (record: SessionRecord): void => {
    record.closed = true
    cleanupRecord(sessions, vi.fn(), record)
    sessions.delete(record.id)
  }
  const ctx: ConnectOpsContext = {
    sessions,
    reconnectState: new Map(),
    emitStatus: (record, status) => { record.status = status },
    transportEvents: () => ({ onData: vi.fn(), onClose: vi.fn() }),
    failRecord: close,
    teardown: close,
    prewarmSftp: vi.fn(),
    ensureProbeTicker: vi.fn(),
    getOnConnected: () => null
  }
  const conn = { host: 'host', port: 22, username: 'ops', authType: 'password' } as Connection
  const open = (id: string, strictHostKey = true) =>
    openSsh(ctx, id, 'conn', conn, { password: 'login-secret' }, { strictHostKey } as AppSettings, 80, 24)
  const clients: FakeClient[] = []
  vi.mocked(connectWithOptionalProxy).mockImplementation(async config => {
    const client = new FakeClient()
    client.config = { ...config }
    clients.push(client)
    return client.asClient()
  })
  return { ctx, open, close, clients, sessions }
}

describe('会话通过真实 SshTransport 打开 shell', () => {
  it.each(['(SSH) Channel open failure', 'MaxSessions', 'open failed', 'administratively prohibited'])(
    '%s 时只给新标签回退，兄弟 shell 仍能写入',
    async message => {
      const { open, close, clients, sessions } = sessionFixture()
      await open('a')
      expect(clients[0].config.password).toBeUndefined()
      const methods = clients[0].config.authHandler as { password?: Buffer }[]
      expect(methods[1].password).toEqual(Buffer.alloc('login-secret'.length))
      clients[0].shell.mockImplementationOnce((_opts, done) => done(new Error(message)))
      await open('b')
      expect(clients).toHaveLength(2)
      expect(recordError).toHaveBeenCalledWith(expect.objectContaining({ level: 'warn' }))
      expect(sessions.get('b')?.client).toBe(clients[1])
      close(sessions.get('b')!)
      expect(clients[1].end).toHaveBeenCalledOnce()
      sessions.get('a')?.transport?.write('ok')
      expect(clients[0].channel.write).toHaveBeenCalledWith('ok')
      expect(clients[0].end).not.toHaveBeenCalled()
    }
  )

  it('复用连接开 shell 期间断开也能独立重试', async () => {
    const { open, clients, sessions } = sessionFixture()
    await open('a')
    clients[0].shell.mockImplementationOnce(() => { clients[0].emit('close') })
    await open('b')
    expect(sessions.get('b')?.client).toBe(clients[1])
    expect(clients).toHaveLength(2)
  })

  it('本机 ssh2 服务限制每条连接一个 shell 时，两个标签均能回显', async () => {
    const { ctx, open, sessions } = sessionFixture()
    vi.useRealTimers()
    const { connectWithOptionalProxy: dial } = await import('../../src/main/ssh/connectConfig/transport')
    const key = utils.generateKeyPairSync('ed25519')
    let connections = 0
    let rejected = 0
    const server = new Server({ hostKeys: [key.private] }, client => {
      connections++
      client.on('authentication', auth => {
        if (auth.method === 'password' && auth.password === 'login-secret') auth.accept()
        else auth.reject()
      })
      let busy = false
      client.on('session', (accept, reject) => {
        if (busy) {
          rejected++
          reject()
          return
        }
        busy = true
        const session = accept()
        session.on('pty', allow => allow?.())
        session.on('shell', allow => {
          const stream = allow()
          stream.on('data', (data: Buffer) => stream.write(data))
        })
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('缺少本机端口')
      const endpoint = { host: '127.0.0.1', port: address.port }
      vi.mocked(connectWithOptionalProxy).mockImplementation(config =>
        dial({ ...config, ...endpoint, username: 'ops' }, endpoint))
      const received: string[] = []
      ctx.transportEvents = record => ({
        onClose: vi.fn(),
        onData: (_raw, text) => received.push(record.id + text)
      })
      await open('a')
      await open('b')
      expect(rejected).toBe(1)
      expect(connections).toBe(2)
      for (const record of sessions.values()) record.transport?.write('ok')
      await vi.waitFor(() => expect(received.sort()).toEqual(['aok', 'bok']))
    } finally {
      sshConnectionPool.closeAll()
      server.close()
    }
  })

  it('普通 shell 错误不会触发独立重试', async () => {
    const { open, clients } = sessionFixture()
    await open('a')
    clients[0].shell.mockImplementationOnce((_opts, done) => done(new Error('PTY denied')))
    await expect(open('b')).rejects.toThrow('PTY denied')
    expect(clients).toHaveLength(1)
    expect(clients[0].end).not.toHaveBeenCalled()
  })

  it('关闭非持久信任的子终端后宿主仍持有租约', async () => {
    const { ctx, open, close, clients, sessions } = sessionFixture()
    await open('host', false)
    await openShell(ctx, 'sub', 'conn', 'host', 80, 24)
    expect(sshConnectionPool.connectionCount).toBe(0)
    close(sessions.get('sub')!)
    expect(clients[0].end).not.toHaveBeenCalled()
    close(sessions.get('host')!)
    expect(clients[0].end).toHaveBeenCalledOnce()
  })
})
