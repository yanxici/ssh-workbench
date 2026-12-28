import net from 'node:net'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Client } from 'ssh2'
import type { TunnelConfig } from '@shared/types'
import { redactSecrets } from '../../src/main/store/redact'
import { consumeRaw } from '../../src/main/ssh/zmodem/pump'
import { startDynamic } from '../../src/main/ssh/portForward/dynamicSocks5'
import { openLocalSession } from '../../src/main/ssh/session/localOps'
import { scheduleReconnect } from '../../src/main/ssh/session/reconnectOps'
import type { LocalOpsContext, ReconnectContext, SessionRecord } from '../../src/main/ssh/session/types'
import type { Session, ZmodemOps } from '../../src/main/ssh/zmodem/types'
import type { TunnelRuntime } from '../../src/main/ssh/portForward/types'

const env = vi.hoisted(() => ({ userData: '', settingsDelay: null as null | (() => Promise<void>) }))

vi.mock('electron', () => ({
  app: { getPath: () => env.userData },
  dialog: { showOpenDialog: vi.fn() }
}))

vi.mock('../../src/main/store/repository', () => ({
  getSettings: async () => {
    if (env.settingsDelay) await env.settingsDelay()
    return {
      autoLog: false,
      logPlainText: false,
      logTimestamp: false,
      autoReconnect: true,
      autoReconnectMax: 5,
      terminal: { defaultShell: 'sh', defaultCwd: '' }
    }
  }
}))

vi.mock('../../src/main/ssh/sftpManager', () => ({
  sftpManager: { upload: vi.fn(() => ['t-1']) }
}))

vi.mock('../../src/main/ssh/sessionManager', () => ({
  sessionManager: { waitUntilReady: vi.fn(), getClient: vi.fn() }
}))

import { isAppCredentialFile, localizeLocalShare } from '../../src/main/store/pathGuardHelpers'
import { firmwareOps } from '../../src/main/ssh/firmware'
import { sftpManager } from '../../src/main/ssh/sftpManager'
import { sessionManager } from '../../src/main/ssh/sessionManager'

describe('P1 backend guards and regressions', () => {
  let root = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sw-p1-'))
    env.userData = root
    env.settingsDelay = null
    mkdirSync(join(root, 'data'), { recursive: true })
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  it('#4 firmware upload/verify 拒绝凭据文件与 .. 远端路径', async () => {
    const secrets = join(root, 'data', 'secrets.json')
    writeFileSync(secrets, '{}')
    const okFw = join(root, 'ok.bin')
    writeFileSync(okFw, 'bin')

    await expect(firmwareOps.upload('s1', secrets, '/tmp')).rejects.toThrow(/凭据/)
    await expect(firmwareOps.upload('s1', okFw, '/tmp/../etc')).rejects.toThrow(/\.\./)
    await expect(firmwareOps.verify('s1', secrets, '/tmp/ok.bin')).rejects.toThrow(/凭据/)
    await expect(firmwareOps.verify('s1', okFw, '/tmp/../etc/passwd')).rejects.toThrow(/\.\./)
    expect(sftpManager.upload).not.toHaveBeenCalled()
    expect(sessionManager.waitUntilReady).not.toHaveBeenCalled()
  })

  it('#5 isAppCredentialFile 拦截衍生副本；localizeLocalShare 归一化全部回环写法', () => {
    const data = join(root, 'data')
    for (const name of [
      'secrets.json',
      'secrets.json.portix-recover',
      'secrets.json.corrupt-123',
      'secrets.json.99.uuid.tmp',
      'SECRETS.JSON.BAK'
    ]) {
      expect(isAppCredentialFile(join(data, name))).toBe(true)
    }
    expect(isAppCredentialFile(join(root, 'secrets.json.portix-recover'))).toBe(false)

    if (process.platform === 'win32') {
      expect(localizeLocalShare('\\\\localhost.\\c$\\Windows\\System32')).toBe('C:\\Windows\\System32')
      expect(localizeLocalShare('\\\\127.0.0.2\\c$\\Windows')).toBe('C:\\Windows')
      expect(localizeLocalShare('\\\\127.255.255.254\\d$\\x')).toBe('D:\\x')
      expect(localizeLocalShare('\\\\0-0-0-0-0-0-0-1.ipv6-literal.net\\c$\\Windows')).toBe('C:\\Windows')
      expect(localizeLocalShare('\\\\--1.ipv6-literal.net\\c$\\Windows')).toBe('C:\\Windows')
      expect(localizeLocalShare('\\\\0:0:0:0:0:0:0:1.ipv6-literal.net\\c$\\Windows')).toBe('C:\\Windows')
      expect(localizeLocalShare('\\\\::1.ipv6-literal.net\\c$\\Windows')).toBe('C:\\Windows')
      // 反例：非法回环与远端地址保持原样
      expect(localizeLocalShare('\\\\127.0.0.256\\c$\\x')).toBe('\\\\127.0.0.256\\c$\\x')
      expect(localizeLocalShare('\\\\128.0.0.1\\c$\\x')).toBe('\\\\128.0.0.1\\c$\\x')
      expect(localizeLocalShare('\\\\my-localhost\\c$\\x')).toBe('\\\\my-localhost\\c$\\x')
    }
  })

  it('#6 redactSecrets 脱敏反引号包裹值（含未闭合与转义）', () => {
    expect(redactSecrets('password=`s3cr3t`')).toBe('password=`***`')
    expect(redactSecrets('token=`unterminated-value')).toBe('token=`***')
    expect(redactSecrets('pwd=`a\\`b` ok')).toBe('pwd=`***` ok')
    expect(redactSecrets('note=`keep me`')).toBe('note=`keep me`')
  })

  it('#9 openLocalSession 在 await getSettings() 期间被 close 时不登记会话也不拉起 PTY', async () => {
    let cancelled = false
    env.settingsDelay = async () => {
      cancelled = true
    }
    const makeLocalTransport = vi.fn()
    const sessions = new Map<string, SessionRecord>()
    const ctx: LocalOpsContext = {
      sessions,
      pendingSizes: new Map(),
      consumeCancelled: () => cancelled,
      newRecord: vi.fn(),
      listShells: () => [{ id: 'sh', label: 'Shell', path: '/bin/sh', args: [] }],
      makeLocalTransport,
      transportEvents: () => ({ onData: () => {}, onClose: () => {} }),
      emitStatus: vi.fn(),
      failRecord: vi.fn()
    }
    await expect(openLocalSession(ctx, 'loc-1', {})).rejects.toThrow('会话已关闭')
    expect(sessions.size).toBe(0)
    expect(makeLocalTransport).not.toHaveBeenCalled()
  })

  it('#10 scheduleReconnect 覆盖旧条目时先清掉旧定时器，避免并发双触发', async () => {
    vi.useFakeTimers()
    const open = vi.fn().mockResolvedValue(undefined)
    const oldTimer = setTimeout(() => open('stale'), 1000)
    const rec = {
      id: 's1',
      connectionId: 'c1',
      connectionName: 'n1',
      cols: 80,
      rows: 24
    } as SessionRecord
    const ctx: ReconnectContext = {
      sessions: new Map(),
      reconnectState: new Map([
        ['s1', { attempt: 1, timer: oldTimer, connectionId: 'c1', title: 'n1', cols: 80, rows: 24 }]
      ]),
      reconnectEpoch: new Map(),
      pendingReconnect: new Set(),
      pendingSizes: new Map(),
      serialWaiting: new Map(),
      cancelled: new Set(),
      resumingSerial: false,
      resumeSerialQueued: false,
      getOnReconnect: () => null,
      getOnReconnectGaveUp: () => null,
      open,
      statusOf: () => 'connected',
      write: () => {}
    }
    await scheduleReconnect(ctx, rec)
    await vi.advanceTimersByTimeAsync(2500)
    expect(open).toHaveBeenCalledTimes(1)
    expect(open).not.toHaveBeenCalledWith('stale')
  })

  it('#11 consumeRaw 在 session.done 时透传输出而非吞字节', () => {
    const feed = vi.fn()
    const session = { done: true, handle: { feed } } as unknown as Session
    const out = consumeRaw(session, Buffer.from('$ prompt\r\n'), {} as ZmodemOps)
    expect(out.toString()).toBe('$ prompt\r\n')
    expect(feed).not.toHaveBeenCalled()
  })

  it('#12 dynamicSocks5 在 forwardOut 返回后发现 runtime.stale 时销毁 channel 且不入集合', async () => {
    const fakeChannel = Object.assign(new EventEmitter(), { destroy: vi.fn(), write: vi.fn(), end: vi.fn() })
    let openCb!: (err: Error | null, ch: unknown) => void
    const runtime: TunnelRuntime = {
      id: 't1',
      status: 'running',
      connectionCount: 0,
      sockets: new Set(),
      channels: new Set(),
      stale: false
    } as unknown as TunnelRuntime
    const client = {
      forwardOut: (_sh: string, _sp: number, _dh: string, _dp: number, cb: typeof openCb) => {
        openCb = cb
      }
    } as unknown as Client
    let capturedOpen!: (host: string, port: number) => Promise<unknown>
    const handleSocks5 = vi.fn((_sock: net.Socket, hooks: { open: typeof capturedOpen }) => {
      capturedOpen = hooks.open
    })
    const cfg = { bindHost: '127.0.0.1', bindPort: 0 } as TunnelConfig
    await startDynamic(runtime, cfg, client, handleSocks5 as never, vi.fn())
    const sock = net.connect(runtime.actualPort!, '127.0.0.1')
    try {
      await vi.waitFor(() => expect(handleSocks5).toHaveBeenCalledTimes(1))
      const openPromise = capturedOpen('example.com', 80)
      runtime.stale = true
      openCb(null, fakeChannel)
      await expect(openPromise).rejects.toThrow('隧道已停止')
      expect(fakeChannel.destroy).toHaveBeenCalledTimes(1)
      expect(runtime.channels.size).toBe(0)
    } finally {
      sock.destroy()
      runtime.server?.close()
    }
  })
})
