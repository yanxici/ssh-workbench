import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnKind, LocalShellInfo, OpenLocalSessionInput, SessionInfo } from '@shared/types'
import {
  canMultiShell,
  hasRemoteShell,
  isLocalSession,
  isSshSession
} from '@/stores/session/selectors'
import { decideDropAction, formatLocalDropPaths } from '@/lib/terminalDrop'
import { useSessionStore, type SessionUi } from '@/stores/sessionStore'
import { AUTO_SHELL, buildShellOptions, normalizeDefaultShell } from '@/lib/localShellPrefs'

const of = (kind?: ConnKind): { kind?: ConnKind } => ({ kind })

describe('session kind selectors', () => {
  it('isSshSession: 缺省 kind 按 ssh，串口与本地都不算', () => {
    expect(isSshSession(of())).toBe(true)
    expect(isSshSession(of('ssh'))).toBe(true)
    expect(isSshSession(of('serial'))).toBe(false)
    expect(isSshSession(of('local'))).toBe(false)
  })

  it('isLocalSession: 只有显式 local 才算', () => {
    expect(isLocalSession(of('local'))).toBe(true)
    expect(isLocalSession(of())).toBe(false)
    expect(isLocalSession(of('ssh'))).toBe(false)
    expect(isLocalSession(of('serial'))).toBe(false)
  })

  it('hasRemoteShell: 仅 SSH（含缺省）', () => {
    expect(hasRemoteShell(of())).toBe(true)
    expect(hasRemoteShell(of('ssh'))).toBe(true)
    expect(hasRemoteShell(of('local'))).toBe(false)
    expect(hasRemoteShell(of('serial'))).toBe(false)
  })

  it('canMultiShell: SSH 或本地可多开，串口独占不可', () => {
    expect(canMultiShell(of())).toBe(true)
    expect(canMultiShell(of('ssh'))).toBe(true)
    expect(canMultiShell(of('local'))).toBe(true)
    expect(canMultiShell(of('serial'))).toBe(false)
  })
})

describe('local terminal drop', () => {
  const base = { status: 'connected' as const, fileCount: 1, altKey: false }

  it('本地会话判定为 paste，Alt 与偏好都不改变结果', () => {
    expect(decideDropAction({ ...base, kind: 'local' })).toBe('paste')
    expect(decideDropAction({ ...base, kind: 'local', altKey: true })).toBe('paste')
    expect(decideDropAction({ ...base, kind: 'local', prefMode: 'trzsz' })).toBe('paste')
  })

  it('本地会话未连接或拖的不是文件时仍然 ignore', () => {
    expect(decideDropAction({ ...base, kind: 'local', status: 'disconnected' })).toBe('ignore')
    expect(decideDropAction({ ...base, kind: 'local', fileCount: 0 })).toBe('ignore')
  })

  it('SSH 会话不受影响，仍走上传通道', () => {
    expect(decideDropAction({ ...base, kind: 'ssh' })).toBe('sftp')
  })

  it('不含空白的路径原样输出', () => {
    expect(formatLocalDropPaths(['C:\\Users\\me\\a.txt'])).toBe('C:\\Users\\me\\a.txt')
    expect(formatLocalDropPaths(['/home/me/a.txt'])).toBe('/home/me/a.txt')
  })

  it('含空格（或制表符）的路径加双引号', () => {
    expect(formatLocalDropPaths(['C:\\Program Files\\app.exe'])).toBe(
      '"C:\\Program Files\\app.exe"'
    )
    expect(formatLocalDropPaths(['/tmp/a\tb'])).toBe('"/tmp/a\tb"')
  })

  it('多个路径以单个空格拼接，逐个决定是否加引号', () => {
    expect(formatLocalDropPaths(['D:\\a.txt', 'D:\\my docs\\b.txt', 'D:\\c'])).toBe(
      'D:\\a.txt "D:\\my docs\\b.txt" D:\\c'
    )
  })

  it('空列表与空串被丢弃', () => {
    expect(formatLocalDropPaths([])).toBe('')
    expect(formatLocalDropPaths(['', 'D:\\a'])).toBe('D:\\a')
  })
})

const PWSH: LocalShellInfo = { id: 'pwsh', kind: 'pwsh', label: 'PowerShell 7', path: 'pwsh.exe' }
const CMD: LocalShellInfo = { id: 'cmd', kind: 'cmd', label: 'Command Prompt', path: 'cmd.exe' }

describe('local shell prefs helpers', () => {
  it('normalizeDefaultShell：缺省 / 空白视为 auto，其余原样', () => {
    expect(normalizeDefaultShell(undefined)).toBe(AUTO_SHELL)
    expect(normalizeDefaultShell('  ')).toBe(AUTO_SHELL)
    expect(normalizeDefaultShell('pwsh')).toBe('pwsh')
  })

  it('buildShellOptions：auto 在首位，后接探测列表', () => {
    expect(buildShellOptions([PWSH, CMD], 'cmd')).toEqual([
      { value: 'auto' },
      { value: 'pwsh', label: 'PowerShell 7' },
      { value: 'cmd', label: 'Command Prompt' }
    ])
  })

  it('buildShellOptions：保存的 Shell 未被探测到时保留并标记 missing，而不是静默回退', () => {
    const opts = buildShellOptions([PWSH], 'git-bash')
    expect(opts[opts.length - 1]).toEqual({ value: 'git-bash', missing: true })
    // 探测列表为空也不崩
    expect(buildShellOptions([], 'auto')).toEqual([{ value: 'auto' }])
  })
})

describe('local session open / inherit', () => {
  const calls: OpenLocalSessionInput[] = []
  /** 模拟主进程：无效 / 缺省 cwd 回退到固定的「家目录」，Shell 缺省回退到 pwsh */
  const HOME = 'C:\\Users\\me'
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

  beforeAll(() => {
    vi.stubGlobal('window', {
      addEventListener: () => undefined,
      api: {
        session: {
          openLocal: async (input: OpenLocalSessionInput) => {
            calls.push(input)
            const shell = input.shellId === 'cmd' ? CMD : PWSH
            const cwd = input.cwd && input.cwd.startsWith('D:\\') ? input.cwd : HOME
            const info: SessionInfo = {
              id: input.sessionId ?? 'x',
              connectionId: `local:${shell.id}`,
              connectionName: shell.label,
              kind: 'local',
              host: '',
              username: '',
              target: shell.label,
              title: shell.label,
              status: 'connected',
              createdAt: Date.now(),
              cols: input.cols ?? 80,
              rows: input.rows ?? 24,
              shell,
              cwd
            }
            return { ok: true, data: info }
          }
        }
      }
    })
  })

  afterAll(() => {
    vi.unstubAllGlobals()
  })

  beforeEach(() => {
    calls.length = 0
    useSessionStore.setState({ sessions: [], activeId: null })
  })

  const localHost = (extra: Partial<SessionUi>): SessionUi => ({
    id: 'host',
    connectionId: 'local:cmd',
    connectionName: 'Command Prompt',
    host: '',
    username: '',
    kind: 'local',
    target: 'Command Prompt',
    title: 'Command Prompt',
    status: 'connected',
    cols: 100,
    rows: 30,
    createdAt: Date.now(),
    ...extra
  })

  it('openLocal：SessionUi.cwd / shell 记录主进程回报的最终值', async () => {
    const id = await useSessionStore.getState().openLocal('cmd', 'D:\\work')
    const s = useSessionStore.getState().sessions.find((x) => x.id === id)
    expect(calls[0]).toMatchObject({ shellId: 'cmd', cwd: 'D:\\work' })
    expect(s?.cwd).toBe('D:\\work')
    expect(s?.shell?.id).toBe('cmd')
  })

  it('openLocal：传入目录被主进程回退时，记录的是回退后的目录而不是传入值', async () => {
    const id = await useSessionStore.getState().openLocal(undefined, 'relative\\dir')
    const s = useSessionStore.getState().sessions.find((x) => x.id === id)
    expect(s?.cwd).toBe(HOME)
  })

  it('无上下文新建不传 shellId / cwd，交给主进程应用设置默认值', async () => {
    await useSessionStore.getState().openLocal()
    expect(calls[0].shellId).toBeUndefined()
    expect(calls[0].cwd).toBeUndefined()
  })

  it('openTerminal（分屏 / 新终端）沿用本地宿主的 shellId 与 cwd，并紧跟其后插入', async () => {
    useSessionStore.setState({
      sessions: [localHost({ shell: CMD, cwd: 'D:\\proj' }), localHost({ id: 'tail' })],
      activeId: 'host'
    })
    const id = useSessionStore.getState().openTerminal('host')
    expect(id).toBeTruthy()
    expect(calls[0]).toMatchObject({ shellId: 'cmd', cwd: 'D:\\proj', cols: 100, rows: 30 })
    expect(useSessionStore.getState().sessions.map((x) => x.id)).toEqual(['host', id, 'tail'])
    await sleep(10)
    const s = useSessionStore.getState().sessions.find((x) => x.id === id)
    expect(s?.cwd).toBe('D:\\proj')
    expect(s?.shell?.id).toBe('cmd')
  })

  it('宿主尚未拿到主进程回报（无 shell / cwd）时不编造参数', () => {
    useSessionStore.setState({ sessions: [localHost({ status: 'connecting' })], activeId: 'host' })
    useSessionStore.getState().openTerminal('host')
    expect(calls[0].shellId).toBeUndefined()
    expect(calls[0].cwd).toBeUndefined()
  })

  it('本地会话收到带 cwd 的 status 更新后立即同步到 SessionUi.cwd', () => {
    useSessionStore.setState({
      sessions: [localHost({ id: 'local-1', cwd: 'D:\\initial' })],
      activeId: 'local-1'
    })
    // 模拟本地终端通过 OSC 7 / OSC 9;9 切换目录后主进程推送的状态更新
    useSessionStore.getState().updateStatus('local-1', 'connected', undefined, undefined, 'D:\\work')
    const session = useSessionStore.getState().sessions.find((x) => x.id === 'local-1')
    expect(session?.cwd).toBe('D:\\work')
  })

  it('只更新 cwd 的 status 事件不触发重连分割线，不重置其他字段', () => {
    useSessionStore.setState({
      sessions: [localHost({ id: 'local-2', title: 'My Terminal', cwd: 'D:\\old' })],
      activeId: 'local-2'
    })
    useSessionStore.getState().updateStatus('local-2', 'connected', undefined, undefined, 'D:\\new')
    const session = useSessionStore.getState().sessions.find((x) => x.id === 'local-2')
    expect(session?.cwd).toBe('D:\\new')
    expect(session?.title).toBe('My Terminal')
    expect(session?.status).toBe('connected')
  })
})
