import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData,
    getVersion: () => '0.0.0-test'
  }
}))

type ErrorLogModule = typeof import('../../src/main/store/errorLog')

describe('errorLog', () => {
  let errorLog: ErrorLogModule

  beforeAll(async () => {
    env.userData = mkdtempSync(join(tmpdir(), 'sw-error-log-'))
    errorLog = await import('../../src/main/store/errorLog')
  })

  afterAll(() => {
    if (env.userData) {
      rmSync(env.userData, { recursive: true, force: true })
    }
  })

  it('超长 detail 截断到 2000 字符以内并脱敏明文密码', async () => {
    await errorLog.clearErrors()
    const detail = 'password=secret123 ' + 'x'.repeat(100_000)
    const saved = await errorLog.recordError({ source: 'verify', title: 'oversized', detail })
    const list = await errorLog.listErrors()

    const stored = saved?.detail ?? ''
    expect(stored.length).toBeLessThanOrEqual(2000)
    expect(list[0]?.detail?.length ?? 0).toBeLessThanOrEqual(2000)
    expect(stored).not.toContain('password=secret123')
  })
})
