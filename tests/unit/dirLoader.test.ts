import type { IpcResult, RemoteFile } from '@shared/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { requestDirs, type DirBatchResponse } from '@/lib/dirLoader'

interface IpcCall {
  kind: 'list' | 'listMany'
  sessionId: string
  dirs: string[]
}

interface FakeSftpIpc {
  calls: IpcCall[]
  list: (sessionId: string, dir: string) => Promise<IpcResult<RemoteFile[]>>
  listMany: (sessionId: string, dirs: string[]) => Promise<IpcResult<DirBatchResponse>>
}

function makeFiles(dir: string): RemoteFile[] {
  return [
    {
      name: dir,
      path: `${dir}/x`,
      type: 'file',
      size: 0,
      mode: 0o644,
      modeStr: '-rw-r--r--',
      uid: 0,
      gid: 0,
      mtime: 0,
      isLink: false
    }
  ]
}

function createDefaultIpc(overrides: Partial<Pick<FakeSftpIpc, 'list' | 'listMany'>> = {}): FakeSftpIpc {
  const calls: IpcCall[] = []
  const ipc: FakeSftpIpc = {
    calls,
    list: async (sessionId, dir) => {
      calls.push({ kind: 'list', sessionId, dirs: [dir] })
      if (overrides.list) return overrides.list(sessionId, dir)
      return { ok: true, data: makeFiles(dir) }
    },
    listMany: async (sessionId, dirs) => {
      calls.push({ kind: 'listMany', sessionId, dirs: [...dirs] })
      if (overrides.listMany) return overrides.listMany(sessionId, dirs)
      const out: DirBatchResponse = { dirs: {}, errors: {} }
      for (const dir of dirs) out.dirs[dir] = makeFiles(dir)
      return { ok: true, data: out }
    }
  }
  vi.stubGlobal('window', { api: { sftp: { list: ipc.list, listMany: ipc.listMany } } })
  return ipc
}

describe('dirLoader', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('同一帧内的多个目录合并成一次 listMany 并按需分发', async () => {
    const ipc = createDefaultIpc()
    const [first, second, third] = await Promise.all([
      requestDirs('s1-merge', ['/a']),
      requestDirs('s1-merge', ['/b']),
      requestDirs('s1-merge', ['/c'])
    ])

    expect(ipc.calls).toHaveLength(1)
    const call = ipc.calls[0]
    expect(call?.kind).toBe('listMany')
    expect([...(call?.dirs ?? [])].sort().join()).toBe('/a,/b,/c')
    expect(Object.keys(first.dirs).join()).toBe('/a')
    expect(Object.keys(second.dirs).join()).toBe('/b')
    expect(Object.keys(third.dirs).join()).toBe('/c')
  })

  it('单目录请求退回单条 list 而不走批量通道', async () => {
    const ipc = createDefaultIpc()
    const res = await requestDirs('s1-single', ['/only'])

    expect(ipc.calls).toHaveLength(1)
    expect(ipc.calls[0]?.kind).toBe('list')
    expect(res.dirs['/only']).toHaveLength(1)
  })

  it('重复目录在同一批内自动去重', async () => {
    const ipc = createDefaultIpc()
    await Promise.all([
      requestDirs('s1-dedup', ['/x']),
      requestDirs('s1-dedup', ['/x']),
      requestDirs('s1-dedup', ['/y'])
    ])

    expect(ipc.calls).toHaveLength(1)
    expect([...(ipc.calls[0]?.dirs ?? [])].sort().join()).toBe('/x,/y')
  })

  it('会话切换丢弃上一批未发出请求，不跨会话串目录', async () => {
    const ipc = createDefaultIpc()
    const firstPromise = requestDirs('s1-switch', ['/a'])
    const secondPromise = requestDirs('s2-switch', ['/b'])
    const [first, second] = await Promise.all([firstPromise, secondPromise])

    expect(Object.keys(first.dirs)).toHaveLength(0)
    expect(first.errors['/a']).toBeTruthy()
    expect(Object.keys(second.dirs).join()).toBe('/b')

    const sent = ipc.calls.flatMap((entry) => entry.dirs)
    expect(sent).not.toContain('/a')
    expect(ipc.calls).toHaveLength(1)
    expect(ipc.calls[0]?.dirs.join()).toBe('/b')
  })

  it('部分目录失败时失败项进入 errors，成功项正常返回', async () => {
    createDefaultIpc({
      listMany: async (_sessionId, dirs) => {
        const out: DirBatchResponse = { dirs: {}, errors: {} }
        for (const dir of dirs) {
          if (dir === '/denied') out.errors[dir] = 'Permission denied'
          else out.dirs[dir] = makeFiles(dir)
        }
        return { ok: true, data: out }
      }
    })

    const [okRes, badRes] = await Promise.all([
      requestDirs('s1-partial', ['/ok']),
      requestDirs('s1-partial', ['/denied'])
    ])

    expect(okRes.dirs['/ok']).toHaveLength(1)
    expect(badRes.errors['/denied']).toBe('Permission denied')
    expect(badRes.dirs['/denied']).toBeUndefined()
  })

  it('批量调用抛错时所有等待者都能正常兑现且不挂死', async () => {
    createDefaultIpc({
      listMany: async () => {
        throw new Error('channel closed')
      }
    })

    const [first, second] = await Promise.all([
      requestDirs('s1-throw', ['/a']),
      requestDirs('s1-throw', ['/b'])
    ])

    expect(first).toBeDefined()
    expect(Object.keys(first.dirs)).toHaveLength(0)
    expect(first.errors['/a']).toBeTruthy()
    expect(second).toBeDefined()
    expect(Object.keys(second.dirs)).toHaveLength(0)
    expect(second.errors['/b']).toBeTruthy()
  })

  it('12 个目录同帧请求合并为 1 条 IPC（相对旧路径 12 条）', async () => {
    const total = 12
    const dirs = Array.from({ length: total }, (_, index) => `/d${index}`)
    const ipc = createDefaultIpc()

    await Promise.all(dirs.map((dir) => requestDirs('s1-bench', [dir])))

    expect(ipc.calls).toHaveLength(1)
    expect(ipc.calls[0]?.kind).toBe('listMany')
    expect(ipc.calls[0]?.dirs).toHaveLength(total)
    expect(total).toBe(12)
  })
})
