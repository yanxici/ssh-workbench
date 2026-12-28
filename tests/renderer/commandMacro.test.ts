import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Command, IpcResult } from '@shared/types'
import {
  MACRO_MAX_ACTIONS,
  MACRO_MAX_DEPTH,
  MACRO_MAX_WAIT_MS,
  collectMacroTemplatesAndVars,
  encodeStepLine,
  executeMacroActions,
  formatMacroPreview,
  isMacroCommand,
  parseStepDrafts,
  parseWaitDraft,
  parseWaitMs,
  resolveMacroActions
} from '@/lib/commandMacro'
import { useCommandStore } from '@/stores/commandStore'
import { useExecutionStore, runCommand } from '@/stores/executionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'

const now = 1_800_000_000_000
let seq = 0

function makeCmd(over: Partial<Command>): Command {
  return {
    id: over.id ?? `m-${++seq}`,
    name: over.name ?? 'cmd',
    command: over.command ?? '',
    group: '默认',
    confirmRequired: false,
    variables: [],
    sortOrder: ++seq,
    useCount: 0,
    createdAt: now,
    updatedAt: now,
    ...over
  }
}

describe('多步宏纯引擎（commandMacro.ts）', () => {
  it('普通多行命令不算宏，仅配置非空 steps 才判定为真宏', () => {
    const plain = makeCmd({ id: 'p1', name: '普通多行', command: 'echo a\necho b' })
    expect(isMacroCommand(plain)).toBe(false)
    expect(resolveMacroActions([plain], plain, {}).actions).toEqual([
      { type: 'send', text: 'echo a\necho b' }
    ])

    const blankSteps = makeCmd({ id: 'p2', name: '空步骤', command: 'ls', steps: ['  ', ''] })
    expect(isMacroCommand(blankSteps)).toBe(false)

    const macro = makeCmd({
      id: 'm1',
      name: '真宏',
      command: '',
      steps: ['echo a', 'wait 200', 'echo b']
    })
    expect(isMacroCommand(macro)).toBe(true)
    expect(resolveMacroActions([macro], macro, {}).actions).toEqual([
      { type: 'send', text: 'echo a' },
      { type: 'wait', ms: 200 },
      { type: 'send', text: 'echo b' }
    ])
  })

  it('正确解析 wait / sleep（上限 30s）并转义以 @ 或 wait 开头的字面命令', () => {
    expect(parseWaitMs('wait 500')).toBe(500)
    expect(parseWaitMs('wait 500ms')).toBe(500)
    expect(parseWaitMs('wait 2s')).toBe(2000)
    expect(parseWaitMs('wait 1.5s')).toBe(1500)
    expect(parseWaitMs('sleep 250')).toBe(250)
    expect(parseWaitMs('@wait 1s')).toBe(1000)
    expect(parseWaitMs('wait 999s')).toBe(MACRO_MAX_WAIT_MS)
    expect(parseWaitMs('wait $pid')).toBeNull()
    expect(parseWaitMs('wait_for_net')).toBeNull()
    expect(parseWaitMs('wait -5')).toBeNull()
    expect(parseWaitMs('echo wait 500')).toBeNull()

    expect(parseWaitDraft('wait 2s')).toEqual({ value: '2', unit: 's' })
    expect(parseWaitDraft('sleep 1.5s')).toEqual({ value: '1.5', unit: 's' })
    expect(parseWaitDraft('wait 500ms')).toEqual({ value: '500', unit: 'ms' })
    expect(parseWaitDraft('wait $pid')).toBeNull()

    expect(encodeStepLine('send', 'uptime', 'ms')).toEqual({ ok: true, line: 'uptime' })
    expect(encodeStepLine('send', '@literal', 'ms')).toEqual({ ok: true, line: '@@@literal' })
    expect(encodeStepLine('send', 'wait 500', 'ms')).toEqual({ ok: true, line: '@@wait 500' })
    expect(encodeStepLine('ref', '@子命令', 'ms')).toEqual({ ok: true, line: '@子命令' })
    expect(encodeStepLine('wait', '2', 's')).toEqual({ ok: true, line: 'wait 2000ms' })
    expect(encodeStepLine('wait', '999999', 'ms')).toEqual({
      ok: true,
      line: `wait ${MACRO_MAX_WAIT_MS}ms`
    })
    expect(encodeStepLine('wait', 'abc', 'ms')).toEqual({
      ok: false,
      errorKey: 'cmd.macro.waitInvalid'
    })
    expect(encodeStepLine('wait', '-10', 'ms')).toEqual({
      ok: false,
      errorKey: 'cmd.macro.waitInvalid'
    })

    const drafts = parseStepDrafts(['echo hi', 'wait 1.5s', '@子命令', '@@wait 500'])
    expect(drafts.map((d) => [d.kind, d.value, d.unit])).toEqual([
      ['send', 'echo hi', 'ms'],
      ['wait', '1.5', 's'],
      ['ref', '子命令', 'ms'],
      ['send', 'wait 500', 'ms']
    ])
  })

  it('展开 @引用、跨步骤统一 {{var}} 替换，且触发循环引用与 8 层深度保护', () => {
    const refCmd = makeCmd({
      id: 'ref-1',
      name: '写状态标记',
      command: 'echo {{tag:ok}} {{host}}',
      confirmRequired: true
    })
    const macro = makeCmd({
      id: 'macro-1',
      name: '一键巡检',
      command: '',
      steps: [
        'echo start {{host}}',
        'wait 400',
        '@写状态标记',
        'wait 600ms',
        '@macro-1',
        'echo done'
      ]
    })
    const all = [refCmd, macro]

    const collected = collectMacroTemplatesAndVars(all, macro)
    expect(collected.templateText).toContain('{{host}}')
    expect(collected.templateText).toContain('{{tag:ok}}')

    const res = resolveMacroActions(all, macro, { host: '10.0.0.8' })
    expect(res.cycleDetected).toBe(true)
    expect(res.referencedDanger).toBe(true)
    expect(res.actions).toEqual([
      { type: 'send', text: 'echo start 10.0.0.8' },
      { type: 'wait', ms: 400 },
      { type: 'send', text: 'echo ok 10.0.0.8' },
      { type: 'wait', ms: 600 },
      { type: 'send', text: 'echo done' }
    ])
    expect(formatMacroPreview(res.actions.slice(0, 3))).toBe(
      'echo start 10.0.0.8\n[wait 400ms]\necho ok 10.0.0.8'
    )

    // 反例：互循环 A -> B -> A 必须安全截断
    const loopA = makeCmd({ id: 'la', name: 'LoopA', steps: ['echo A', '@LoopB'] })
    const loopB = makeCmd({ id: 'lb', name: 'LoopB', steps: ['echo B', '@LoopA'] })
    const mutual = resolveMacroActions([loopA, loopB], loopA, {})
    expect(mutual.cycleDetected).toBe(true)
    expect(mutual.actions).toEqual([
      { type: 'send', text: 'echo A' },
      { type: 'send', text: 'echo B' }
    ])

    // 反例：非循环超深引用链（12 层 > 8 层上限）必须截断并置位 depthExceeded
    const chain: Command[] = Array.from({ length: 12 }, (_, idx) =>
      makeCmd({
        id: `d-${idx}`,
        name: `Depth${idx}`,
        steps: idx < 11 ? [`echo L${idx}`, `@Depth${idx + 1}`] : [`echo L${idx}`]
      })
    )
    const deep = resolveMacroActions(chain, chain[0], {})
    expect(deep.depthExceeded).toBe(true)
    expect(deep.actions).toHaveLength(MACRO_MAX_DEPTH + 1)

    // 反例：无环扇出 DAG（8 层每层引用下一层 3 次 => 3^7 = 2187 > 500）必须截断并置位 limitExceeded
    const dag: Command[] = Array.from({ length: 8 }, (_, idx) =>
      makeCmd({
        id: `g-${idx}`,
        name: `Dag${idx}`,
        steps:
          idx < 7
            ? [`@Dag${idx + 1}`, `@Dag${idx + 1}`, `@Dag${idx + 1}`]
            : ['echo leaf']
      })
    )
    const fanout = resolveMacroActions(dag, dag[0], {})
    expect(fanout.limitExceeded).toBe(true)
    expect(fanout.actions).toHaveLength(MACRO_MAX_ACTIONS)
  })

  it('反例：宏执行中途断线（等待期或步骤间）必须立即中止，绝不继续发送后续步骤', async () => {
    let connected = true
    const sent: string[] = []
    const res = await executeMacroActions({
      actions: [
        { type: 'send', text: 'step-1' },
        { type: 'wait', ms: 500 },
        { type: 'send', text: 'step-2' },
        { type: 'send', text: 'step-3' }
      ],
      isConnected: () => connected,
      writeLine: async (line) => {
        sent.push(line)
        return true
      },
      sleep: async () => {
        // 模拟 wait 期间设备断线
        connected = false
      }
    })
    expect(res).toEqual({ completed: false, sentCount: 1, abortedReason: 'disconnected' })
    expect(sent).toEqual(['step-1'])
  })
})

describe('执行流水线宏集成（executionStore）', () => {
  let written: string[]

  beforeEach(() => {
    written = []
    useToastStore.setState({ toasts: [] })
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
      sessions: [
        {
          id: 'sess-1',
          connectionId: 'conn-1',
          connectionName: 'Edge-1',
          host: '10.0.0.1',
          username: 'root',
          kind: 'ssh',
          target: 'root@10.0.0.1',
          title: 'Edge-1',
          status: 'connected',
          cols: 80,
          rows: 24,
          createdAt: now
        }
      ]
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
    vi.unstubAllGlobals()
  })

  it('跨步骤统一弹出变量填参，含危险步骤时先弹出完整宏预览二次确认，取消不发送', async () => {
    const sub = makeCmd({
      id: 'sub-clean',
      name: '清理目录',
      command: 'rm -rf {{dir}}'
    })
    const macro = makeCmd({
      id: 'macro-clean',
      name: '安全清理流程',
      command: '',
      steps: ['echo cleaning {{service}}', 'wait 0', '@清理目录']
    })
    useCommandStore.setState({ commands: [sub, macro] })

    runCommand(macro)

    // 1. 单次变量弹窗同时收集宏自身 {{service}} 与引用命令 {{dir}}
    const pending = useExecutionStore.getState().pending
    expect(pending?.variables.map((v) => v.name)).toEqual(['service', 'dir'])
    expect(written).toHaveLength(0)

    useExecutionStore.getState().setPendingValue('service', 'nginx')
    useExecutionStore.getState().setPendingValue('dir', '/tmp/cache')
    useExecutionStore.getState().submitVariables()

    // 2. 展开后包含全局危险词 rm -rf -> 必须拦截进入危险确认并展示完整步骤预览
    const danger = useExecutionStore.getState().danger
    expect(danger).not.toBeNull()
    expect(danger?.finalText).toBe('echo cleaning nginx\n[wait 0ms]\nrm -rf /tmp/cache')
    expect(written).toHaveLength(0)

    // 3. 确认后按顺序发送两条命令
    useExecutionStore.getState().confirmDanger()
    await new Promise((r) => setTimeout(r, 30))
    expect(written).toEqual(['echo cleaning nginx\r', 'rm -rf /tmp/cache\r'])
  })
})
