import net from 'node:net'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Client } from 'ssh2'
import { validateIpcArgs } from '../../src/main/ipc/validators'
import { buildSupportEntries, redactSettings } from '../../src/main/store/supportBundle'
import { parseLsOutput } from '../../src/main/ssh/shellFs/lsParser'
import { connectViaSocks5 } from '../../src/main/util/proxySockets'
import { splitIncompleteAnsi, stripAnsi } from '../../src/main/ssh/ansiStripper'
import { execCollect } from '../../src/main/ssh/exec'
import { ensureProbeTicker, probeOne, probeTick } from '../../src/main/ssh/session/probeTicker'
import { noteTrzszInput } from '../../src/main/ssh/session/outputStream'
import type { ProbeTickerContext, SessionRecord } from '../../src/main/ssh/session/types'

const env = vi.hoisted(() => {
  // 模块加载时 vault.ts / errorLog.ts 会立刻读取 app.getPath('userData')，必须在 hoisted 阶段建临时目录
  const { mkdtempSync: mk } = require('node:fs') as typeof import('node:fs')
  const { tmpdir: td } = require('node:os') as typeof import('node:os')
  const { join: jn } = require('node:path') as typeof import('node:path')
  return { userData: mk(jn(td(), 'sw-p2p3-init-')), encryptionAvailable: true }
})

vi.mock('electron', () => ({
  app: { getPath: () => env.userData, getVersion: () => '2.10.0' },
  safeStorage: {
    isEncryptionAvailable: () => env.encryptionAvailable,
    encryptString: (s: string) => Buffer.from(`enc:${s}`),
    decryptString: (b: Buffer) => b.toString().replace(/^enc:/, '')
  }
}))

import { getSecret, setSecret, setSecretsBulk } from '../../src/main/store/vault'

describe('P2/P3 backend regressions', () => {
  let root = ''

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sw-p2p3-'))
    env.userData = root
    env.encryptionAvailable = true
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  afterAll(() => {
    rmSync(env.userData, { recursive: true, force: true })
  })

  it('#14 redactSettings 保留 strictHostKey 且 boot.log 先脱敏再截尾', () => {
    const out = JSON.parse(
      redactSettings(JSON.stringify({ strictHostKey: true, update: { proxyPassword: 'p1' } }))
    ) as { strictHostKey: boolean; update: { proxyPassword: string } }
    expect(out.strictHostKey).toBe(true)
    expect(out.update.proxyPassword).toBe('（已剔除）')

    const priv =
      '-----BEGIN RSA PRIVATE KEY-----\n' +
      'SECRETBODYLINE\n'.repeat(20_000) +
      '-----END RSA PRIVATE KEY-----\nend\n'
    const entries = buildSupportEntries({
      version: '2.10.0',
      appInfo: {},
      settingsJson: '{}',
      errorText: '',
      bootLog: priv
    })
    const boot = entries.find((e) => e.name === 'boot.log')!.data.toString('utf8')
    expect(boot).not.toContain('SECRETBODYLINE')
    expect(boot).toContain('[PRIVATE KEY REDACTED]')
  })

  it('#16 validators 强制端口为 1..65535 整数', () => {
    expect(validateIpcArgs('tunnel:save', [{ name: 't', bindPort: 22.5 }])).not.toBeNull()
    expect(validateIpcArgs('tunnel:save', [{ name: 't', bindPort: 8080, targetPort: 0 }])).not.toBeNull()
    expect(validateIpcArgs('tunnel:save', [{ name: 't', bindPort: 8080, targetPort: 65536 }])).not.toBeNull()
    expect(validateIpcArgs('discover:scan', ['r', '10.0.0.0/24', [22, 80.5]])).not.toBeNull()
    expect(validateIpcArgs('discover:scan', ['r', '10.0.0.0/24', [22, 70000]])).not.toBeNull()
    expect(validateIpcArgs('known:probe', ['h', 22.1])).not.toBeNull()
    expect(validateIpcArgs('known:refresh', ['h', 0])).not.toBeNull()
    expect(validateIpcArgs('net:probe', ['h', 65536])).not.toBeNull()
    expect(validateIpcArgs('tunnel:save', [{ name: 't', bindPort: 8080, targetPort: 22 }])).toBeNull()
    expect(validateIpcArgs('discover:scan', ['r', '10.0.0.0/24', [22, 443]])).toBeNull()
  })

  it('#18/#20 execCollect 处理通道 error 且超过缓冲上限后仍继续触发 onChunk', async () => {
    const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() })
    const errClient = { exec: (_c: string, cb: (e: null, s: unknown) => void) => cb(null, ch) } as unknown as Client
    const errPromise = execCollect(errClient, 'cmd', 5000)
    ch.emit('error', new Error('channel boom'))
    const errRes = await errPromise
    expect(errRes.status).toBe('error')
    expect(errRes.error).toContain('channel boom')

    const ch2 = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: vi.fn() })
    const streamClient = { exec: (_c: string, cb: (e: null, s: unknown) => void) => cb(null, ch2) } as unknown as Client
    const chunks: string[] = []
    const p2 = execCollect(streamClient, 'cmd', 5000, undefined, 10, (_s, c) => chunks.push(c))
    ch2.emit('data', Buffer.from('a'.repeat(5000)))
    ch2.emit('data', Buffer.from('TAIL-CHUNK'))
    ch2.emit('close', 0)
    const res2 = await p2
    expect(res2.stdout.length).toBeLessThanOrEqual(5000)
    expect(chunks.join('')).toContain('TAIL-CHUNK')
  })

  it('#18/#19 probeTicker 仅针对 SSH 会话运行且处理 stream error', () => {
    vi.useFakeTimers()
    const stopSpy = vi.fn()
    const localRec = { id: 'l1', kind: 'local', closed: false, status: 'connected' } as SessionRecord
    const ctx: ProbeTickerContext = {
      sessions: new Map([['l1', localRec]]),
      probeTimer: null,
      probeCursor: 0,
      getProbeBusyChecker: () => null,
      getHandlers: () => null
    }
    ensureProbeTicker(ctx)
    expect(ctx.probeTimer).not.toBeNull()
    probeTick(ctx)
    expect(ctx.probeTimer).toBeNull()

    const ch = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), close: stopSpy })
    const sshRec = {
      id: 's1',
      kind: 'ssh',
      closed: false,
      status: 'connected',
      client: { exec: (_c: string, cb: (e: null, s: unknown) => void) => cb(null, ch) }
    } as unknown as SessionRecord
    probeOne(ctx, sshRec)
    ch.emit('error', new Error('reset'))
    expect(sshRec.probing).toBe(false)
  })

  it('#26 lsParser 保留远端文件名尾部空格', () => {
    const parsed = parseLsOutput('/tmp', '-rw-r--r-- 1 root root 12 Jan 1 00:00 trailing  \n')
    expect(parsed).toHaveLength(1)
    expect(parsed[0].name).toBe('trailing  ')
  })

  it('#27 connectViaSocks5 支持 IPv6 并拒绝非法端口及超长认证凭据', async () => {
    await expect(
      connectViaSocks5({
        proxyHost: '127.0.0.1',
        proxyPort: 1,
        targetHost: 'example.com',
        targetPort: 0
      })
    ).rejects.toThrow(/端口/)

    const received: Buffer[] = []
    const srv = net.createServer((sock) => {
      sock.once('data', () => {
        sock.write(Buffer.from([0x05, 0x00]))
        sock.once('data', (req) => {
          received.push(Buffer.from(req))
          sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 80]))
        })
      })
    })
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
    const port = (srv.address() as net.AddressInfo).port
    try {
      const sock = await connectViaSocks5({
        proxyHost: '127.0.0.1',
        proxyPort: port,
        targetHost: '[::1]',
        targetPort: 22
      })
      sock.destroy()
      expect(received[0][3]).toBe(0x04)
      expect(received[0].subarray(4, 20)).toEqual(Buffer.from('00000000000000000000000000000001', 'hex'))
    } finally {
      srv.close()
    }

    const authSrv = net.createServer((sock) => {
      sock.once('data', () => sock.write(Buffer.from([0x05, 0x02])))
    })
    await new Promise<void>((r) => authSrv.listen(0, '127.0.0.1', r))
    const authPort = (authSrv.address() as net.AddressInfo).port
    try {
      await expect(
        connectViaSocks5({
          proxyHost: '127.0.0.1',
          proxyPort: authPort,
          username: 'u'.repeat(256),
          password: 'pw',
          targetHost: 'example.com',
          targetPort: 22
        })
      ).rejects.toThrow(/255/)
    } finally {
      authSrv.close()
    }
  })

  it('#35 ansiStripper 支持跨 chunk 剥离 CSI / OSC 序列', () => {
    const s1 = splitIncompleteAnsi('a\x1b[3', '')
    expect(stripAnsi(s1.ready)).toBe('a')
    const s2 = splitIncompleteAnsi('1mb', s1.pending)
    expect(stripAnsi(s2.ready)).toBe('b')
    expect(s2.pending).toBe('')
  })

  it('#38 noteTrzszInput 记录最近 trz/tsz 输入并忽略无关文本', () => {
    const rec = { kind: 'ssh' } as SessionRecord
    noteTrzszInput(rec, 'cat README.md\r')
    expect(rec.lastTrzszInputAt).toBeUndefined()
    noteTrzszInput(rec, 't')
    noteTrzszInput(rec, 'r')
    noteTrzszInput(rec, 'z\r')
    expect(rec.lastTrzszInputAt).toBeTypeOf('number')
  })

  it('#44 vault 在 encryption 可用时覆盖写入会清理 memoryFallback 旧项', async () => {
    env.encryptionAvailable = false
    await setSecret('c1', { password: 'old-mem-password' })
    await setSecret('c2', { password: 'old-bulk-password' })

    env.encryptionAvailable = true
    await setSecret('c1', {})
    await setSecretsBulk([['c2', {}]])

    env.encryptionAvailable = false
    expect(await getSecret('c1')).toEqual({})
    expect(await getSecret('c2')).toEqual({})
  })
})
