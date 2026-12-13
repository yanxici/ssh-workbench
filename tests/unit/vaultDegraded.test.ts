import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { RecordErrorInput } from '../../src/main/store/errorLog'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'

/**
 * safeStorage 降级状态与告警单测（真实 import vault）。
 *
 * 验证 safeStorage 不可用时降级状态与告警回调真实触发。
 */

describe('safeStorage degradation warning (real vault)', () => {
  let testDir: string
  let mockRecordErrorCalls: RecordErrorInput[]

  beforeEach(() => {
    testDir = mkdtempSync(join(tmpdir(), 'portix-vault-test-'))
    mockRecordErrorCalls = []

    vi.doMock('electron', () => ({
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw new Error('safeStorage unavailable')
        },
        decryptString: () => {
          throw new Error('safeStorage unavailable')
        }
      },
      app: {
        getVersion: () => '0.0.0-test',
        getPath: (name: string) => (name === 'userData' ? testDir : tmpdir())
      }
    }))

    vi.doMock('../../src/main/store/errorLog', () => ({
      recordError: (input: RecordErrorInput) => {
        mockRecordErrorCalls.push(input)
        return Promise.resolve({ id: 'test-error', at: Date.now(), count: 1, ...input })
      }
    }))
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.resetModules()
    if (testDir) {
      try {
        rmSync(testDir, { recursive: true, force: true })
      } catch {
        /* ignore */
      }
    }
  })

  it('warns once when safeStorage is unavailable and triggers recordError', async () => {
    const { setSecret, getSecret } = await import('../../src/main/store/vault')

    // First call triggers warning
    await setSecret('conn-1', { password: 'test-password-1' })

    expect(mockRecordErrorCalls.length).toBeGreaterThan(0)
    const firstCall = mockRecordErrorCalls[0]
    expect(firstCall.level).toBe('warn')
    expect(firstCall.source).toBe('vault')
    expect(firstCall.title).toContain('凭据加密服务不可用')

    const beforeSecondCall = mockRecordErrorCalls.length

    // Second call does not trigger duplicate warning
    await setSecret('conn-2', { password: 'test-password-2' })

    expect(mockRecordErrorCalls.length).toBe(beforeSecondCall)

    // Verify credentials still work in memory
    const retrieved1 = await getSecret('conn-1')
    const retrieved2 = await getSecret('conn-2')

    expect(retrieved1.password).toBe('test-password-1')
    expect(retrieved2.password).toBe('test-password-2')
  })

  it('includes clear explanation in warning message', async () => {
    const { setSecret } = await import('../../src/main/store/vault')

    await setSecret('conn-test', { password: 'pwd' })

    expect(mockRecordErrorCalls.length).toBeGreaterThan(0)
    const call = mockRecordErrorCalls[0]
    expect(call.detail).toContain('系统加密服务')
    expect(call.detail).toContain('不会持久化到磁盘')
    expect(call.detail).toContain('Linux 用户可安装 gnome-keyring')
  })

  it('allows credentials to work in memory mode despite degradation', async () => {
    const { setSecretsBulk, getSecret } = await import('../../src/main/store/vault')

    await setSecretsBulk([
      ['conn-a', { password: 'pwd-a', passphrase: 'phrase-a' }],
      ['conn-b', { password: 'pwd-b' }]
    ])

    expect(mockRecordErrorCalls.length).toBeGreaterThan(0)

    const retrievedA = await getSecret('conn-a')
    const retrievedB = await getSecret('conn-b')

    expect(retrievedA.password).toBe('pwd-a')
    expect(retrievedA.passphrase).toBe('phrase-a')
    expect(retrievedB.password).toBe('pwd-b')
  })
})
