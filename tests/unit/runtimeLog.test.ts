import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData,
    getVersion: () => '2.9.6-test'
  }
}))

import {
  MAX_RUNTIME_LOG_BYTES,
  RUNTIME_LOG_FILE,
  RUNTIME_PREV_LOG_FILE,
  RuntimeLogWriter
} from '../../src/main/store/runtimeLog'
import { buildSupportEntries } from '../../src/main/store/supportBundle'

describe('有界脱敏运行日志（runtimeLog.ts）', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sw-runtime-log-'))
    env.userData = dir
  })

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = ''
    }
  })

  it('自动脱敏密码、口令、Bearer 令牌、URL 凭据与私钥块，且保留正常主机与 query 参数', async () => {
    const writer = new RuntimeLogWriter(dir, MAX_RUNTIME_LOG_BYTES)
    await writer.record(
      'error',
      'ssh',
      [
        'auth failed password=super_secret_pw',
        'passphrase="my key pass"',
        'Authorization: Bearer ghp_secretToken123',
        'proxy=http://alice:proxyPass99@10.0.0.2:8080/api?email=ops@example.com',
        '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----',
        'host=app.example.com'
      ].join(' '),
      1_700_000_000_000
    )
    await writer.flush()

    const content = readFileSync(join(dir, RUNTIME_LOG_FILE), 'utf-8')
    expect(content).not.toContain('super_secret_pw')
    expect(content).not.toContain('my key pass')
    expect(content).not.toContain('ghp_secretToken123')
    expect(content).not.toContain('proxyPass99')
    expect(content).not.toContain('b3BlbnNzaC1rZXktdjE=')
    expect(content).toContain('***')
    expect(content).toContain('[PRIVATE KEY REDACTED]')
    expect(content).toContain('http://***@10.0.0.2:8080/api?email=ops@example.com')
    expect(content).toContain('host=app.example.com')
    expect(content).toContain('ERROR [ssh]')
  })

  it('默认上限为 512 KB，超限时滚动至 runtime.prev.log 且最多保留双文件', async () => {
    expect(MAX_RUNTIME_LOG_BYTES).toBe(512 * 1024)
    const writer = new RuntimeLogWriter(dir, 256)
    for (let i = 0; i < 20; i += 1) {
      await writer.record('warn', 'sftp', `event-${String(i).padStart(2, '0')} 0123456789abcdef`, 1000 + i)
    }
    const active = join(dir, RUNTIME_LOG_FILE)
    const prev = join(dir, RUNTIME_PREV_LOG_FILE)
    expect(existsSync(active)).toBe(true)
    expect(existsSync(prev)).toBe(true)
    expect(statSync(active).size).toBeLessThanOrEqual(256)
    expect(statSync(prev).size).toBeLessThanOrEqual(256)
    expect(readdirSync(dir).sort()).toEqual([RUNTIME_LOG_FILE, RUNTIME_PREV_LOG_FILE])

    const snap = await writer.readSnapshot()
    expect(snap.activeBytes).toBeLessThanOrEqual(256)
    expect(snap.prevBytes).toBeLessThanOrEqual(256)
    expect(snap.content).toContain('event-19')

    await writer.clear()
    expect(existsSync(active)).toBe(false)
    expect(existsSync(prev)).toBe(false)
  })

  it('连续相同消息内存折叠，变化或 flush 时写出重复次数', async () => {
    const writer = new RuntimeLogWriter(dir, MAX_RUNTIME_LOG_BYTES)
    await writer.record('warn', 'pty', 'kill failed', 1000)
    await writer.record('warn', 'pty', 'kill failed', 1100)
    await writer.record('warn', 'pty', 'kill failed', 1200)
    const before = readFileSync(join(dir, RUNTIME_LOG_FILE), 'utf-8').trim().split('\n')
    expect(before).toHaveLength(1)

    await writer.record('error', 'pty', 'reader closed', 2000)
    await writer.record('error', 'pty', 'reader closed', 2100)
    await writer.flush()
    const after = readFileSync(join(dir, RUNTIME_LOG_FILE), 'utf-8')
    expect(after).toContain('(repeated x2) kill failed')
    expect(after).toContain('(repeated x1) reader closed')
  })

  it('反例：rename 被拦截时降级原地截断保持有界；rename 与 truncate 双失败必须显式抛错绝不静默吞错', async () => {
    // 场景 1：rename 失败，truncate 成功 -> 降级原地截断，保持文件不超过上限
    let truncateCalls = 0
    const writerFallback = new RuntimeLogWriter(dir, 160, {
      rename: async () => {
        throw Object.assign(new Error('DLP rename denied'), { code: 'EACCES' })
      },
      truncate: async (file) => {
        truncateCalls += 1
        const { promises } = await import('node:fs')
        const fh = await promises.open(file, 'w')
        await fh.close()
      }
    })
    for (let i = 0; i < 6; i += 1) {
      await writerFallback.record('warn', 'store', `line-${i} xxxxxxxxxxxxxxxxxxxxxxxxxxxxx`, 1000 + i)
    }
    expect(truncateCalls).toBeGreaterThan(0)
    expect(statSync(join(dir, RUNTIME_LOG_FILE)).size).toBeLessThanOrEqual(160)

    // 场景 2：rename 与 truncate 双失败 -> 必须显式抛出包含两端错误原因的异常
    const dir2 = mkdtempSync(join(tmpdir(), 'sw-runtime-fail-'))
    try {
      const writerDoubleFail = new RuntimeLogWriter(dir2, 140, {
        rename: async () => {
          throw new Error('EACCES rename blocked')
        },
        truncate: async () => {
          throw new Error('EBUSY truncate blocked')
        }
      })
      await writerDoubleFail.record('error', 'io', 'first-line-filling-buffer-0123456789abcdef', 1000)
      await expect(
        writerDoubleFail.record('error', 'io', 'second-line-triggering-rotate-0123456789abcdef', 2000)
      ).rejects.toThrow(/rename: EACCES rename blocked; truncate: EBUSY truncate blocked/)
    } finally {
      rmSync(dir2, { recursive: true, force: true })
    }
  })

  it('一键诊断包同步打包 runtime.log 与 runtime.prev.log 并二次兜底脱敏', () => {
    const entries = buildSupportEntries({
      version: '2.9.6',
      appInfo: { 版本: '2.9.6' },
      settingsJson: '{}',
      errorText: 'ok',
      runtimeLog: '[2026-01-01 00:00:00] ERROR [ssh] password=leak_in_active\n',
      runtimePrevLog: '[2026-01-01 00:00:00] WARN [ssh] Bearer secret_prev_tok\n'
    })
    const activeEntry = entries.find((e) => e.name === 'runtime.log')
    const prevEntry = entries.find((e) => e.name === 'runtime.prev.log')
    expect(activeEntry).toBeDefined()
    expect(prevEntry).toBeDefined()
    expect(activeEntry?.data.toString('utf-8')).not.toContain('leak_in_active')
    expect(prevEntry?.data.toString('utf-8')).not.toContain('secret_prev_tok')
  })
})
