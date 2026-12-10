import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({ userData: '' }))

vi.mock('electron', () => ({
  app: {
    getPath: () => env.userData
  }
}))

import { JsonStore } from '../../src/main/store/jsonStore'

interface RecordItem {
  id: string
}

describe('JsonStore external reload & cache', () => {
  let dir = ''

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sw-jsonstore-'))
    env.userData = dir
  })

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true })
      dir = ''
    }
  })

  it('支持缺失兜底、外部改写感知、并发 update、invalidate 与删除回退', async () => {
    const file = join(dir, 'data', 'test.json')
    const store = new JsonStore<RecordItem[]>(file, () => [])

    const first = await store.read()
    expect(first).toEqual([])

    await store.write([{ id: 'a' }])
    const afterWrite = await store.read()
    expect(afterWrite).toEqual([{ id: 'a' }])

    // 等一个短窗口确保 mtime 变化，模拟外部手改 JSON
    await new Promise((resolve) => setTimeout(resolve, 20))
    writeFileSync(file, JSON.stringify([{ id: 'a' }, { id: 'external' }], null, 2), 'utf-8')
    const afterExternal = await store.read()
    expect(afterExternal).toHaveLength(2)
    expect(afterExternal.some((item) => item.id === 'external')).toBe(true)

    const updated = await store.update((list) => [...list, { id: 'b' }])
    expect(updated).toHaveLength(3)
    const afterUpdate = await store.read()
    expect(afterUpdate).toHaveLength(3)

    await Promise.all(
      Array.from({ length: 30 }, (_, idx) => store.update((list) => [...list, { id: `c${idx}` }]))
    )
    const afterConcurrent = await store.read()
    expect(afterConcurrent).toHaveLength(33)

    const onDisk = JSON.parse(readFileSync(file, 'utf-8')) as RecordItem[]
    expect(onDisk).toHaveLength(33)

    store.invalidate()
    const afterInvalidate = await store.read()
    expect(afterInvalidate).toHaveLength(33)

    rmSync(file)
    store.invalidate()
    const afterDelete = await store.read()
    expect(afterDelete).toEqual([])
  })
})
