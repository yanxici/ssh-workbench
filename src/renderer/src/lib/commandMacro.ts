import type { Command, CommandVariable } from '@shared/types'
import { renderCommandTemplate } from './commandVariables'

/**
 * 真多步宏引擎（纯逻辑，零 UI/Store 依赖）：
 * - 仅当命令配置了非空 `steps` 时才视为宏；普通多行 `command` 保持原有单次直发语义；
 * - 支持发送命令、`wait` / `sleep`（上限 30s）、`@命令名` / `@id` 引用（8 层深度与循环保护）；
 * - 支持跨步骤与被引用命令的统一 `{{var}}` / `{{var:default}}` 收集与替换；
 * - 执行器在每步发送前和每次等待后复查会话连接状态，中途断线立即中止。
 */

/** 相邻两条发送步骤之间无显式 wait 时的默认节拍间隔（毫秒） */
export const MACRO_DEFAULT_STEP_MS = 120
/** 单次 wait / sleep 步骤上限（30 秒） */
export const MACRO_MAX_WAIT_MS = 30_000
/** `@命令引用` 展开最大嵌套深度（防递归爆炸） */
export const MACRO_MAX_DEPTH = 8
/** 单次宏展开动作总数上限（防无环扇出 DAG 指数级膨胀） */
export const MACRO_MAX_ACTIONS = 500

export type MacroAction =
  | { type: 'send'; text: string }
  | { type: 'wait'; ms: number }

export type MacroStepKind = 'send' | 'wait' | 'ref'
export type MacroWaitUnit = 'ms' | 's'

export interface MacroStepDraft {
  id: string
  kind: MacroStepKind
  value: string
  unit: MacroWaitUnit
}

export interface MacroResolution {
  actions: MacroAction[]
  cycleDetected: boolean
  depthExceeded: boolean
  limitExceeded?: boolean
  referencedDanger: boolean
  missingRefs: string[]
}

export function nonEmptySteps(steps: readonly string[] | undefined): string[] {
  if (!steps || steps.length === 0) return []
  return steps.map((s) => s.trim()).filter(Boolean)
}

/** 仅当显式配置了非空 `steps` 时视为宏；普通多行 `command` 不是宏 */
export function isMacroCommand(command: Pick<Command, 'steps'>): boolean {
  return nonEmptySteps(command.steps).length > 0
}

/** 返回命令的展示/预览摘要文本（纯宏无 command 原文时回退展示 steps） */
export function commandPreviewText(command: Pick<Command, 'command' | 'steps'>): string {
  const steps = nonEmptySteps(command.steps)
  if (steps.length > 0) return steps.join('\n')
  return command.command
}

/**
 * 解析 `wait 500` / `wait 500ms` / `wait 2s` / `wait 1.5s` / `sleep 250` / `@wait 1s`
 * 为毫秒数（钳位至 [0, 30_000]）；非等待指令返回 null。
 */
export function parseWaitMs(line: string): number | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  const body = (trimmed.startsWith('@') ? trimmed.slice(1) : trimmed).trim()
  const lower = body.toLowerCase()
  let rest: string
  if (lower.startsWith('wait')) rest = lower.slice(4)
  else if (lower.startsWith('sleep')) rest = lower.slice(5)
  else return null
  if (!rest || !/^\s/.test(rest)) return null
  const arg = rest.trim()
  if (!arg) return null

  let numStr = arg
  let factor = 1
  if (arg.endsWith('ms')) {
    numStr = arg.slice(0, -2).trim()
    factor = 1
  } else if (arg.endsWith('s')) {
    numStr = arg.slice(0, -1).trim()
    factor = 1000
  }
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(numStr)) return null
  const value = Number(numStr)
  if (!Number.isFinite(value) || value < 0) return null
  return Math.min(MACRO_MAX_WAIT_MS, Math.max(0, Math.round(value * factor)))
}

/** 将持久化的 wait 步骤行解析回编辑器的数值与单位 */
export function parseWaitDraft(line: string): { value: string; unit: MacroWaitUnit } | null {
  if (parseWaitMs(line) === null) return null
  const trimmed = line.trim()
  const body = (trimmed.startsWith('@') ? trimmed.slice(1) : trimmed).trim()
  const lower = body.toLowerCase()
  const rest = lower.startsWith('wait') ? lower.slice(4) : lower.slice(5)
  const arg = rest.trim()
  if (arg.endsWith('ms')) return { value: arg.slice(0, -2).trim(), unit: 'ms' }
  if (arg.endsWith('s')) return { value: arg.slice(0, -1).trim(), unit: 's' }
  return { value: arg, unit: 'ms' }
}

/** 将单行编辑器步骤草稿编码为持久化的 `steps` 行格式 */
export function encodeStepLine(
  kind: MacroStepKind,
  raw: string,
  unit: MacroWaitUnit
): { ok: true; line: string | null } | { ok: false; errorKey: 'cmd.macro.waitInvalid' } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, line: null }
  if (kind === 'send') {
    const escaped =
      trimmed.startsWith('@') || parseWaitMs(trimmed) !== null ? `@@${trimmed}` : trimmed
    return { ok: true, line: escaped }
  }
  if (kind === 'wait') {
    if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      return { ok: false, errorKey: 'cmd.macro.waitInvalid' }
    }
    const val = Number(trimmed)
    if (!Number.isFinite(val) || val < 0) {
      return { ok: false, errorKey: 'cmd.macro.waitInvalid' }
    }
    const factor = unit === 's' ? 1000 : 1
    const ms = Math.min(MACRO_MAX_WAIT_MS, Math.max(0, Math.round(val * factor)))
    return { ok: true, line: `wait ${ms}ms` }
  }
  const refName = (trimmed.startsWith('@') ? trimmed.slice(1) : trimmed).trim()
  if (!refName) return { ok: true, line: null }
  return { ok: true, line: `@${refName}` }
}

let draftSeq = 0
export function nextStepDraftId(): string {
  draftSeq += 1
  return `step-${draftSeq}`
}

/** 将持久化的 `steps` 文本行解析为结构化编辑器草稿行 */
export function parseStepDrafts(
  steps: readonly string[] | undefined,
  commands?: readonly Command[]
): MacroStepDraft[] {
  const out: MacroStepDraft[] = []
  for (const raw of steps ?? []) {
    const line = raw.trim()
    if (!line) continue
    if (line.startsWith('@@')) {
      out.push({ id: nextStepDraftId(), kind: 'send', value: line.slice(2), unit: 'ms' })
      continue
    }
    if (line.startsWith('@')) {
      const refName = line.slice(1).trim()
      if (commands && findReferencedCommand(commands, refName)) {
        out.push({ id: nextStepDraftId(), kind: 'ref', value: refName, unit: 'ms' })
        continue
      }
      const wait = parseWaitDraft(line)
      if (wait) {
        out.push({ id: nextStepDraftId(), kind: 'wait', value: wait.value, unit: wait.unit })
        continue
      }
      out.push({ id: nextStepDraftId(), kind: 'ref', value: refName, unit: 'ms' })
      continue
    }
    const wait = parseWaitDraft(line)
    if (wait) {
      out.push({ id: nextStepDraftId(), kind: 'wait', value: wait.value, unit: wait.unit })
    } else {
      out.push({ id: nextStepDraftId(), kind: 'send', value: line, unit: 'ms' })
    }
  }
  return out
}

/**
 * 合并变量元数据：优先保留上层显式配置（如宏覆盖的 defaultValue/required），
 * 同时补齐被引用命令里声明的 select/options/label/placeholder 等元数据，避免被剥离。
 */
export function mergeInheritedVariable(
  existing: CommandVariable,
  inherited: CommandVariable
): CommandVariable {
  const inheritSelect =
    existing.type === 'text' &&
    !existing.options &&
    inherited.type === 'select' &&
    Boolean(inherited.options?.length)
  return {
    ...inherited,
    ...existing,
    type: inheritSelect ? 'select' : existing.type,
    options: existing.options ?? inherited.options,
    label: existing.label ?? inherited.label,
    placeholder: existing.placeholder ?? inherited.placeholder,
    defaultValue: existing.defaultValue ?? inherited.defaultValue,
    required: existing.required ?? inherited.required
  }
}

function findReferencedCommand(commands: readonly Command[], rawRef: string): Command | undefined {
  const needle = rawRef.trim()
  if (!needle) return undefined
  const byId = commands.find((c) => c.id === needle)
  if (byId) return byId
  const lower = needle.toLowerCase()
  return commands.find((c) => c.name.trim().toLowerCase() === lower)
}

export type MacroEntryLike = Pick<Command, 'command' | 'steps'> & {
  id?: string
  variables?: CommandVariable[]
  confirmRequired?: boolean
}

/**
 * 递归收集宏本体及所有可达 `@命令引用` 的模板文本与声明变量，
 * 让单次变量弹窗覆盖整条宏流程中的每一个 `{{var}}`。
 */
export function collectMacroTemplatesAndVars(
  commands: readonly Command[],
  entry: MacroEntryLike
): { templateText: string; variables: CommandVariable[]; missingRefs: string[] } {
  const lines: string[] = []
  const varMap = new Map<string, CommandVariable>()
  const missingRefs: string[] = []
  const stack: string[] = []

  const visit = (cur: MacroEntryLike, depth: number): void => {
    if (depth > MACRO_MAX_DEPTH) return
    if (cur.id && stack.includes(cur.id)) return
    if (cur.id) stack.push(cur.id)
    for (const v of cur.variables ?? []) {
      const existing = varMap.get(v.name)
      varMap.set(v.name, existing ? mergeInheritedVariable(existing, v) : v)
    }

    const steps = nonEmptySteps(cur.steps)
    if (steps.length === 0) {
      if (cur.command) lines.push(cur.command)
    } else {
      for (const s of steps) {
        if (s.startsWith('@@')) {
          lines.push(s.slice(2))
          continue
        }
        if (s.startsWith('@')) {
          const refRaw = s.slice(1).trim()
          const target = findReferencedCommand(commands, refRaw)
          if (target) {
            visit(target, depth + 1)
            continue
          }
          if (parseWaitMs(s) !== null) continue
          const missingLabel = refRaw || s
          if (!missingRefs.includes(missingLabel)) missingRefs.push(missingLabel)
          continue
        }
        if (parseWaitMs(s) !== null) continue
        lines.push(s)
      }
    }
    if (cur.id) stack.pop()
  }

  visit(entry, 0)
  return { templateText: lines.join('\n'), variables: [...varMap.values()], missingRefs }
}

/**
 * 将命令/宏展开为有序的 `send` / `wait` 动作序列：
 * - 普通命令（无 `steps`）：单条 `send`；
 * - 宏命令（有 `steps`）：按顺序展开 `@引用`（优先于 `@wait`）、`wait`/`sleep`（8 层深度 + 环路保护）并统一替换变量；
 * - 未解析的单 `@` 引用记入 `missingRefs` 而非当作字面 shell 命令发出；
 * - 标记是否检测到循环引用、超深引用，或引用了标记为危险的命令。
 */
export function resolveMacroActions(
  commands: readonly Command[],
  entry: MacroEntryLike,
  values: Record<string, string>
): MacroResolution {
  const { variables } = collectMacroTemplatesAndVars(commands, entry)
  const actions: MacroAction[] = []
  const missingRefs: string[] = []
  const stack: string[] = []
  let cycleDetected = false
  let depthExceeded = false
  let limitExceeded = false
  let referencedDanger = false

  const pushAction = (action: MacroAction): boolean => {
    if (actions.length >= MACRO_MAX_ACTIONS) {
      limitExceeded = true
      return false
    }
    actions.push(action)
    return true
  }

  const expand = (cur: MacroEntryLike, depth: number): void => {
    if (limitExceeded) return
    if (depth > MACRO_MAX_DEPTH) {
      depthExceeded = true
      return
    }
    if (cur.id && stack.includes(cur.id)) {
      cycleDetected = true
      return
    }
    if (depth > 0 && cur.confirmRequired) referencedDanger = true
    if (cur.id) stack.push(cur.id)

    const steps = nonEmptySteps(cur.steps)
    if (steps.length === 0) {
      const rendered = renderCommandTemplate(cur.command, values, variables).trim()
      if (rendered) pushAction({ type: 'send', text: rendered })
    } else {
      for (const s of steps) {
        if (limitExceeded) break
        if (s.startsWith('@@')) {
          const rendered = renderCommandTemplate(s.slice(2), values, variables).trim()
          if (rendered && !pushAction({ type: 'send', text: rendered })) break
          continue
        }
        if (s.startsWith('@')) {
          const refRaw = s.slice(1).trim()
          const target = findReferencedCommand(commands, refRaw)
          if (target) {
            expand(target, depth + 1)
            continue
          }
          const waitMs = parseWaitMs(s)
          if (waitMs !== null) {
            if (!pushAction({ type: 'wait', ms: waitMs })) break
            continue
          }
          const missingLabel = refRaw || s
          if (!missingRefs.includes(missingLabel)) missingRefs.push(missingLabel)
          continue
        }
        const waitMs = parseWaitMs(s)
        if (waitMs !== null) {
          if (!pushAction({ type: 'wait', ms: waitMs })) break
          continue
        }
        const rendered = renderCommandTemplate(s, values, variables).trim()
        if (rendered && !pushAction({ type: 'send', text: rendered })) break
      }
    }

    if (cur.id) stack.pop()
  }

  expand(entry, 0)
  return { actions, cycleDetected, depthExceeded, limitExceeded, referencedDanger, missingRefs }
}

/** 将宏动作序列格式化为多行可读预览（变量弹窗与危险确认弹窗共用） */
export function formatMacroPreview(actions: readonly MacroAction[]): string {
  return actions
    .map((a) => (a.type === 'send' ? a.text : `[wait ${a.ms}ms]`))
    .join('\n')
}

export interface MacroExecResult {
  completed: boolean
  sentCount: number
  abortedReason?: 'disconnected' | 'write-failed'
}

/**
 * 按序执行宏动作流：
 * - 每条 `send` 发送前及每次等待醒来后立即校验 `isConnected()`，断线瞬间中止后续所有步骤；
 * - 相邻两条 `send` 之间若无显式 `wait`，插入 `defaultStepMs` 节拍间隔。
 */
export async function executeMacroActions(opts: {
  actions: readonly MacroAction[]
  isConnected: () => boolean
  writeLine: (line: string) => Promise<boolean>
  sleep?: (ms: number) => Promise<void>
  defaultStepMs?: number
}): Promise<MacroExecResult> {
  const sleepFn = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const defaultStepMs = opts.defaultStepMs ?? MACRO_DEFAULT_STEP_MS
  let sentCount = 0
  let prevWasSend = false

  for (const action of opts.actions) {
    if (!opts.isConnected()) {
      return { completed: false, sentCount, abortedReason: 'disconnected' }
    }
    if (action.type === 'wait') {
      prevWasSend = false
      if (action.ms > 0) {
        await sleepFn(action.ms)
        if (!opts.isConnected()) {
          return { completed: false, sentCount, abortedReason: 'disconnected' }
        }
      }
      continue
    }
    if (prevWasSend && defaultStepMs > 0) {
      await sleepFn(defaultStepMs)
      if (!opts.isConnected()) {
        return { completed: false, sentCount, abortedReason: 'disconnected' }
      }
    }
    const ok = await opts.writeLine(action.text)
    if (!ok) {
      return { completed: false, sentCount, abortedReason: 'write-failed' }
    }
    sentCount += 1
    prevWasSend = true
  }

  return { completed: true, sentCount }
}
