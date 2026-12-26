import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Terminal } from '@xterm/xterm'
import type { IpcResult, RuntimeLogSnapshot, StoreNoticeEvent } from '@shared/types'
import { IPC } from '@shared/ipc'
import { fileTabKey, useSftpStore } from '@/stores/sftpStore'
import { saveAllAndCheckClean } from '@/app/closeWindowGuard'
import { useToastStore } from '@/stores/toastStore'
import { terminalRegistry, useSessionStore, type SessionUi } from '@/stores/sessionStore'
import { useSplitStore } from '@/stores/splitStore'
import { useCwdStore, forgetCwd } from '@/stores/cwdStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { resetPaneIndex, setPaneOwner } from '@/lib/paneRegistry'
import {
  confirmTerminalPaste,
  handleTerminalData,
  sendTerminalInput
} from '@/components/terminal/terminalView/terminalInput'
import {
  runRuntimeLogClear,
  runRuntimeLogReload
} from '@/components/settings/runtimeLogController'

function ok<T>(data: T): Promise<IpcResult<T>> {
  return Promise.resolve({ ok: true, data })
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function makeSession(over: Partial<SessionUi> & { id: string }): SessionUi {
  return {
    connectionId: `conn-${over.id}`,
    connectionName: `Host-${over.id}`,
    host: '10.0.0.1',
    username: 'root',
    kind: 'ssh',
    target: 'root@10.0.0.1',
    title: `Host-${over.id}`,
    status: 'connected',
    cols: 80,
    rows: 24,
    createdAt: 1000,
    ...over
  }
}

function makeFakeTerm(opts: {
  line: string
  bufferType?: 'normal' | 'alternate'
  onPaste?: (text: string) => void
}): { term: Terminal; setLine: (next: string) => void; focusCount: () => number } {
  let currentLine = opts.line
  let focused = 0
  const term = {
    buffer: {
      active: {
        type: opts.bufferType ?? 'normal',
        baseY: 0,
        cursorY: 0,
        length: 1,
        getLine: () => ({
          isWrapped: false,
          translateToString: () => currentLine
        })
      }
    },
    paste: (text: string) => {
      opts.onPaste?.(text)
    },
    focus: () => {
      focused += 1
    }
  } as unknown as Terminal
  return {
    term,
    setLine: (next) => {
      currentLine = next
    },
    focusCount: () => focused
  }
}

beforeEach(() => {
  useToastStore.setState({ toasts: [] })
  resetPaneIndex()
  useSplitStore.setState({
    trees: {},
    syncByTab: {},
    zoomedPaneByTab: {},
    syncMutedIds: {},
    draggingSplit: false,
    refitTick: 0
  })
  useSessionStore.setState({ sessions: [], activeId: null })
  useMetricsStore.setState({ panelOpen: false, monitored: {}, order: [] })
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
})

afterEach(() => {
  terminalRegistry.clear()
  forgetCwd('sess-a')
  forgetCwd('sess-b')
  resetPaneIndex()
  vi.unstubAllGlobals()
})

describe('Bug 1：流式加载中断（loadError）禁止 saveEditor / saveAllEditors 静默截断覆写', () => {
  it('finishEditorStream(streamId, true) 置位 loadError 并阻断单文件与批量保存，重载后复位可正常保存', async () => {
    const writes: Array<{ path: string; content: string }> = []
    let readDone = false
    let remoteText = 'FULL-10MB-REMOTE-CONTENT'

    vi.stubGlobal('window', {
      api: {
        sftp: {
          stat: () => ok({ size: remoteText.length, mtime: 2000 }),
          beginReadText: (_sid: string, path: string) =>
            ok({
              content: readDone ? remoteText : 'PARTIAL-FIRST-CHUNK',
              encoding: 'utf-8' as const,
              size: remoteText.length,
              mtime: 2000,
              received: readDone ? remoteText.length : 19,
              done: readDone,
              streamId: readDone ? null : `stream:${path}`,
              mode: 'sftp' as const
            }),
          cancelReadText: () => ok(undefined),
          writeText: (_sid: string, path: string, content: string) => {
            writes.push({ path, content })
            remoteText = content
            return ok(undefined)
          },
          list: () => ok([])
        }
      }
    })

    const store = useSftpStore
    await store.getState().openEditor('s1', '/etc/big.conf')
    const key = fileTabKey('s1', '/etc/big.conf')
    expect(store.getState().editorsByKey[key]?.loading).toBe(true)
    expect(store.getState().editorsByKey[key]?.loadError).toBe(false)

    // 模拟流式续载失败（chunk === null）且用户在部分内容上有未保存修改
    store.getState().updateEditorDraft(key, 'PARTIAL-EDITED', true)
    store.getState().finishEditorStream('stream:/etc/big.conf', true)

    const failedDoc = store.getState().editorsByKey[key]
    expect(failedDoc?.loading).toBe(false)
    expect(failedDoc?.streamId).toBeNull()
    expect(failedDoc?.loadError).toBe(true)

    // 1. saveEditor 必须拒绝保存，不得截断远端文件
    const savedSingle = await store.getState().saveEditor('PARTIAL-EDITED')
    expect(savedSingle).toBe(false)
    expect(writes).toHaveLength(0)

    // 2. UnsavedExitDialog -> Save All（saveAllEditors / saveAllAndCheckClean）同样必须拒绝
    const savedAll = await saveAllAndCheckClean(store.getState)
    expect(savedAll).toBe(false)
    expect(writes).toHaveLength(0)
    expect(remoteText).toBe('FULL-10MB-REMOTE-CONTENT')
    expect(store.getState().editorsByKey[key]?.dirty).toBe(true)

    // 3. 重新完整载入后 loadError 复位为 false，保存恢复正常
    readDone = true
    await store.getState().openEditor('s1', '/etc/big.conf', true)
    expect(store.getState().editorsByKey[key]?.loadError).toBe(false)
    const savedAfterReload = await store.getState().saveEditor('FULL-UPDATED')
    expect(savedAfterReload).toBe(true)
    expect(writes).toEqual([{ path: '/etc/big.conf', content: 'FULL-UPDATED' }])

    // 核对 useEditorStream.ts 在读块失败分支确实传入 failed=true
    const streamSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/files/remoteEditor/useEditorStream.ts'),
      'utf8'
    )
    expect(streamSrc).toContain('finishEditorStream(streamId, true)')
  })
})

describe('Bug 2：敏感提示行禁止同步广播，过期 PasteConfirmDialog sensitiveContext 仍抑制录入', () => {
  it('sourceSensitive=true 时只写当前会话，不向同标签分屏广播也不污染对端输入缓冲', () => {
    const writes: Array<[string, string]> = []
    const broadcasts: Array<[string[], string]> = []

    vi.stubGlobal('window', {
      api: {
        session: {
          write: (id: string, data: string) => {
            writes.push([id, data])
            return ok(undefined)
          },
          broadcast: (ids: string[], data: string) => {
            broadcasts.push([ids, data])
            return ok(undefined)
          }
        }
      }
    })

    useSessionStore.setState({
      activeId: 'sess-a',
      sessions: [makeSession({ id: 'sess-a' }), makeSession({ id: 'sess-b' })]
    })
    useSplitStore.setState({
      trees: {
        'sess-a': {
          type: 'split',
          id: 'sp-1',
          dir: 'v',
          ratio: 0.5,
          children: [
            { type: 'leaf', sessionId: 'sess-a' },
            { type: 'leaf', sessionId: 'sess-b' }
          ]
        }
      },
      syncByTab: { 'sess-a': true }
    })
    setPaneOwner('sess-a', 'sess-a')
    setPaneOwner('sess-b', 'sess-a')

    // 敏感输入：严禁广播给 sess-b，也不得推进 sess-b 的 cwd
    sendTerminalInput('sess-a', 'cd /secret\r', true)
    expect(writes).toEqual([['sess-a', 'cd /secret\r']])
    expect(broadcasts).toEqual([])
    expect(useCwdStore.getState().path['sess-b']).toBeUndefined()

    // 正常输入对照：非敏感时正常广播给同标签双窗格
    sendTerminalInput('sess-a', 'cd /public\r', false)
    expect(broadcasts).toEqual([[['sess-a', 'sess-b'], 'cd /public\r']])
    expect(useCwdStore.getState().path['sess-b']).toBe('/public')
  })

  it('弹窗确认时即便远端提示符已变回普通 shell，sensitiveContext=true 仍经 suppressInputRecordRef 阻断入缓冲与广播', () => {
    const writes: Array<[string, string]> = []
    const broadcasts: Array<[string[], string]> = []
    const suppressInputRecordRef = { current: false }

    vi.stubGlobal('window', {
      api: {
        session: {
          write: (id: string, data: string) => {
            writes.push([id, data])
            return ok(undefined)
          },
          broadcast: (ids: string[], data: string) => {
            broadcasts.push([ids, data])
            return ok(undefined)
          }
        }
      }
    })

    useSessionStore.setState({
      activeId: 'sess-a',
      sessions: [makeSession({ id: 'sess-a' }), makeSession({ id: 'sess-b' })]
    })
    useSplitStore.setState({
      trees: {
        'sess-a': {
          type: 'split',
          id: 'sp-2',
          dir: 'v',
          ratio: 0.5,
          children: [
            { type: 'leaf', sessionId: 'sess-a' },
            { type: 'leaf', sessionId: 'sess-b' }
          ]
        }
      },
      syncByTab: { 'sess-a': true }
    })
    setPaneOwner('sess-a', 'sess-a')
    setPaneOwner('sess-b', 'sess-a')

    // 模拟弹窗打开时为 Password:，用户点确认时屏幕已切回普通 shell 提示符
    const fakeA = makeFakeTerm({
      line: 'root@host:~# ',
      onPaste: (text) => {
        handleTerminalData({
          sessionId: 'sess-a',
          term: fakeA.term,
          data: text,
          suppressInputRecordRef
        })
      }
    })
    const fakeB = makeFakeTerm({ line: 'root@host:~# ' })
    terminalRegistry.set('sess-a', { term: fakeA.term } as never)
    terminalRegistry.set('sess-b', { term: fakeB.term } as never)

    confirmTerminalPaste({
      sessionId: 'sess-a',
      finalText: 'cd /vault-secret\r',
      sensitiveContext: true,
      suppressInputRecordRef
    })

    // 1. 仅写入 sess-a，绝不广播给 sess-b，也不更新 sess-a / sess-b 的 cwd
    expect(writes).toEqual([['sess-a', 'cd /vault-secret\r']])
    expect(broadcasts).toEqual([])
    expect(useCwdStore.getState().path['sess-a']).toBeUndefined()
    expect(useCwdStore.getState().path['sess-b']).toBeUndefined()
    expect(suppressInputRecordRef.current).toBe(false)

    // 2. 一次性抑制已复位，后续正常按键照常记录并广播
    handleTerminalData({
      sessionId: 'sess-a',
      term: fakeA.term,
      data: 'cd /normal\r',
      suppressInputRecordRef
    })
    expect(useCwdStore.getState().path['sess-a']).toBe('/normal')
    expect(broadcasts).toEqual([[['sess-a', 'sess-b'], 'cd /normal\r']])
  })
})

describe('Bug 6：UpdateInstallConfirmModal 走 Portal 置顶且 UpdateBadge/UpdateSection 按 downloaded 门控复位', () => {
  it('UpdateInstallConfirmModal 使用 createPortal(..., document.body)、--z-peek 与 autoFocus 取消按钮', () => {
    const modalSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/settings/UpdateInstallConfirmModal.tsx'),
      'utf8'
    )
    const modalCode = modalSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    expect(modalCode).toContain('createPortal(')
    expect(modalCode).toContain('document.body')
    expect(modalCode).toContain('z-(--z-peek)')
    expect(modalCode).toContain("zIndex: 'var(--z-peek)'")
    expect(modalCode).toContain('autoFocus')
    expect(modalCode).not.toContain('<Modal')
  })

  it('UpdateSection 与 UpdateBadge 均在非 downloaded 阶段门控并自动复位 confirmInstallOpen', () => {
    const sectionSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/settings/UpdateSection.tsx'),
      'utf8'
    )
    const badgeSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/layout/UpdateBadge.tsx'),
      'utf8'
    )

    for (const src of [sectionSrc, badgeSrc]) {
      expect(src).toContain('open={confirmInstallOpen && isDownloaded}')
      expect(src).toContain('if (confirmInstallOpen && !isDownloaded) setConfirmInstallOpen(false)')
    }

    // UpdateBadge 的复位 effect 必须在 early-return `if (!visible || !status) return null` 之前
    const resetIdx = badgeSrc.indexOf(
      'if (confirmInstallOpen && !isDownloaded) setConfirmInstallOpen(false)'
    )
    const earlyReturnIdx = badgeSrc.indexOf('if (!visible || !status) return null')
    expect(resetIdx).toBeGreaterThan(-1)
    expect(earlyReturnIdx).toBeGreaterThan(resetIdx)
  })
})

describe('Bug 7：metricsStore.startAllConnected 仅启动已连接的 SSH 会话，跳过本地终端与串口', () => {
  it('过滤 kind=local、kind=serial 与未连接 SSH，仅对已连接 SSH（含缺省 kind）发起采样', async () => {
    const started: string[] = []
    vi.stubGlobal('window', {
      api: {
        metrics: {
          start: (id: string) => {
            started.push(id)
            return ok(undefined)
          },
          stop: () => ok(undefined),
          suspend: () => ok(undefined),
          resume: () => ok(undefined),
          states: () => ok([])
        }
      }
    })

    useSessionStore.setState({
      sessions: [
        makeSession({ id: 'ssh-1', kind: 'ssh', status: 'connected' }),
        makeSession({ id: 'ssh-legacy', kind: undefined, status: 'connected' }),
        makeSession({ id: 'local-1', kind: 'local', status: 'connected' }),
        makeSession({ id: 'serial-1', kind: 'serial', status: 'connected' }),
        makeSession({ id: 'ssh-down', kind: 'ssh', status: 'disconnected' })
      ]
    })

    await useMetricsStore.getState().startAllConnected()
    expect(started).toEqual(['ssh-1', 'ssh-legacy'])
  })
})

describe('Bug 8：RuntimeLogView 刷新/清空竞态守卫、卸载保护与读失败展示', () => {
  it('清空后迟到的旧 reload 响应不得复活已清空日志，且并发 reload 不得覆盖新快照或过早清 loading', async () => {
    const reqSeqRef = { current: 0 }
    const mountedRef = { current: true }
    let snapshot: RuntimeLogSnapshot | null = {
      content: 'initial-line',
      activeBytes: 12,
      prevBytes: 0,
      maxBytes: 512 * 1024,
      truncated: false
    }
    let loading = false
    let clearing = false
    let loadFailed = false
    let clearedToastCount = 0

    // 1. reload #1 在途期间执行 clearRuntimeLog，clear 完成后 reload #1 才回包 -> 不得复活旧日志
    const slowReload = deferred<RuntimeLogSnapshot | null>()
    const pReload1 = runRuntimeLogReload({
      reqSeqRef,
      mountedRef,
      read: () => slowReload.promise,
      setLoading: (v) => {
        loading = v
      },
      setLoadFailed: (v) => {
        loadFailed = v
      },
      setSnapshot: (s) => {
        snapshot = s
      }
    })
    expect(loading).toBe(true)

    await runRuntimeLogClear({
      reqSeqRef,
      mountedRef,
      clear: () => Promise.resolve(undefined),
      setLoading: (v) => {
        loading = v
      },
      setClearing: (v) => {
        clearing = v
      },
      setLoadFailed: (v) => {
        loadFailed = v
      },
      resetSnapshot: () => {
        snapshot = {
          content: '',
          activeBytes: 0,
          prevBytes: 0,
          maxBytes: 512 * 1024,
          truncated: false
        }
      },
      onCleared: () => {
        clearedToastCount += 1
      }
    })
    expect(loading).toBe(false)
    expect(clearing).toBe(false)
    expect(clearedToastCount).toBe(1)
    expect(snapshot?.content).toBe('')

    slowReload.resolve({
      content: 'STALE-RESURRECTED-LOG',
      activeBytes: 21,
      prevBytes: 0,
      maxBytes: 512 * 1024,
      truncated: false
    })
    await pReload1
    expect(snapshot?.content).toBe('')

    // 2. 并发 reload A (慢) 与 reload B (快)：A 先/后回来都不能覆盖 B，也不能提前把 loading 置 false
    const reqA = deferred<RuntimeLogSnapshot | null>()
    const reqB = deferred<RuntimeLogSnapshot | null>()
    const pA = runRuntimeLogReload({
      reqSeqRef,
      mountedRef,
      read: () => reqA.promise,
      setLoading: (v) => {
        loading = v
      },
      setLoadFailed: (v) => {
        loadFailed = v
      },
      setSnapshot: (s) => {
        snapshot = s
      }
    })
    const pB = runRuntimeLogReload({
      reqSeqRef,
      mountedRef,
      read: () => reqB.promise,
      setLoading: (v) => {
        loading = v
      },
      setLoadFailed: (v) => {
        loadFailed = v
      },
      setSnapshot: (s) => {
        snapshot = s
      }
    })

    // A 在 B 完成前先返回 -> 忽略且不能清掉 B 的 loading
    reqA.resolve({
      content: 'OLD-A',
      activeBytes: 5,
      prevBytes: 0,
      maxBytes: 512 * 1024,
      truncated: false
    })
    await pA
    expect(loading).toBe(true)
    expect(snapshot?.content).toBe('')

    reqB.resolve({
      content: 'FRESH-B',
      activeBytes: 7,
      prevBytes: 0,
      maxBytes: 512 * 1024,
      truncated: false
    })
    await pB
    expect(loading).toBe(false)
    expect(snapshot?.content).toBe('FRESH-B')

    // 3. 读取失败时置位 loadFailed 而非伪装成空日志
    await runRuntimeLogReload({
      reqSeqRef,
      mountedRef,
      read: () => Promise.resolve(null),
      setLoading: (v) => {
        loading = v
      },
      setLoadFailed: (v) => {
        loadFailed = v
      },
      setSnapshot: (s) => {
        snapshot = s
      }
    })
    expect(loadFailed).toBe(true)
    expect(loading).toBe(false)

    // 4. 卸载后回包静默丢弃，不触发任何 state 更新
    const afterUnmount = deferred<RuntimeLogSnapshot | null>()
    let writesAfterUnmount = 0
    const pUnmount = runRuntimeLogReload({
      reqSeqRef,
      mountedRef,
      read: () => afterUnmount.promise,
      setLoading: () => {
        writesAfterUnmount += 1
      },
      setLoadFailed: () => {
        writesAfterUnmount += 1
      },
      setSnapshot: () => {
        writesAfterUnmount += 1
      }
    })
    writesAfterUnmount = 0
    mountedRef.current = false
    afterUnmount.resolve({
      content: 'LATE',
      activeBytes: 4,
      prevBytes: 0,
      maxBytes: 512 * 1024,
      truncated: false
    })
    await pUnmount
    expect(writesAfterUnmount).toBe(0)

    const viewSrc = readFileSync(
      join(process.cwd(), 'src/renderer/src/components/settings/RuntimeLogView.tsx'),
      'utf8'
    )
    expect(viewSrc).toContain('disabled={!hasContent || clearing}')
    expect(viewSrc).toContain("t('settings.ext.errorLog.runtimeLoadFailed')")
  })
})

describe('Bug 9：Preload EVT_STORE_NOTICE 启动期缓冲与排空（sandbox:true 兼容）', () => {
  it('在渲染层订阅前到达的通知会被模块级队列缓冲（上限 16），订阅挂载瞬间按序送达且不重复', async () => {
    const handlers = new Map<string, Array<(ev: unknown, payload: unknown) => void>>()
    const ipcRendererMock = {
      on: vi.fn((ch: string, fn: (ev: unknown, payload: unknown) => void) => {
        const list = handlers.get(ch) ?? []
        list.push(fn)
        handlers.set(ch, list)
      }),
      removeListener: vi.fn((ch: string, fn: (ev: unknown, payload: unknown) => void) => {
        const list = handlers.get(ch) ?? []
        handlers.set(
          ch,
          list.filter((item) => item !== fn)
        )
      })
    }

    vi.resetModules()
    vi.doMock('electron', () => ({ ipcRenderer: ipcRendererMock }))
    try {
      const { eventsApi } = await import('../../src/preload/api/events')

      // 模块初始化即注册单一 EVT_STORE_NOTICE 监听
      const noticeHandlers = handlers.get(IPC.EVT_STORE_NOTICE) ?? []
      expect(noticeHandlers).toHaveLength(1)

      const emit = (notice: StoreNoticeEvent): void => {
        for (const fn of [...(handlers.get(IPC.EVT_STORE_NOTICE) ?? [])]) {
          fn({}, notice)
        }
      }

      // 1. 订阅前到达的两条启动期通知必须被缓冲，订阅后立即按序回放
      emit({ kind: 'recovered-from-backup', fileName: 'connections.json' })
      emit({ kind: 'degraded-write', fileName: 'settings.json', code: 'EACCES' })

      const received1: StoreNoticeEvent[] = []
      const off1 = eventsApi.storeNotice((e) => received1.push(e))
      expect(received1).toEqual([
        { kind: 'recovered-from-backup', fileName: 'connections.json' },
        { kind: 'degraded-write', fileName: 'settings.json', code: 'EACCES' }
      ])

      // 2. 第二个订阅者挂载时队列已排空，不重复回放；实时事件同时送达两个订阅者
      const received2: StoreNoticeEvent[] = []
      const off2 = eventsApi.storeNotice((e) => received2.push(e))
      expect(received2).toEqual([])

      emit({ kind: 'degraded-write', fileName: 'commands.json', code: 'EPERM' })
      expect(received1).toHaveLength(3)
      expect(received2).toEqual([
        { kind: 'degraded-write', fileName: 'commands.json', code: 'EPERM' }
      ])

      // 3. 全部退订后进入队列有界上限测试（发 20 条，保留最新 16 条）
      off1()
      off2()
      for (let i = 1; i <= 20; i++) {
        emit({ kind: 'degraded-write', fileName: `f-${i}.json` })
      }
      const bounded: StoreNoticeEvent[] = []
      const off3 = eventsApi.storeNotice((e) => bounded.push(e))
      expect(bounded).toHaveLength(16)
      expect(bounded[0].fileName).toBe('f-5.json')
      expect(bounded[15].fileName).toBe('f-20.json')
      off3()

      // 仅注册过一次底层 ipcRenderer.on，无监听泄漏
      expect(handlers.get(IPC.EVT_STORE_NOTICE)).toHaveLength(1)
    } finally {
      vi.doUnmock('electron')
      vi.resetModules()
    }
  })
})
