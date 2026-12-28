import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData
  }
}))

import {
  JsonStore,
  onStoreNotice,
  onStoreWriteError,
  recoveryPathOf,
  resetStoreNoticeDedupForTests,
  type StoreNoticePayload,
  type StoreWriteErrorPayload
} from '../../src/main/store/jsonStore'
import { atomicWriteJson } from '../../src/main/store/jsonStoreHelpers'

interface RecordItem {
  id: string
  value?: number
}

describe('JsonStore Windows DLP .portix-recover 降级写盘、恢复与防抖合并', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sw-recover-'))
    env.userData = dir
    resetStoreNoticeDedupForTests()
  })

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = ''
    }
  })

  it('Windows DLP 拦截 rename (EACCES) 时安全降级直写、成功后清理 .portix-recover 并触发非阻塞通知', async () => {
    const file = join(dir, 'data', 'settings.json')
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(file, JSON.stringify({ id: 'initial', value: 1 }), 'utf-8')

    const notices: StoreNoticePayload[] = []
    const off = onStoreNotice((n) => notices.push(n))
    let backupSeenDuringWrite = false
    try {
      await atomicWriteJson(
        file,
        { id: 'updated', value: 2 },
        {
          platform: 'win32',
          retryBaseMs: 1,
          renameFn: async () => {
            throw Object.assign(new Error('DLP blocked rename'), { code: 'EACCES' })
          },
          directWriteFn: async (fh, bytes) => {
            // 降级覆写执行瞬间，同目录 .portix-recover 必须已保存完整原字节
            const bak = recoveryPathOf(file)
            backupSeenDuringWrite = existsSync(bak) && readFileSync(bak, 'utf-8').includes('initial')
            await fh.write(bytes, 0, bytes.length, 0)
            await fh.truncate(bytes.length)
            await fh.sync().catch(() => undefined)
          }
        }
      )
    } finally {
      off()
    }

    expect(backupSeenDuringWrite).toBe(true)
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual({ id: 'updated', value: 2 })
    // 写入成功后清理 .portix-recover
    expect(existsSync(recoveryPathOf(file))).toBe(false)
    expect(notices.some((n) => n.kind === 'degraded-write' && n.fileName === 'settings.json')).toBe(true)
  })

  it('反例：降级覆写中途失败时按原字节回滚并清理备份；若回滚也失败则保留 .portix-recover 供下次启动恢复', async () => {
    const file = join(dir, 'data', 'hosts.json')
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(file, JSON.stringify([{ id: 'orig' }]), 'utf-8')

    // 场景 A：直写失败但回滚成功 -> 原文件内容完整，.portix-recover 已清理
    await expect(
      atomicWriteJson(
        file,
        [{ id: 'half-written' }],
        {
          platform: 'win32',
          retryBaseMs: 1,
          renameFn: async () => {
            throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
          },
          directWriteFn: async (fh) => {
            await fh.write(Buffer.from('{corrupt-half'), 0, 13, 0)
            throw new Error('disk write interrupted')
          }
        }
      )
    ).rejects.toThrow('disk write interrupted')

    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual([{ id: 'orig' }])
    expect(existsSync(recoveryPathOf(file))).toBe(false)

    // 场景 B：模拟主文件损坏（进程被强杀）且同目录存在健康 .portix-recover -> 下次读取自动恢复并通知
    writeFileSync(file, '{truncated-by-power-loss', 'utf-8')
    writeFileSync(recoveryPathOf(file), JSON.stringify([{ id: 'healed-1' }]), 'utf-8')
    const notices: StoreNoticePayload[] = []
    const off = onStoreNotice((n) => notices.push(n))
    try {
      const store = new JsonStore<RecordItem[]>(file, () => [])
      const loaded = await store.read()
      expect(loaded).toEqual([{ id: 'healed-1' }])
      expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual([{ id: 'healed-1' }])
      expect(existsSync(recoveryPathOf(file))).toBe(false)
      expect(
        notices.some((n) => n.kind === 'recovered-from-backup' && n.fileName === 'hosts.json')
      ).toBe(true)
      // 不得把已成功恢复的文件误隔离为 .corrupt-*
      expect(readdirSync(join(dir, 'data')).filter((n) => n.includes('.corrupt-'))).toHaveLength(0)
    } finally {
      off()
    }
  })

  it('主文件彻底缺失但存在健康 .portix-recover 时自动恢复；无备份损坏主文件仍走隔离不静默吞掉', async () => {
    const file = join(dir, 'data', 'missing.json')
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(recoveryPathOf(file), JSON.stringify([{ id: 'from-recover' }]), 'utf-8')

    const store = new JsonStore<RecordItem[]>(file, () => [])
    expect(await store.exists()).toBe(true)
    expect(await store.read()).toEqual([{ id: 'from-recover' }])
    expect(existsSync(file)).toBe(true)
    expect(existsSync(recoveryPathOf(file))).toBe(false)

    // 反例：无 .portix-recover 且主文件损坏 -> 隔离为 .corrupt-* 而非假恢复
    writeFileSync(file, '{bad-json-no-backup', 'utf-8')
    store.invalidate()
    expect(await store.read()).toEqual([])
    expect(readdirSync(join(dir, 'data')).filter((n) => n.startsWith('missing.json.corrupt-'))).toHaveLength(1)
  })

  it('高频防抖合并写盘减少落盘次数，同步 write() 优先生效，JsonStore.flushAll() 退出必刷盘', async () => {
    const fileA = join(dir, 'data', 'debounce-a.json')
    const fileB = join(dir, 'data', 'debounce-b.json')
    let renameCountA = 0
    const storeA = new JsonStore<RecordItem[]>(fileA, () => [], {
      writeOptions: {
        renameFn: async (from, to) => {
          renameCountA += 1
          const { promises } = await import('node:fs')
          await promises.rename(from, to)
        }
      }
    })
    const storeB = new JsonStore<RecordItem[]>(fileB, () => [])

    // 连续 10 次高频防抖更新应合并为 1 次磁盘写入，且期间 read() 立即可见最新值
    for (let i = 1; i <= 10; i += 1) {
      await storeA.updateDebounced((list) => [...list, { id: `v${i}` }], 80)
    }
    expect((await storeA.read()).length).toBe(10)
    expect(renameCountA).toBe(0)

    // 另一文件独立排队，JsonStore.flushAll() 一次排空全部挂起文件
    await storeB.writeDebounced([{ id: 'b-flushed' }], 500)
    await JsonStore.flushAll()

    expect(renameCountA).toBe(1)
    expect(JSON.parse(readFileSync(fileA, 'utf-8'))).toHaveLength(10)
    expect(JSON.parse(readFileSync(fileB, 'utf-8'))).toEqual([{ id: 'b-flushed' }])

    // 反例：先挂防抖旧值，再调同步 write() 新值，防抖定时器绝不能反向把新值覆盖成旧值
    await storeB.writeDebounced([{ id: 'stale-debounced' }], 40)
    await storeB.write([{ id: 'authoritative-sync' }])
    await new Promise((r) => setTimeout(r, 80))
    expect(await storeB.read()).toEqual([{ id: 'authoritative-sync' }])
    expect(JSON.parse(readFileSync(fileB, 'utf-8'))).toEqual([{ id: 'authoritative-sync' }])
  })

  it('并发 read() 撞上 .portix-recover 恢复窗口不会误隔离或用空兜底污染缓存', async () => {
    const dataDir = join(dir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const file = join(dataDir, 'concurrent-recover.json')
    writeFileSync(file, '{corrupt-main', 'utf-8')
    writeFileSync(recoveryPathOf(file), JSON.stringify([{ id: 'healed-concurrent' }]), 'utf-8')

    const { promises: fsp } = await import('node:fs')
    const store = new JsonStore<RecordItem[]>(file, () => [], {
      writeOptions: {
        renameFn: async (from, to) => {
          await new Promise((r) => setTimeout(r, 25))
          await fsp.rename(from, to)
        }
      }
    })

    const [r1, r2, r3] = await Promise.all([store.read(), store.read(), store.read()])
    expect(r1).toEqual([{ id: 'healed-concurrent' }])
    expect(r2).toEqual([{ id: 'healed-concurrent' }])
    expect(r3).toEqual([{ id: 'healed-concurrent' }])
    expect(await store.read()).toEqual([{ id: 'healed-concurrent' }])
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual([{ id: 'healed-concurrent' }])
    expect(existsSync(recoveryPathOf(file))).toBe(false)
    expect(readdirSync(dataDir).filter((n) => n.includes('.corrupt-'))).toHaveLength(0)

    // 缺失主文件 + 合法 .portix-recover 时并发 read() 同样不会把缓存写脏为 []
    const missingFile = join(dataDir, 'concurrent-enoent.json')
    writeFileSync(recoveryPathOf(missingFile), JSON.stringify([{ id: 'healed-enoent' }]), 'utf-8')
    const missingStore = new JsonStore<RecordItem[]>(missingFile, () => [], {
      writeOptions: {
        renameFn: async (from, to) => {
          await new Promise((r) => setTimeout(r, 25))
          await fsp.rename(from, to)
        }
      }
    })
    const [m1, m2] = await Promise.all([missingStore.read(), missingStore.read()])
    expect(m1).toEqual([{ id: 'healed-enoent' }])
    expect(m2).toEqual([{ id: 'healed-enoent' }])
  })

  it('健康 read() 清理残留 .portix-recover 经 mutateChain 串行，绝不误删并发 DLP 降级直写的备份', async () => {
    const dataDir = join(dir, 'data')
    mkdirSync(dataDir, { recursive: true })
    const file = join(dataDir, 'dlp-race.json')
    writeFileSync(file, JSON.stringify([{ id: 'orig' }]), 'utf-8')

    let releaseWrite!: () => void
    const writePaused = new Promise<void>((resolve) => {
      releaseWrite = resolve
    })
    let backupIntactAfterRead = false
    let enteredDirectWrite!: () => void
    const directWriteEntered = new Promise<void>((resolve) => {
      enteredDirectWrite = resolve
    })

    const store = new JsonStore<RecordItem[]>(file, () => [], {
      writeOptions: {
        platform: 'win32',
        retryBaseMs: 1,
        renameFn: async () => {
          throw Object.assign(new Error('DLP blocked'), { code: 'EACCES' })
        },
        directWriteFn: async (fh, bytes) => {
          enteredDirectWrite()
          await writePaused
          backupIntactAfterRead = existsSync(recoveryPathOf(file))
          await fh.write(bytes, 0, bytes.length, 0)
          await fh.truncate(bytes.length)
        }
      }
    })

    // 预先触发一次健康读，在写盘中途再并行触发另一次无缓存读取
    const writePromise = store.write([{ id: 'updated' }])
    await directWriteEntered
    // 绕开内存缓存直接模拟另一侧冷读撞上正在执行的降级直写
    const reader = new JsonStore<RecordItem[]>(file, () => [])
    expect(await store.read()).toEqual([{ id: 'updated' }])
    expect(existsSync(recoveryPathOf(file))).toBe(true)
    releaseWrite()
    await writePromise
    expect(backupIntactAfterRead).toBe(true)
    expect(await reader.read()).toEqual([{ id: 'updated' }])
  })

  it('防抖异步 flush 失败不再静默吞错：必须打印 console.error 并回调 onStoreWriteError', async () => {
    const file = join(dir, 'data', 'debounce-fail.json')
    const store = new JsonStore<RecordItem[]>(file, () => [], {
      writeOptions: {
        platform: 'linux',
        retryBaseMs: 1,
        renameFn: async () => {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })
        }
      }
    })

    const errors: StoreWriteErrorPayload[] = []
    const off = onStoreWriteError((info) => errors.push(info))
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await store.writeDebounced([{ id: 'will-fail' }], 15)
      await vi.waitFor(() => expect(errors).toHaveLength(1), { timeout: 2000 })
      expect(errors[0]).toMatchObject({
        file,
        fileName: 'debounce-fail.json',
        code: 'ENOSPC'
      })
      expect(errors[0].error).toContain('no space left on device')
      expect(errSpy).toHaveBeenCalled()
    } finally {
      off()
      errSpy.mockRestore()
    }
  })

  it('反例：防抖快照 B 未落盘时同步 write(C) 失败，缓存回滚到真实磁盘基线 A 而非幽灵值 B', async () => {
    const file = join(dir, 'data', 'ghost-cache.json')
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(file, JSON.stringify([{ id: 'disk-A' }]), 'utf-8')
    let failWrite = false
    const store = new JsonStore<RecordItem[]>(file, () => [], {
      writeOptions: {
        platform: 'linux',
        retryBaseMs: 1,
        renameFn: async (from, to) => {
          if (failWrite) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
          const { promises } = await import('node:fs')
          await promises.rename(from, to)
        }
      }
    })
    expect(await store.read()).toEqual([{ id: 'disk-A' }])
    await store.writeDebounced([{ id: 'unflushed-B' }], 500)
    failWrite = true
    await expect(store.write([{ id: 'failed-C' }])).rejects.toThrow('disk full')
    // 后续 read() 不得返回从未落盘的 B，必须回到磁盘上的 A
    expect(await store.read()).toEqual([{ id: 'disk-A' }])
    expect(JSON.parse(readFileSync(file, 'utf-8'))).toEqual([{ id: 'disk-A' }])
  })

  it('反例：recoverLocked 写回失败 (persisted=false) 后连续 read() 不得重复恢复刷屏', async () => {
    const file = join(dir, 'data', 'recover-loop.json')
    mkdirSync(join(dir, 'data'), { recursive: true })
    writeFileSync(file, '{corrupt', 'utf-8')
    writeFileSync(recoveryPathOf(file), JSON.stringify([{ id: 'from-bak' }]), 'utf-8')
    let renameCalls = 0
    const notices: StoreNoticePayload[] = []
    const off = onStoreNotice((n) => notices.push(n))
    try {
      const store = new JsonStore<RecordItem[]>(file, () => [], {
        writeOptions: {
          platform: 'linux',
          retryBaseMs: 1,
          renameFn: async () => {
            renameCalls += 1
            throw Object.assign(new Error('read-only fs'), { code: 'EROFS' })
          }
        }
      })
      expect(await store.read()).toEqual([{ id: 'from-bak' }])
      const callsAfterFirst = renameCalls
      const noticesAfterFirst = notices.filter((n) => n.kind === 'recovered-from-backup').length
      expect(await store.read()).toEqual([{ id: 'from-bak' }])
      expect(await store.read()).toEqual([{ id: 'from-bak' }])
      expect(renameCalls).toBe(callsAfterFirst)
      expect(notices.filter((n) => n.kind === 'recovered-from-backup')).toHaveLength(noticesAfterFirst)
    } finally {
      off()
    }
  })
})
