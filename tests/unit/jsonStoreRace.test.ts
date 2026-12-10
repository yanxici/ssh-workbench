import fs, { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData
  }
}))

import { JsonStore, observeTmpName } from '../../src/main/store/jsonStore'

interface Item {
  id: string
}

describe('JsonStore race & recovery', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sw-jsonrace-'))
    env.userData = dir
  })

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = ''
    }
  })

  it('R1-R6: 冷盘读-写竞态不污染缓存，后续 update 与外部删除行为正确', async () => {
    const file = join(dir, 'data', 'race.json')
    const store = new JsonStore<Item[]>(file, () => [])

    const readPromise = store.read()
    const writePromise = store.write([{ id: 'w1' }, { id: 'w2' }])
    const raced = await readPromise
    await writePromise
    expect(raced).toHaveLength(2)

    const after = await store.read()
    expect(after).toEqual([{ id: 'w1' }, { id: 'w2' }])

    const updated = await store.update((list) => [...list, { id: 'w3' }])
    expect(updated).toHaveLength(3)
    const afterUpdate = await store.read()
    expect(afterUpdate).toHaveLength(3)

    rmSync(file, { force: true })
    store.invalidate()
    const afterDelete = await store.read()
    expect(afterDelete).toEqual([])
  })

  it('R7: 20 次并发 update 与 read 混跑不丢更新', async () => {
    const store = new JsonStore<Item[]>(join(dir, 'data', 'race2.json'), () => [])
    await store.write([])
    const ops: Array<Promise<Item[]>> = []
    for (let idx = 0; idx < 20; idx += 1) {
      ops.push(store.update((list) => [...list, { id: `n${idx}` }]))
      ops.push(store.read())
    }
    await Promise.all(ops)
    const finalList = await store.read()
    expect(finalList).toHaveLength(20)
  })

  it('R8: 写盘失败回滚缓存，read() 与磁盘均保持旧值', async () => {
    const file = join(dir, 'data', 'f8.json')
    const store = new JsonStore<Item[]>(file, () => [])
    await store.write([{ id: 'old' }])

    let squatted = ''
    let squatOnce = true
    observeTmpName((tmp) => {
      if (!squatOnce) return
      squatOnce = false
      squatted = tmp
      mkdirSync(tmp)
    })

    let writeRejected = false
    try {
      await store.write([{ id: 'new' }, { id: 'new2' }])
    } catch {
      writeRejected = true
    } finally {
      squatOnce = false
      if (squatted) rmSync(squatted, { recursive: true, force: true })
    }

    expect(writeRejected).toBe(true)
    expect(squatted).not.toBe('')

    const afterFail = await store.read()
    expect(afterFail).toEqual([{ id: 'old' }])

    const onDisk = JSON.parse(readFileSync(file, 'utf-8')) as Item[]
    expect(onDisk).toEqual([{ id: 'old' }])
  })

  it('R9: 遇非 ENOENT 错误时 read 回兜底、update 明确拒绝且不隔离现场', async () => {
    const dataPath = join(dir, 'data')
    mkdirSync(dataPath, { recursive: true })
    const dirPath = join(dataPath, 'f9.json')
    mkdirSync(dirPath)
    const store = new JsonStore<Item[]>(dirPath, () => [])

    const [readRes, updateRes] = await Promise.allSettled([
      store.read(),
      store.update((list) => [...list, { id: 'x' }])
    ])

    expect(readRes.status).toBe('fulfilled')
    if (readRes.status === 'fulfilled') {
      expect(Array.isArray(readRes.value)).toBe(true)
    }
    expect(updateRes.status).toBe('rejected')
    if (updateRes.status === 'rejected') {
      const message = updateRes.reason instanceof Error ? updateRes.reason.message : String(updateRes.reason)
      expect(message).toMatch(/已放弃本次写入/)
    }
    expect(fs.existsSync(dirPath)).toBe(true)
    expect(readdirSync(dataPath).filter((name) => name.includes('.corrupt-'))).toHaveLength(0)
  })

  it('R10a-R10d: 损坏读与 write() 竞态不会把新写入改名成 .corrupt-*', async () => {
    const dataPath = join(dir, 'data')
    mkdirSync(dataPath, { recursive: true })
    const file = join(dataPath, 'f10.json')
    writeFileSync(file, '{ this is not json')
    const store = new JsonStore<Item[]>(file, () => [])

    const initial = await store.read()
    expect(initial).toEqual([])

    writeFileSync(file, '{ still broken')
    store.invalidate()
    const [, wrote] = await Promise.allSettled([store.read(), store.write([{ id: 'good' }])])
    expect(wrote.status).toBe('fulfilled')

    const corrupts = readdirSync(dataPath).filter((name) => name.includes('.corrupt-'))
    const badCorrupt = corrupts.filter((name) => {
      try {
        const parsed = JSON.parse(readFileSync(join(dataPath, name), 'utf-8')) as unknown
        return Array.isArray(parsed) && parsed.some((item) => item && (item as Item).id === 'good')
      } catch {
        return false
      }
    })
    expect(badCorrupt).toHaveLength(0)

    const finalVal = await store.read()
    expect(finalVal).toEqual([{ id: 'good' }])
  })

  it('R10e: 冷缓存 + 损坏 JSON 上调用 update() 不自死锁且正常恢复落盘', async () => {
    const dataPath = join(dir, 'data')
    mkdirSync(dataPath, { recursive: true })
    const file = join(dataPath, 'f10e.json')
    writeFileSync(file, '{ broken for mutate')
    const store = new JsonStore<Item[]>(file, () => [])

    let timer: ReturnType<typeof setTimeout> | undefined
    const raceResult = await Promise.race([
      store.update((list) => [...list, { id: 'recovered' }]).then((value) => ({ ok: true as const, value })),
      new Promise<{ ok: false; timeout: true }>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, timeout: true }), 3000)
      })
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })

    expect(raceResult.ok).toBe(true)
    if (raceResult.ok) {
      expect(raceResult.value).toEqual([{ id: 'recovered' }])
    }
    const onDisk = JSON.parse(readFileSync(file, 'utf-8')) as Item[]
    expect(onDisk).toEqual([{ id: 'recovered' }])
  })

  it('R10f: readFile 返回损坏串后在 rename/stat 窗口并发 write() 不投毒缓存且不误隔离', async () => {
    const dataPath = join(dir, 'data')
    mkdirSync(dataPath, { recursive: true })
    const file = join(dataPath, 'f10f.json')
    writeFileSync(file, '{ corrupt before write')
    const store = new JsonStore<Item[]>(file, () => [])

    const origReadFile = fs.promises.readFile
    let writePromise: Promise<void> | null = null
    fs.promises.readFile = (async function (...args: Parameters<typeof origReadFile>) {
      const out = await origReadFile.apply(fs.promises, args)
      if (args[0] === file && !writePromise) {
        // 在 readFile 刚返回损坏串、尚未进入 isolateCorrupt/statSignature 的瞬间发起并发 write
        writePromise = store.write([{ id: 'after-read' }])
      }
      return out
    }) as typeof origReadFile

    try {
      await store.read()
      if (writePromise) await writePromise
    } finally {
      fs.promises.readFile = origReadFile
    }

    const finalVal = await store.read()
    expect(finalVal).toEqual([{ id: 'after-read' }])

    const corrupts = readdirSync(dataPath).filter((name) => name.startsWith('f10f.json.corrupt-'))
    const badCorrupt = corrupts.filter((name) => {
      try {
        const parsed = JSON.parse(readFileSync(join(dataPath, name), 'utf-8')) as unknown
        return Array.isArray(parsed) && parsed.some((item) => item && (item as Item).id === 'after-read')
      } catch {
        return false
      }
    })
    expect(badCorrupt).toHaveLength(0)
  })
})
