import type { PersistedPane, SplitLayoutMap } from '@shared/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface StubSession {
  id: string
  connectionId: string
  status: string
}

interface SplitStubState {
  sessions: StubSession[]
  openTerminalReturn: string | null
  settings: { splitLayout: SplitLayoutMap }
  updates: Array<{ splitLayout?: SplitLayoutMap }>
  uidSeq: number
}

const stub = vi.hoisted((): SplitStubState => ({
  sessions: [],
  openTerminalReturn: null,
  settings: { splitLayout: {} },
  updates: [],
  uidSeq: 0
}))

// 会话列表由测试驱动，其余 action 用空实现（persist 只看 sessions 的 id/connectionId）
vi.mock('@/stores/sessionStore', () => ({
  useSessionStore: {
    getState: () => ({
      sessions: stub.sessions,
      close: () => undefined,
      setActive: () => undefined,
      openTerminal: () => stub.openTerminalReturn,
      activeId: null
    })
  }
}))

// update() 永不 resolve：用来证明「内存里已经是新布局」不是靠 IPC 回包
vi.mock('@/stores/settingsStore', () => ({
  useSettingsStore: {
    getState: () => ({
      settings: stub.settings,
      update: (patch: { splitLayout?: SplitLayoutMap }) => {
        stub.updates.push(patch)
        return new Promise<void>(() => undefined)
      }
    }),
    setState: (
      arg:
        | { settings: { splitLayout: SplitLayoutMap } }
        | ((state: { settings: { splitLayout: SplitLayoutMap } }) => {
            settings: { splitLayout: SplitLayoutMap }
          })
    ) => {
      const cur = stub.settings
      const next = typeof arg === 'function' ? arg({ settings: cur }) : arg
      stub.settings = next.settings
    }
  }
}))

vi.mock('@/stores/toastStore', () => ({
  useToastStore: {
    getState: () => ({
      push: () => undefined
    })
  }
}))

vi.mock('@/lib/utils', () => ({
  uid: (): string => `id${(stub.uidSeq += 1)}`,
  cn: (...args: Array<string | false | null | undefined>): string => args.filter(Boolean).join(' ')
}))

import { isNestedPane, resetPaneIndex } from '@/lib/paneRegistry'
import { useSplitStore } from '@/stores/splitStore'

function layoutOf(): SplitLayoutMap {
  return stub.settings.splitLayout ?? {}
}

function resetSplitEnv(): void {
  stub.sessions = []
  stub.openTerminalReturn = null
  stub.settings = { splitLayout: {} }
  stub.updates = []
  stub.uidSeq = 0
  resetPaneIndex()
  useSplitStore.setState({
    trees: {},
    syncByTab: {},
    zoomedPaneByTab: {},
    syncMutedIds: {},
    draggingSplit: false,
    refitTick: 0
  })
}

describe('splitPersist', () => {
  beforeEach(() => {
    resetSplitEnv()
  })

  afterEach(() => {
    resetSplitEnv()
  })

  it('C13-A：splitPane 开出的副窗格被判为嵌套格，标签主人格不是嵌套格', () => {
    // 走真实入口 splitPane 而不是 setState：paneRegistry 索引只在 reindex() 里刷新
    stub.sessions = [
      { id: 's1', connectionId: 'connA', status: 'connected' },
      { id: 's2', connectionId: 'connB', status: 'connected' },
      { id: 's3', connectionId: 'connC', status: 'connected' }
    ]
    stub.openTerminalReturn = 's2'

    const newPane = useSplitStore.getState().splitPane('s1', 'row')
    expect(newPane).toBe('s2')
    expect(isNestedPane('s2')).toBe(true)
    expect(isNestedPane('s1')).toBe(false)
  })

  it('C13-C：persist 保留副窗格所属连接的旧布局、同步更新内存 settings 并发出落盘 IPC', () => {
    stub.sessions = [
      { id: 's1', connectionId: 'connA', status: 'connected' },
      { id: 's2', connectionId: 'connB', status: 'connected' },
      { id: 's3', connectionId: 'connC', status: 'connected' }
    ]
    stub.openTerminalReturn = 's2'
    useSplitStore.getState().splitPane('s1', 'row')

    const existingConnB: PersistedPane = { t: 'l', c: 'connB' }
    stub.settings.splitLayout = { connB: existingConnB }
    stub.updates.length = 0

    useSplitStore.getState().setDragging(true)
    useSplitStore.getState().setDragging(false)

    const afterSplit = layoutOf()
    expect(afterSplit.connA).toBeDefined()
    expect(afterSplit.connB).toBeDefined()
    // 证明内存 settings 已同步更新（update 永不 resolve，不依赖 IPC 回包）
    expect(stub.settings.splitLayout.connA).toBeDefined()
    expect(stub.updates).toHaveLength(1)
  })

  it('C13-B1：合回单格后删除该连接的持久化布局记录', () => {
    stub.sessions = [
      { id: 's1', connectionId: 'connA', status: 'connected' },
      { id: 's2', connectionId: 'connB', status: 'connected' }
    ]
    stub.openTerminalReturn = 's2'
    useSplitStore.getState().splitPane('s1', 'row')
    expect(layoutOf().connA).toBeDefined()

    useSplitStore.setState({ trees: {} })
    stub.sessions = [{ id: 's1', connectionId: 'connA', status: 'connected' }]
    useSplitStore.getState().setDragging(true)
    useSplitStore.getState().setDragging(false)

    expect(layoutOf().connA).toBeUndefined()
  })

  it('C13-B2/B3：closePane 缩回单格后同步读到的布局已无该连接记录（防止窗格复活）', () => {
    stub.sessions = [
      { id: 's5', connectionId: 'connD', status: 'connected' },
      { id: 's6', connectionId: 'connD', status: 'connected' }
    ]
    useSplitStore.setState({
      trees: {
        s5: {
          type: 'split',
          id: 'sp2',
          dir: 'col',
          ratio: 0.5,
          children: [
            { type: 'leaf', sessionId: 's5' },
            { type: 'leaf', sessionId: 's6' }
          ]
        }
      },
      syncByTab: {}
    })

    useSplitStore.getState().setDragging(true)
    useSplitStore.getState().setDragging(false)
    expect(layoutOf().connD).toBeDefined()

    useSplitStore.getState().closePane('s6')
    stub.sessions = [{ id: 's5', connectionId: 'connD', status: 'connected' }]
    expect(layoutOf().connD).toBeUndefined()
  })
})
