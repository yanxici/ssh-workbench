import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { IpcResult, WinCloseReplyInput } from '@shared/types'
import { useSftpStore, fileTabKey } from '@/stores/sftpStore'
import { registerEditorDraft } from '@/stores/sftp/draftRegistry'
import { useToastStore } from '@/stores/toastStore'
import {
  checkDirtyDocuments,
  handleWinCloseRequest,
  saveAllAndCheckClean
} from '@/app/closeWindowGuard'

interface MockDiskFile {
  content: string
  mtime: number
}

let disk: Record<string, MockDiskFile>
let evictedKeys: string[]
let canceledStreams: string[]
let failReadPaths: Set<string>
let failWritePaths: Set<string>
let failStatAfterWritePaths: Set<string>
let wrotePaths: Set<string>

function ok<T>(data: T): Promise<IpcResult<T>> {
  return Promise.resolve({ ok: true, data })
}

function fail<T>(error: string): Promise<IpcResult<T>> {
  return Promise.resolve({ ok: false, error })
}

function resetStores(): void {
  useToastStore.setState({ toasts: [] })
  useSftpStore.setState({
    sessionId: 's1',
    editorsByKey: {},
    activeEditorKey: null,
    editorTabs: [],
    editing: null,
    editorDirty: false,
    editorEditSeq: 0,
    editorConflict: null,
    editorTabsLimitRequest: null,
    pendingEditorOpen: null,
    openingEditor: null,
    openEditorSeq: 0,
    activeLogKey: null
  })
}

beforeEach(() => {
  disk = {
    '/a.txt': { content: 'original-a', mtime: 1000 },
    '/b.txt': { content: 'original-b', mtime: 1000 },
    '/c.txt': { content: 'original-c', mtime: 1000 },
    '/d.txt': { content: 'original-d', mtime: 1000 },
    '/e.txt': { content: 'original-e', mtime: 1000 },
    '/f.txt': { content: 'original-f', mtime: 1000 }
  }
  evictedKeys = []
  canceledStreams = []
  failReadPaths = new Set()
  failWritePaths = new Set()
  failStatAfterWritePaths = new Set()
  wrotePaths = new Set()
  resetStores()

  vi.stubGlobal('window', {
    api: {
      editor: {
        evict: (key: string): Promise<IpcResult<void>> => {
          evictedKeys.push(key)
          return ok(undefined)
        }
      },
      sftp: {
        stat: (_sid: string, path: string): Promise<IpcResult<{ size: number; mtime: number }>> => {
          if (failStatAfterWritePaths.has(path) && wrotePaths.has(path)) return fail('stat failed')
          const entry = disk[path]
          if (!entry) return fail('ENOENT')
          return ok({ size: Buffer.byteLength(entry.content), mtime: entry.mtime })
        },
        beginReadText: (_sid: string, path: string) => {
          if (failReadPaths.has(path)) return fail('permission denied')
          const entry = disk[path]
          if (!entry) return fail('ENOENT')
          return ok({
            content: entry.content,
            encoding: 'utf-8' as const,
            size: Buffer.byteLength(entry.content),
            mtime: entry.mtime,
            received: Buffer.byteLength(entry.content),
            done: true,
            streamId: `stream:${path}`,
            mode: 'sftp' as const
          })
        },
        cancelReadText: (streamId: string): Promise<IpcResult<void>> => {
          canceledStreams.push(streamId)
          return ok(undefined)
        },
        writeText: (_sid: string, path: string, content: string): Promise<IpcResult<void>> => {
          if (failWritePaths.has(path)) return fail('disk full')
          wrotePaths.add(path)
          disk[path] = { content, mtime: (disk[path]?.mtime ?? 1000) + 100 }
          return ok(undefined)
        },
        list: () => ok([])
      }
    }
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Batch 1 前端高危回归（Bug 1 / 2 / 3 / 5）', () => {
  it('Bug 1：从文件树重新打开已打开标签不递增 rev、不丢失未保存草稿，保存后基线同步更新', async () => {
    const store = useSftpStore
    await store.getState().openEditor('s1', '/a.txt')
    const keyA = fileTabKey('s1', '/a.txt')
    const revBefore = store.getState().editorsByKey[keyA].rev

    await store.getState().openEditor('s1', '/b.txt')
    store.getState().activateEditorTab(keyA)
    store.getState().updateEditorDraft(keyA, 'unsaved-draft', true)
    store.getState().activateEditorTab(fileTabKey('s1', '/b.txt'))

    // 模拟从左侧文件树双击已打开的 A
    await store.getState().openEditor('s1', '/a.txt')
    const docA = store.getState().editorsByKey[keyA]
    expect(store.getState().activeEditorKey).toBe(keyA)
    expect(docA.rev).toBe(revBefore)
    expect(docA.content).toBe('unsaved-draft')
    expect(docA.dirty).toBe(true)

    // 保存 A（即便写后 stat 失败也应更新基线 content），切换 B 后再次从文件树打开 A 不回显旧内容
    failStatAfterWritePaths.add('/a.txt')
    const saved = await store.getState().saveEditor('saved-v2')
    expect(saved).toBe(true)
    store.getState().setEditorDirty(false)
    store.getState().activateEditorTab(fileTabKey('s1', '/b.txt'))
    await store.getState().openEditor('s1', '/a.txt')
    expect(store.getState().editorsByKey[keyA].content).toBe('saved-v2')
    expect(store.getState().editorsByKey[keyA].rev).toBe(revBefore)
  })

  it('Bug 5：保存成功 Toast 不再提示误导性的 .bak 备份文案', async () => {
    const store = useSftpStore
    await store.getState().openEditor('s1', '/a.txt')
    const saved = await store.getState().saveEditor('updated-a')
    expect(saved).toBe(true)
    const toast = useToastStore.getState().toasts.at(-1)
    expect(toast).toBeDefined()
    expect(toast?.detail).toBe('/a.txt')
    expect(`${toast?.title ?? ''} ${toast?.detail ?? ''}`).not.toContain('.bak')
  })

  it('Bug 2：第 6 个标签优先淘汰已保存标签并清理内存，打开失败不提前淘汰，全脏时弹确认', async () => {
    const store = useSftpStore
    for (const p of ['/a.txt', '/b.txt', '/c.txt', '/d.txt', '/e.txt']) {
      await store.getState().openEditor('s1', p)
    }
    const keyA = fileTabKey('s1', '/a.txt')
    const keyB = fileTabKey('s1', '/b.txt')
    // 只有 B 干净，A/C/D/E 都是脏的（当前激活的是干净的 B，避免触发单标签 pendingEditorOpen）
    store.getState().updateEditorDraft(keyA, 'dirty-a', true)
    store.getState().updateEditorDraft(fileTabKey('s1', '/c.txt'), 'dirty-c', true)
    store.getState().updateEditorDraft(fileTabKey('s1', '/d.txt'), 'dirty-d', true)
    store.getState().updateEditorDraft(fileTabKey('s1', '/e.txt'), 'dirty-e', true)
    store.getState().activateEditorTab(keyB)

    // 先测打开 F 失败：绝不提前把干净的 B 淘汰掉
    failReadPaths.add('/f.txt')
    await store.getState().openEditor('s1', '/f.txt')
    expect(store.getState().editorsByKey[keyB]).toBeDefined()
    expect(store.getState().editorTabs).toHaveLength(5)
    failReadPaths.delete('/f.txt')

    // 正常打开 F：优先淘汰最旧的干净标签 B，保留脏的 A，并释放 B 内存与搜索缓存
    await store.getState().openEditor('s1', '/f.txt')
    expect(store.getState().editorsByKey[keyB]).toBeUndefined()
    expect(store.getState().editorsByKey[keyA]?.content).toBe('dirty-a')
    expect(store.getState().editorsByKey[keyA]?.dirty).toBe(true)
    expect(store.getState().editorsByKey[fileTabKey('s1', '/f.txt')]).toBeDefined()
    expect(evictedKeys).toContain(keyB)
    expect(store.getState().editorTabs).toHaveLength(5)

    // 把 F 也标脏 -> 现在 5 个标签全部为脏，尝试打开 B 应弹确认而不是静默淘汰 A
    store.getState().updateEditorDraft(fileTabKey('s1', '/f.txt'), 'dirty-f', true)
    await store.getState().openEditor('s1', '/b.txt', true)
    expect(store.getState().editorTabsLimitRequest?.pending.path).toBe('/b.txt')
    expect(store.getState().editorsByKey[keyA]?.content).toBe('dirty-a')

    // 取消确认：保留全部 5 个脏标签
    store.getState().cancelEditorTabsLimit()
    expect(store.getState().editorTabsLimitRequest).toBeNull()
    expect(store.getState().editorsByKey[keyA]).toBeDefined()

    // 再次触发并确认淘汰最旧草稿并打开：A 被清理，B 成功打开
    await store.getState().openEditor('s1', '/b.txt', true)
    const req = store.getState().editorTabsLimitRequest!
    store.getState().confirmEditorTabsLimit(req)
    await new Promise((r) => setTimeout(r, 0))
    expect(store.getState().editorsByKey[keyA]).toBeUndefined()
    expect(store.getState().editorsByKey[keyB]?.content).toBe('original-b')
    expect(evictedKeys).toContain(keyA)
    expect(canceledStreams).toContain('stream:/a.txt')
  })

  it('Bug 3：关窗协商无脏即刻放行，有脏回复 pending，保存全部取后台最新草稿，任一失败取消关闭', async () => {
    const store = useSftpStore
    const replies: WinCloseReplyInput[] = []
    const prompted: string[] = []
    const replyClose = (input: WinCloseReplyInput): void => {
      replies.push(input)
    }

    // 1. 无脏文档：直接 allow
    await store.getState().openEditor('s1', '/a.txt')
    handleWinCloseRequest('tok-clean', store.getState, replyClose, (t) => prompted.push(t))
    expect(replies).toEqual([{ token: 'tok-clean', action: 'allow' }])
    expect(prompted).toEqual([])

    // 2. 后台标签 A 存在实时草稿（仅活在 draftRegistry 中），前台在 B
    await store.getState().openEditor('s1', '/b.txt')
    const keyA = fileTabKey('s1', '/a.txt')
    const docA = store.getState().editorsByKey[keyA]
    store.getState().updateEditorDraft(keyA, 'stale-store-copy', true)
    let liveDraftA = 'latest-codemirror-draft-a'
    let markedSavedA = false
    const unregisterA = registerEditorDraft(keyA, {
      rev: docA.rev,
      read: () => liveDraftA,
      markSaved: (savedText) => {
        if (savedText === liveDraftA) markedSavedA = true
      }
    })

    // 触发关窗请求：立即回复 pending 并唤起弹窗
    handleWinCloseRequest('tok-dirty', store.getState, replyClose, (t) => prompted.push(t))
    expect(replies.at(-1)).toEqual({ token: 'tok-dirty', action: 'pending' })
    expect(prompted).toEqual(['tok-dirty'])
    expect(checkDirtyDocuments(store.getState()).dirtyTabs.map((t) => t.path)).toEqual(['/a.txt'])

    // 3. 保存全部失败场景：模拟写盘失败 -> 返回 false，保留脏状态，不得放行关闭
    failWritePaths.add('/a.txt')
    const failedAll = await saveAllAndCheckClean(store.getState)
    expect(failedAll).toBe(false)
    expect(store.getState().editorsByKey[keyA].dirty).toBe(true)
    failWritePaths.delete('/a.txt')

    // 4. 保存全部成功场景：写入 draftRegistry 里的最新草稿并清脏 -> 返回 true
    const okAll = await saveAllAndCheckClean(store.getState)
    expect(okAll).toBe(true)
    expect(disk['/a.txt'].content).toBe('latest-codemirror-draft-a')
    expect(markedSavedA).toBe(true)
    expect(checkDirtyDocuments(store.getState()).hasDirty).toBe(false)

    // 5. 保存期间用户再次输入 -> 必须保持脏并返回 false
    store.getState().updateEditorDraft(keyA, 'v2', true)
    liveDraftA = 'v2'
    const origWrite = window.api.sftp.writeText
    window.api.sftp.writeText = async (sid, p, c, enc) => {
      liveDraftA = 'v2-typed-during-save'
      return origWrite(sid, p, c, enc)
    }
    const editedDuringSave = await saveAllAndCheckClean(store.getState)
    expect(editedDuringSave).toBe(false)
    expect(store.getState().editorsByKey[keyA].dirty).toBe(true)

    unregisterA()
  })
})
