import type { RemoteFile } from '@shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cacheStats, invalidateDir, loadDir, peekDir, writeDir } from '@/lib/dirCache'

function makeFiles(count: number): RemoteFile[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `f${index}`,
    path: `/d/f${index}`,
    type: 'file',
    size: 0,
    mode: 0o644,
    modeStr: '-rw-r--r--',
    uid: 0,
    gid: 0,
    mtime: 0,
    isLink: false
  }))
}

describe('dirCache', () => {
  afterEach(() => {
    vi.useRealTimers()
    invalidateDir('s1')
    invalidateDir('s2')
    invalidateDir('bench')
  })

  it('缓存命中：重复读取同一目录不重复发请求并返回同一引用', async () => {
    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      return makeFiles(10)
    }

    const first = await loadDir('s1', '/root', fetcher)
    expect(calls).toBe(1)
    expect(first).toHaveLength(10)

    const second = await loadDir('s1', '/root', fetcher)
    expect(calls).toBe(1)
    expect(second).toBe(first)

    await loadDir('s1', '/root', fetcher)
    expect(calls).toBe(1)
  })

  it('请求去重：并发展开同一目录只发一次请求', async () => {
    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      await new Promise((resolve) => setTimeout(resolve, 30))
      return makeFiles(5)
    }

    const results = await Promise.all([
      loadDir('s1', '/a', fetcher),
      loadDir('s1', '/a', fetcher),
      loadDir('s1', '/a', fetcher)
    ])

    expect(calls).toBe(1)
    expect(results.every((entry) => entry !== null && entry.length === 5)).toBe(true)
  })

  it('会话隔离：不同 sessionId 不共享缓存', async () => {
    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      return makeFiles(3)
    }

    await loadDir('s1', '/root', fetcher)
    await loadDir('s2', '/root', fetcher)
    expect(calls).toBe(2)
  })

  it('单目录失效：写操作后必须重新请求', async () => {
    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      return makeFiles(4)
    }

    await loadDir('s1', '/root', fetcher)
    expect(calls).toBe(1)

    await loadDir('s1', '/root', fetcher)
    expect(calls).toBe(1)

    invalidateDir('s1', '/root')
    await loadDir('s1', '/root', fetcher)
    expect(calls).toBe(2)
  })

  it('整会话失效：仅清理目标会话而不影响其它会话', async () => {
    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      return makeFiles(2)
    }

    await loadDir('s1', '/a', fetcher)
    await loadDir('s1', '/b', fetcher)
    await loadDir('s2', '/a', fetcher)
    expect(calls).toBe(3)

    invalidateDir('s1')
    await loadDir('s1', '/a', fetcher)
    await loadDir('s1', '/b', fetcher)
    await loadDir('s2', '/a', fetcher)
    expect(calls).toBe(5)
  })

  it('force=true 绕过缓存强制重拉', async () => {
    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      return makeFiles(1)
    }

    await loadDir('s1', '/x', fetcher)
    await loadDir('s1', '/x', fetcher, true)
    expect(calls).toBe(2)
  })

  it('过期缓存仍可先上屏（stale-while-revalidate）并在读取时重拉', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)

    let calls = 0
    const fetcher = async (): Promise<RemoteFile[]> => {
      calls++
      return makeFiles(6)
    }

    await loadDir('s1', '/old', fetcher)
    vi.advanceTimersByTime(cacheStats().freshMs + 1000)

    const peek = peekDir('s1', '/old')
    expect(peek.cached).not.toBeNull()
    expect(peek.fresh).toBe(false)

    const refreshed = await loadDir('s1', '/old', fetcher)
    expect(calls).toBe(2)
    expect(refreshed).toHaveLength(6)
  })

  it('压测：大量目录缓存读写在时间预算内且遵循上限淘汰', () => {
    const capacity = 300
    for (let index = 0; index < capacity; index++) {
      writeDir('bench', `/cap${index}`, makeFiles(10))
    }
    let capHits = 0
    for (let index = 0; index < capacity; index++) {
      if (peekDir('bench', `/cap${index}`).cached) capHits++
    }
    expect(capHits).toBe(capacity)

    invalidateDir('bench')

    const total = 2000
    const writeStart = process.hrtime.bigint()
    for (let index = 0; index < total; index++) {
      writeDir('bench', `/dir${index}`, makeFiles(50))
    }
    const readStart = process.hrtime.bigint()
    let hits = 0
    for (let index = 0; index < total; index++) {
      if (peekDir('bench', `/dir${index}`).cached) hits++
    }
    const readEnd = process.hrtime.bigint()

    const writeMs = Number(readStart - writeStart) / 1e6
    const readMs = Number(readEnd - readStart) / 1e6

    expect(writeMs).toBeLessThan(500)
    expect(readMs).toBeLessThan(200)
    // dirCache 上限为 300 个目录，超限时淘汰最旧条目并保留最近 300 条
    expect(hits).toBe(capacity)
    expect(peekDir('bench', '/dir0').cached).toBeNull()
    expect(peekDir('bench', `/dir${total - 1}`).cached).not.toBeNull()
  })
})
