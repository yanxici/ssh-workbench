import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackupDetail, RemoteFile } from '@shared/types'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface BackupHarness {
  sessions: Array<{ id: string; title: string; host: string }>
  readText: (sessionId: string, path: string) => Promise<{ content: string; encoding: 'utf-8' }>
  list: (sessionId: string, path: string) => Promise<RemoteFile[]>
  writes: string[]
  writeText: (sessionId: string, path: string, content: string, encoding?: string) => Promise<void>
  saved: BackupDetail[]
  detail: Pick<BackupDetail, 'files'>
}

const state = vi.hoisted(() => ({
  harness: null as BackupHarness | null
}))

function currentHarness(): BackupHarness {
  if (!state.harness) throw new Error('backup harness not initialized')
  return state.harness
}

vi.mock('../../src/main/ssh/sessionManager', () => ({
  sessionManager: {
    list: () => currentHarness().sessions,
    waitUntilReady: async () => undefined
  }
}))

vi.mock('../../src/main/ssh/sftpManager', () => ({
  sftpManager: {
    readText: (sessionId: string, path: string) => currentHarness().readText(sessionId, path),
    list: (sessionId: string, path: string) => currentHarness().list(sessionId, path),
    writeText: (sessionId: string, path: string, content: string, encoding?: string) =>
      currentHarness().writeText(sessionId, path, content, encoding)
  }
}))

vi.mock('../../src/main/store/backups', () => ({
  backupStore: {
    newId: (name: string) => `b-${name}`,
    save: async (detail: BackupDetail) => {
      currentHarness().saved.push(detail)
    },
    detail: async () => currentHarness().detail
  }
}))

import { BACKUP_CANCELED, createBackup, restoreBackup } from '../../src/main/ssh/configBackup'

function installHarness(overrides: Partial<BackupHarness> = {}): BackupHarness {
  const harness: BackupHarness = {
    sessions: [{ id: 's1', title: 'lab', host: '10.0.0.1' }],
    readText: async () => ({ content: 'port 22', encoding: 'utf-8' }),
    list: async () => {
      throw new Error('not a directory')
    },
    writes: [],
    writeText: async (_sessionId, targetPath) => {
      harness.writes.push(targetPath)
    },
    saved: [],
    detail: { files: [] },
    ...overrides
  }
  state.harness = harness
  return harness
}

const SRC_PATH = join(__dirname, '..', '..', 'src/main/ssh/configBackup.ts')

function lineOf(source: string, needle: string, fromIndex = 0): number | null {
  const idx = source.indexOf(needle, fromIndex)
  if (idx < 0) return null
  return source.slice(0, idx).split('\n').length
}

describe('configBackup cancel semantics', () => {
  beforeEach(() => {
    installHarness()
  })

  it('对照组：不取消时 createBackup 与 restoreBackup 都能正常完成', async () => {
    const createHarness = installHarness()
    const created = await createBackup('s1', 'ok', ['/etc/ssh/sshd_config'])
    expect(created.fileCount).toBe(1)
    expect(createHarness.saved).toHaveLength(1)

    const restoreHarness = installHarness({
      detail: { files: [{ path: '/etc/a.conf', size: 1, content: 'x', encoding: 'utf-8' }] }
    })
    const restored = await restoreBackup('b-ok', 's1', ['/etc/a.conf'])
    expect(restored.restored).toBe(1)
    expect(restored.failed).toHaveLength(0)
    expect(restoreHarness.writes).toHaveLength(1)
  })

  it('addFile 读取抛出的 BACKUP_CANCELED 必须透传且不落盘', async () => {
    const harness = installHarness({
      readText: async () => {
        throw new Error(BACKUP_CANCELED)
      }
    })
    await expect(createBackup('s1', 'cancel-read', ['/etc/a.conf'])).rejects.toThrow(BACKUP_CANCELED)
    expect(harness.saved).toHaveLength(0)
  })

  it('walk 目录遍历收到取消异常必须透传，不把目录当文件采集', async () => {
    const harness = installHarness({
      list: async () => {
        throw new Error(BACKUP_CANCELED)
      }
    })
    await expect(createBackup('s1', 'cancel-walk', ['/etc/ssh'])).rejects.toThrow(BACKUP_CANCELED)
    expect(harness.saved).toHaveLength(0)
  })

  it('restoreBackup 写完后取消必须抛出 BACKUP_CANCELED 且只写入一次', async () => {
    const token = { cancelled: false }
    let writes = 0
    installHarness({
      writeText: async () => {
        writes += 1
        token.cancelled = true
      },
      detail: { files: [{ path: '/etc/a.conf', size: 1, content: 'x', encoding: 'utf-8' }] }
    })

    await expect(restoreBackup('b-1', 's1', ['/etc/a.conf'], token)).rejects.toThrow(BACKUP_CANCELED)
    expect(writes).toBe(1)
  })

  it('静态护栏：三处 catch 透传取消且 restoreBackup 先计数 restored 再检查取消', () => {
    const source = readFileSync(SRC_PATH, 'utf8')
    const rethrows: number[] = []
    let from = 0
    for (;;) {
      const line = lineOf(source, 'if (isCanceledError(err)) throw err', from)
      if (!line) break
      rethrows.push(line)
      from = source.indexOf('if (isCanceledError(err)) throw err', from) + 1
    }
    expect(rethrows.length).toBeGreaterThanOrEqual(3)

    const restoredIdx = source.indexOf('restored += 1')
    const restoredLine = lineOf(source, 'restored += 1')
    const catchLine =
      restoredLine === null ? null : lineOf(source, '} catch (err) {', source.indexOf('\n', restoredIdx))
    const ensureLine =
      restoredLine === null ? null : lineOf(source, 'ensureNotCanceled(token)', restoredIdx)

    expect(restoredLine).not.toBeNull()
    expect(catchLine).not.toBeNull()
    expect(ensureLine).not.toBeNull()
    expect((ensureLine ?? 0) > (catchLine ?? 0)).toBe(true)
  })
})
