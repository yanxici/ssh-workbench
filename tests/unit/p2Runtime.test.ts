import type { AppSettings, ConnStatus } from '@shared/types'
import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { reportRenderError } from '@/lib/errorReporter'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { terminalRegistry, useSessionStore, type SessionUi } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useTftpStore } from '@/stores/tftpStore'
import { useToastStore } from '@/stores/toastStore'

interface FakeTerminal {
  markerCalls: number
  decoCalls: number
  rows: number
  cols: number
  buffer: {
    active: {
      viewportY: number
      baseY: number
      cursorY: number
      length: number
      getLine: () => { translateToString: () => string }
    }
  }
  registerMarker: () => { dispose: () => void }
  registerDecoration: () => { dispose: () => void }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const SSH_CONN = {
  id: 'c1',
  name: 'C1',
  host: '10.0.0.1',
  username: 'root',
  kind: 'ssh' as const,
  port: 22
}

function sshSession(id: string, status: ConnStatus): SessionUi {
  return {
    id,
    connectionId: 'c1',
    connectionName: 'C1',
    host: '10.0.0.1',
    username: 'root',
    kind: 'ssh',
    target: 'root@10.0.0.1',
    title: 'C1',
    status,
    cols: 80,
    rows: 24,
    createdAt: Date.now()
  }
}

function makeFakeTerm(lineText: string, lineCount: number): FakeTerminal {
  const term: FakeTerminal = {
    markerCalls: 0,
    decoCalls: 0,
    rows: 24,
    cols: 80,
    buffer: {
      active: {
        viewportY: 0,
        baseY: 0,
        cursorY: Math.max(0, lineCount - 1),
        length: lineCount,
        getLine: () => ({ translateToString: () => lineText })
      }
    },
    registerMarker() {
      term.markerCalls += 1
      return { dispose: () => undefined }
    },
    registerDecoration() {
      term.decoCalls += 1
      return { dispose: () => undefined }
    }
  }
  return term
}

function baseSettings(overrides: Partial<AppSettings>): AppSettings {
  return {
    theme: 'light',
    colorTheme: 'vscode',
    language: 'zh-CN',
    terminal: {
      fontFamily: "'JetBrains Mono', 'Fira Code', Consolas, monospace",
      fontSize: 13.5,
      lineHeight: 1.35,
      cursorStyle: 'block',
      cursorBlink: true,
      scrollback: 3000
    },
    commandPanelPosition: 'right',
    uiDensity: 'compact',
    latencyProbe: true,
    downloadDir: '',
    autoLog: true,
    logPlainText: true,
    logTimestamp: true,
    dangerPatterns: [],
    strictHostKey: true,
    experimental: { tokens: {}, terminalRenderer: 'dom', motion: true },
    connectionGroupCollapsed: {},
    ...overrides
  }
}

function errorToasts(): ReturnType<typeof useToastStore.getState>['toasts'] {
  return useToastStore.getState().toasts.filter((t) => t.kind === 'error')
}

function resetSessions(list: SessionUi[]): void {
  useSessionStore.setState({
    sessions: list,
    activeId: list.length > 0 ? list[list.length - 1].id : null
  })
}

describe('p2Runtime', () => {
  const counters = { tftpState: 0, probe: 0, errReport: 0 }
  let settingsSnapshot: AppSettings | null = null
  let unhandled = 0
  const onUnhandledRejection = (): void => {
    unhandled += 1
  }

  beforeAll(() => {
    process.on('unhandledRejection', onUnhandledRejection)

    vi.stubGlobal('document', {
      documentElement: {
        classList: {
          toggle: () => undefined,
          contains: () => true
        },
        style: { setProperty: () => undefined }
      }
    })

    vi.stubGlobal('window', {
      matchMedia: () => ({ matches: false, addEventListener: () => undefined }),
      addEventListener: () => undefined,
      api: {
        settings: {
          get: async () => ({ ok: true, data: settingsSnapshot }),
          set: async (patch: Partial<AppSettings>) => {
            settingsSnapshot = { ...(settingsSnapshot ?? baseSettings({})), ...patch }
            return { ok: true, data: settingsSnapshot }
          }
        },
        session: {
          // 模拟 ipcRenderer.invoke 的 reject 语义，而不是返回 { ok: false }
          open: () => Promise.reject(new Error('boom-open')),
          openShell: () => Promise.reject(new Error('boom-shell')),
          reconnectCancel: async () => ({ ok: true, data: null })
        },
        tftp: {
          state: async () => {
            counters.tftpState += 1
            return { ok: true, data: null }
          },
          start: async () => ({ ok: true, data: true }),
          stop: async () => ({ ok: true, data: null })
        },
        firmware: {
          probe: async () => {
            counters.probe += 1
            return { ok: true, data: { reachable: false } }
          }
        },
        errors: {
          report: async () => {
            counters.errReport += 1
            return { ok: true, data: null }
          }
        }
      }
    })
  })

  afterAll(() => {
    useFirmwareStore.getState().stopWaitOnline()
    terminalRegistry.delete('p2-term')
    process.off('unhandledRejection', onUnhandledRejection)
    vi.unstubAllGlobals()
  })

  it('1. sessionStore：open / reconnect / openShell 的 IPC reject 落到 error 状态且不漏 unhandledRejection', async () => {
    unhandled = 0

    useToastStore.setState({ toasts: [] })
    resetSessions([])
    const openId = useSessionStore.getState().open(SSH_CONN)
    await sleep(60)
    const opened = useSessionStore.getState().sessions.find((s) => s.id === openId)
    expect(opened?.status).toBe('error')
    expect(opened?.error).toBe('boom-open')
    expect(errorToasts().length).toBeGreaterThanOrEqual(1)

    // reconnect 对 connecting/connected 会直接 return，先造一条 error 会话
    useToastStore.setState({ toasts: [] })
    resetSessions([sshSession('r1', 'error')])
    useSessionStore.getState().reconnect('r1')
    await sleep(60)
    const reconnected = useSessionStore.getState().sessions.find((s) => s.id === 'r1')
    expect(reconnected?.status).toBe('error')
    expect(reconnected?.error).toBe('boom-open')
    expect(errorToasts().length).toBeGreaterThanOrEqual(1)

    // openShell 要求主机是 connected 的 ssh 会话
    useToastStore.setState({ toasts: [] })
    resetSessions([sshSession('h1', 'connected')])
    const shellId = useSessionStore.getState().openTerminal('h1')
    await sleep(60)
    const shell = useSessionStore.getState().sessions.find((s) => s.id === shellId)
    expect(shell?.status).toBe('error')
    expect(shell?.error).toBe('boom-shell')
    expect(errorToasts().length).toBeGreaterThanOrEqual(1)
    expect(unhandled).toBe(0)
  })

  it('2. tftpStore：applyLog 的 state 拉取走 300ms 尾沿聚合', async () => {
    useTftpStore.setState({ logs: [], server: null, busy: false, lastSessionId: null })
    counters.tftpState = 0

    for (let i = 0; i < 5; i += 1) {
      useTftpStore.getState().applyLog({ level: 'info', message: `chunk ${i}`, at: Date.now() })
    }
    expect(counters.tftpState).toBe(0)
    expect(useTftpStore.getState().logs).toHaveLength(5)

    await sleep(400)
    expect(counters.tftpState).toBe(1)

    for (let i = 0; i < 3; i += 1) {
      useTftpStore.getState().applyLog({ level: 'info', message: `later ${i}`, at: Date.now() })
    }
    await sleep(400)
    expect(counters.tftpState).toBe(2)
  })

  it(
    '3. firmwareStore：关闭面板后立刻停止等待上线轮询且不再打探针',
    async () => {
      resetSessions([sshSession('s1', 'connected')])
      useFirmwareStore.setState({
        panelOpen: false,
        sessionId: 's1',
        waitPort: 22,
        wait: { waiting: false, online: false, attempts: 0 }
      })
      counters.probe = 0

      useFirmwareStore.getState().togglePanel()
      expect(useFirmwareStore.getState().sessionId).toBe('s1')

      await useFirmwareStore.getState().startWaitOnline()
      await sleep(120)
      expect(useFirmwareStore.getState().wait.waiting).toBe(true)
      const probesBefore = counters.probe
      expect(probesBefore).toBeGreaterThanOrEqual(1)

      useFirmwareStore.getState().togglePanel()
      expect(useFirmwareStore.getState().panelOpen).toBe(false)
      expect(useFirmwareStore.getState().wait.waiting).toBe(false)

      await sleep(3500)
      expect(counters.probe).toBe(probesBefore)
    },
    10000
  )

  it('4. settingsStore：update / load 后重染已存在终端的可视屏', async () => {
    const term = makeFakeTerm('ERROR boom', 40)
    terminalRegistry.set('p2-term', {
      term: term as unknown as Terminal,
      fit: {} as FitAddon,
      search: {} as SearchAddon
    })

    const errorRule = {
      id: 'r1',
      name: 'r1',
      pattern: 'ERROR',
      flags: '',
      color: '#ff0000',
      enabled: true
    }
    settingsSnapshot = baseSettings({
      outputHighlight: { enabled: true, rules: [errorRule] }
    })

    try {
      await useSettingsStore.getState().update({
        outputHighlight: { enabled: true, rules: [{ ...errorRule }] }
      })
      expect(term.markerCalls).toBeGreaterThan(0)
      expect(term.decoCalls).toBeGreaterThan(0)

      const beforeLoad = term.markerCalls
      await useSettingsStore.getState().load()
      expect(term.markerCalls).toBeGreaterThan(beforeLoad)
    } finally {
      terminalRegistry.delete('p2-term')
    }
  })

  it('5. errorReporter：去重表严格有界（超限按 LRU 淘汰）且 10s 内同键仍节流', async () => {
    counters.errReport = 0
    // 固定 stack 为常量，用 componentStack 区分不同去重键
    const fixedStack = (): Error => {
      const err = new Error('p2')
      err.stack = 'P2-STACK'
      return err
    }

    for (let i = 0; i < 250; i += 1) {
      reportRenderError(fixedStack(), `#${i}`)
    }
    await sleep(120)
    expect(counters.errReport).toBe(250)

    // 超过上限 200 后最早的键 #0 已被淘汰，再次触发应重新上报
    const before = counters.errReport
    reportRenderError(fixedStack(), '#0')
    await sleep(120)
    expect(counters.errReport).toBe(before + 1)

    // 紧接着重复同一键应在 10s 节流窗内被抑制
    const mid = counters.errReport
    reportRenderError(fixedStack(), '#0')
    await sleep(120)
    expect(counters.errReport).toBe(mid)
  })
})
