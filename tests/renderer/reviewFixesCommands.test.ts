import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Command, CommandVariable, IpcResult } from '@shared/types'
import {
  collectMacroTemplatesAndVars,
  parseStepDrafts,
  resolveMacroActions
} from '@/lib/commandMacro'
import { renderCommandTemplate, syncCommandVariables } from '@/lib/commandVariables'
import {
  computeModeSwitch,
  mergeVariableSeeds,
  selectPersistedMacroVariables
} from '@/components/commands/commandEditorHelpers'
import { flattenPanelGroups } from '@/components/commands/commandPanel/usePanelResults'
import { useCommandStore } from '@/stores/commandStore'
import {
  previewExecutionRequest,
  runCommand,
  useExecutionStore
} from '@/stores/executionStore'
import { useSessionStore, type SessionUi } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'

const NOW = 1_800_000_000_000
let seq = 0

function makeCmd(over: Partial<Command>): Command {
  return {
    id: over.id ?? `cmd-${++seq}`,
    name: over.name ?? `Cmd-${seq}`,
    command: over.command ?? '',
    group: '默认',
    confirmRequired: false,
    variables: [],
    sortOrder: ++seq,
    useCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    ...over
  }
}

function makeConnectedSession(id = 'sess-1'): SessionUi {
  return {
    id,
    connectionId: `conn-${id}`,
    connectionName: 'Edge-1',
    host: '10.0.0.1',
    username: 'root',
    kind: 'ssh',
    target: 'root@10.0.0.1',
    title: 'Edge-1',
    status: 'connected',
    cols: 80,
    rows: 24,
    createdAt: NOW
  }
}

let written: string[]

beforeEach(() => {
  written = []
  useToastStore.setState({ toasts: [] })
  useCommandStore.setState({ commands: [] })
  useExecutionStore.setState({
    pending: null,
    pendingValues: {},
    pendingSessionId: null,
    danger: null
  })
  useSettingsStore.setState((s) => ({
    settings: { ...s.settings, dangerPatterns: ['rm -rf', 'reboot'] }
  }))
  useSessionStore.setState({
    activeId: 'sess-1',
    sessions: [makeConnectedSession('sess-1')]
  })
  vi.stubGlobal('window', {
    api: {
      session: {
        write: (_sid: string, data: string): Promise<IpcResult<void>> => {
          written.push(data)
          return Promise.resolve({ ok: true, data: undefined })
        }
      },
      command: {
        touch: (): Promise<IpcResult<null>> => Promise.resolve({ ok: true, data: null })
      },
      history: {
        add: (): Promise<IpcResult<null>> => Promise.resolve({ ok: true, data: null })
      }
    }
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('Bug 3：CommandEditor 与宏引擎保留 @ref 命令的变量元数据，不在运行时遮蔽', () => {
  it('引用命令 B 的 select/options/label/placeholder/required/defaultValue 不被剥离且运行时照常强制校验', () => {
    const dirVar: CommandVariable = {
      name: 'dir',
      type: 'select',
      label: '目标目录',
      placeholder: '选择清理目录',
      options: ['/tmp/cache', '/var/cache/app'],
      defaultValue: '/tmp/cache',
      required: true
    }
    const cmdB = makeCmd({
      id: 'cmd-b',
      name: 'CleanCache',
      command: 'echo clean {{dir}}',
      variables: [dirVar]
    })
    const macroDraftSteps = ['echo restart {{service}}', '@CleanCache']

    // 1. 编辑器从宏与引用命令水合变量：完整保留 cmdB.dir 元数据
    const collected = collectMacroTemplatesAndVars([cmdB], {
      id: 'macro-a',
      command: '',
      steps: macroDraftSteps
    })
    const hydrated = syncCommandVariables(
      collected.templateText,
      mergeVariableSeeds([], collected.variables)
    )
    expect(hydrated.find((v) => v.name === 'dir')).toEqual(dirVar)

    // 2. 用户未修改 @ref 变量 dir 时，落盘到 Macro A 的 variables 不应拷贝 dir 形成遮蔽副本
    const persistedUntouched = selectPersistedMacroVariables(
      macroDraftSteps,
      hydrated,
      new Set<string>()
    )
    expect(persistedUntouched.map((v) => v.name)).toEqual(['service'])

    const macroA = makeCmd({
      id: 'macro-a',
      name: 'DeployAndClean',
      command: '',
      steps: macroDraftSteps,
      variables: persistedUntouched
    })
    useCommandStore.setState({ commands: [cmdB, macroA] })

    // 3. 运行时启动 Macro A：必须拿到 cmdB 的 required=true 与 defaultValue='/tmp/cache' 及 select 元数据
    runCommand(macroA)
    const pending = useExecutionStore.getState().pending
    const runtimeDir = pending?.variables.find((v) => v.name === 'dir')
    expect(runtimeDir).toEqual(dirVar)
    expect(useExecutionStore.getState().pendingValues.dir).toBe('/tmp/cache')

    // 反例：清空必填 dir 后提交必须被拦截
    useExecutionStore.getState().setPendingValue('service', 'nginx')
    useExecutionStore.getState().setPendingValue('dir', '')
    useExecutionStore.getState().submitVariables()
    expect(useExecutionStore.getState().pending).not.toBeNull()
    expect(written).toHaveLength(0)

    // 4. 用户显式覆盖 dir 默认值后保存，仍完整保留 select/options/label/placeholder/required 元数据
    const edited = hydrated.map((v) =>
      v.name === 'dir' ? { ...v, defaultValue: '/var/cache/app' } : v
    )
    const persistedOverride = selectPersistedMacroVariables(
      macroDraftSteps,
      edited,
      new Set(['dir'])
    )
    expect(persistedOverride.find((v) => v.name === 'dir')).toEqual({
      ...dirVar,
      defaultValue: '/var/cache/app'
    })
  })
})

describe('Bug 4：CommandEditor Plain <-> Macro 切换不丢变量配置，且正确预填/重同步编辑内容', () => {
  it('macro -> plain -> macro 往返不丢 defaultValue/required，空 command 自动从 send 行预填，二次编辑 plain 切回 macro 重新同步步骤', () => {
    const varCache = new Map<string, CommandVariable>()

    // 1. macro -> plain -> macro（旧 plain 文本不含 {{env}}）：varCacheRef 保留 env 配置
    const macroStep = parseStepDrafts(['echo {{env}}', 'wait 500ms'])
    const macroVars: CommandVariable[] = [
      { name: 'env', type: 'text', defaultValue: 'prod', required: true }
    ]
    const toPlainWithExisting = computeModeSwitch({
      nextMode: 'plain',
      command: 'uptime',
      stepDrafts: macroStep,
      variables: macroVars,
      plainDirty: false,
      varCache,
      commands: []
    })
    expect(toPlainWithExisting.command).toBe('uptime')
    expect(toPlainWithExisting.variables).toEqual([])

    const backToMacro = computeModeSwitch({
      nextMode: 'macro',
      command: toPlainWithExisting.command,
      stepDrafts: toPlainWithExisting.stepDrafts,
      variables: toPlainWithExisting.variables,
      plainDirty: toPlainWithExisting.plainDirty,
      varCache,
      commands: []
    })
    expect(backToMacro.stepDrafts).toEqual(macroStep)
    expect(backToMacro.variables).toEqual(macroVars)

    // 2. macro -> plain 当 command 为空时，自动从 stepDrafts 的 send 行预填
    const seededPlain = computeModeSwitch({
      nextMode: 'plain',
      command: '',
      stepDrafts: parseStepDrafts(['echo first {{env}}', 'wait 1s', 'echo second']),
      variables: macroVars,
      plainDirty: false,
      varCache,
      commands: []
    })
    expect(seededPlain.command).toBe('echo first {{env}}\necho second')
    expect(seededPlain.plainDirty).toBe(false)
    expect(seededPlain.variables).toEqual(macroVars)

    // 3. plain -> macro -> plain（编辑 command，plainDirty=true）-> macro：必须用编辑后的 command 重建步骤
    const firstMacro = computeModeSwitch({
      nextMode: 'macro',
      command: 'echo v1',
      stepDrafts: [],
      variables: [],
      plainDirty: true,
      varCache: new Map(),
      commands: []
    })
    expect(firstMacro.stepDrafts.map((d) => d.value)).toEqual(['echo v1'])
    expect(firstMacro.plainDirty).toBe(false)

    const secondMacroAfterPlainEdit = computeModeSwitch({
      nextMode: 'macro',
      command: 'echo v2-a\necho v2-b',
      stepDrafts: firstMacro.stepDrafts,
      variables: [],
      plainDirty: true,
      varCache: new Map(),
      commands: []
    })
    expect(secondMacroAfterPlainEdit.stepDrafts.map((d) => d.value)).toEqual([
      'echo v2-a',
      'echo v2-b'
    ])
  })
})

describe('Bug 5：宏 wait 期间断线即刻中止并永久锁存，自动重连亦不得续发后续步骤', () => {
  it('wait 30s 期间断线后立即自动重连：不悬挂 30s、瞬间中止并绝不发送 step-2', async () => {
    vi.useFakeTimers()
    const macro = makeCmd({
      id: 'macro-long-wait',
      name: '长等待宏',
      command: '',
      steps: ['echo step-1', 'wait 30000', 'echo step-2']
    })
    useCommandStore.setState({ commands: [macro] })

    runCommand(macro)
    // 让 step-1 的微任务落盘并进入 wait 30000
    await Promise.resolve()
    await Promise.resolve()
    expect(written).toEqual(['echo step-1\r'])

    // 模拟在 wait 30s 刚刚开始时断线，随即同一 sessionId 自动重连回 connected
    useSessionStore.getState().updateStatus('sess-1', 'reconnecting')
    useSessionStore.getState().updateStatus('sess-1', 'connected')

    // 无需推进 30s 定时器，微任务冲刷后就应立刻中止并弹出断线提示
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    const abortedToast = useToastStore.getState().toasts.find((t) => t.kind === 'warning')
    expect(abortedToast).toBeDefined()

    // 即便再推进 60s，因为断线已永久锁存，step-2 绝不能被发到重连后的新会话
    await vi.advanceTimersByTimeAsync(60_000)
    expect(written).toEqual(['echo step-1\r'])
  })
})

describe('Bug 10：renderCommandTemplate 尊重显式清空的可选空串且 declared default 优先于 inline default', () => {
  it('空串 "" 不回落默认值，缺省时先取 declared default 再取 inline default，且防御原型键', () => {
    const optFlag: CommandVariable = {
      name: 'flags',
      type: 'text',
      defaultValue: '-la',
      required: false
    }
    // 1. 用户显式清空可选变量为 "" -> 渲染为空串，绝不偷偷塞回 -la
    expect(renderCommandTemplate('ls {{flags:-la}} /tmp', { flags: '' }, [optFlag])).toBe(
      'ls  /tmp'
    )

    // 2. values 缺省时 declared default 优先于 inline default（与 requestRun 口径一致）
    expect(
      renderCommandTemplate('deploy {{tag:v1}}', {}, [
        { name: 'tag', type: 'text', defaultValue: 'v2' }
      ])
    ).toBe('deploy v2')

    // 3. declared default 为 undefined 时回落 inline default
    expect(
      renderCommandTemplate('deploy {{tag:v1}}', {}, [{ name: 'tag', type: 'text' }])
    ).toBe('deploy v1')

    // 4. 原型链属性（如 toString）不误判为用户输入
    expect(renderCommandTemplate('echo {{toString:ok}}', {}, [])).toBe('echo ok')

    // 5. 端到端通过 executionStore 清空可选变量 -> 预览与最终发送均不含旧默认值
    const cmd = makeCmd({
      id: 'opt-cmd',
      name: '列目录',
      command: 'ls {{flags:-la}} /var',
      variables: [optFlag]
    })
    runCommand(cmd)
    useExecutionStore.getState().setPendingValue('flags', '')
    const pending = useExecutionStore.getState().pending!
    expect(previewExecutionRequest(pending, useExecutionStore.getState().pendingValues)).toBe(
      'ls  /var'
    )
    useExecutionStore.getState().submitVariables()
    expect(written).toEqual(['ls  /var\r'])
  })
})

describe('Bug 11：宏 @ref 优先于 parseWaitMs，且缺失 @ref 记入 missingRefs 并中止执行', () => {
  it('名为 "wait 1s" 的命令被 @wait 1s 正确展开；缺失引用不发字面 @Missing 且 executionStore 中止并警告', () => {
    const customWaitCmd = makeCmd({
      id: 'custom-wait',
      name: 'wait 1s',
      command: 'echo custom-wait-script'
    })
    const macroRefWait = makeCmd({
      id: 'm-ref-wait',
      name: '调用 wait 命令',
      command: '',
      steps: ['@wait 1s', 'wait 1s', '@@@literal']
    })

    // 1. 存在名为 "wait 1s" 的命令时，@wait 1s 展开该命令；裸 wait 1s 仍为等待；@@@literal 保持字面 @literal 发送
    const res = resolveMacroActions([customWaitCmd, macroRefWait], macroRefWait, {})
    expect(res.missingRefs).toEqual([])
    expect(res.actions).toEqual([
      { type: 'send', text: 'echo custom-wait-script' },
      { type: 'wait', ms: 1000 },
      { type: 'send', text: '@literal' }
    ])

    // parseStepDrafts 传入命令表时 @wait 1s 识别为 ref，裸 wait 1s 识别为 wait
    const parsed = parseStepDrafts(['@wait 1s', 'wait 1s'], [customWaitCmd])
    expect(parsed.map((d) => [d.kind, d.value])).toEqual([
      ['ref', 'wait 1s'],
      ['wait', '1']
    ])

    // 2. 不存在同名命令时，@wait 1s 仍向后兼容作为等待
    const compat = resolveMacroActions([], { command: '', steps: ['@wait 1s'] }, {})
    expect(compat.missingRefs).toEqual([])
    expect(compat.actions).toEqual([{ type: 'wait', ms: 1000 }])

    // 3. 缺失的单 @ 引用：不发出字面 shell 命令，记入 missingRefs，并在 executionStore 中止执行
    const brokenMacro = makeCmd({
      id: 'm-broken',
      name: '失效引用宏',
      command: '',
      steps: ['echo before', '@MissingCmd']
    })
    const brokenRes = resolveMacroActions([brokenMacro], brokenMacro, {})
    expect(brokenRes.missingRefs).toEqual(['MissingCmd'])
    expect(brokenRes.actions).toEqual([{ type: 'send', text: 'echo before' }])

    useCommandStore.setState({ commands: [brokenMacro] })
    runCommand(brokenMacro)
    expect(written).toHaveLength(0)
    const warnToast = useToastStore.getState().toasts.at(-1)
    expect(warnToast?.kind).toBe('warning')
    expect(warnToast?.detail).toContain('@MissingCmd')
  })
})

describe('Bug 12：usePanelResults 在 scope.kind !== "all" 时不对折叠分组隐藏键盘导航项', () => {
  it('折叠分组在 scope=all 且非搜索态下从 flat 隐藏，但在 pinned/recent/group 范围下保持可导航', () => {
    const c1 = makeCmd({ id: 'c1', name: 'Ping', group: 'net' })
    const c2 = makeCmd({ id: 'c2', name: 'Trace', group: 'net' })
    const groups = [{ group: 'net', items: [c1, c2] }]
    const collapsed = { net: true }

    expect(flattenPanelGroups(groups, collapsed, false, 'all')).toEqual([])
    expect(flattenPanelGroups(groups, collapsed, false, 'pinned').map((c) => c.id)).toEqual([
      'c1',
      'c2'
    ])
    expect(flattenPanelGroups(groups, collapsed, false, 'recent').map((c) => c.id)).toEqual([
      'c1',
      'c2'
    ])
    expect(flattenPanelGroups(groups, collapsed, false, 'group').map((c) => c.id)).toEqual([
      'c1',
      'c2'
    ])
    expect(flattenPanelGroups(groups, collapsed, true, 'all').map((c) => c.id)).toEqual([
      'c1',
      'c2'
    ])
  })
})
