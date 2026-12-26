import type { Command, CommandVariable } from '@shared/types'
import { extractVarNames, syncCommandVariables } from '@/lib/commandVariables'
import {
  collectMacroTemplatesAndVars,
  encodeStepLine,
  mergeInheritedVariable,
  nextStepDraftId,
  parseWaitMs,
  type MacroStepDraft
} from '@/lib/commandMacro'

/** 按优先级合并多组变量定义，保留高优先级声明并补齐被引用命令中的元数据 */
export function mergeVariableSeeds(
  primary: readonly CommandVariable[],
  ...fallbacks: ReadonlyArray<readonly CommandVariable[]>
): CommandVariable[] {
  const byName = new Map<string, CommandVariable>()
  for (const group of [primary, ...fallbacks]) {
    for (const v of group) {
      const existing = byName.get(v.name)
      byName.set(v.name, existing ? mergeInheritedVariable(existing, v) : v)
    }
  }
  return [...byName.values()]
}

/** 将当前变量列表记入模式切换缓存（按变量名覆盖保存最新配置） */
export function cacheVariables(
  cache: Map<string, CommandVariable>,
  list: readonly CommandVariable[]
): void {
  for (const v of list) cache.set(v.name, v)
}

/** 把宏步骤草稿编码为可收集变量的非空行数组（忽略无效行） */
export function encodeDraftSteps(drafts: readonly MacroStepDraft[]): string[] {
  const encoded: string[] = []
  for (const d of drafts) {
    const res = encodeStepLine(d.kind, d.value, d.unit)
    if (res.ok && res.line) encoded.push(res.line)
  }
  return encoded
}

/** 从宏草稿提取所有非空发送行，供 macro -> plain 首次切换预填 */
export function draftsToPlainCommand(drafts: readonly MacroStepDraft[]): string {
  return drafts
    .filter((d) => d.kind === 'send' && d.value.trim())
    .map((d) => d.value.trim())
    .join('\n')
}

/** 把普通多行命令拆为宏的发送步骤草稿 */
export function plainCommandToDrafts(command: string): MacroStepDraft[] {
  if (!command.trim()) {
    return [{ id: nextStepDraftId(), kind: 'send', value: '', unit: 'ms' }]
  }
  return command
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((line) => ({
      id: nextStepDraftId(),
      kind: 'send' as const,
      value: line,
      unit: 'ms' as const
    }))
}

/** 提取宏自身直接发送步骤的模板文本（不含 @ref 引用命令与 wait 行） */
export function extractOwnMacroTemplateText(steps: readonly string[]): string {
  const ownLines: string[] = []
  for (const raw of steps) {
    const s = raw.trim()
    if (!s) continue
    if (s.startsWith('@@')) {
      ownLines.push(s.slice(2))
      continue
    }
    if (s.startsWith('@')) continue
    if (parseWaitMs(s) !== null) continue
    ownLines.push(s)
  }
  return ownLines.join('\n')
}

/**
 * 宏保存时只落盘「宏本体用到的变量」与「用户显式覆盖的引用变量」，
 * 避免把未修改的 `@ref` 变量以副本形式固化到宏上并遮蔽被引用命令的元数据。
 */
export function selectPersistedMacroVariables(
  steps: readonly string[],
  variables: readonly CommandVariable[],
  overrideNames: ReadonlySet<string>
): CommandVariable[] {
  const ownNames = new Set(extractVarNames(extractOwnMacroTemplateText(steps)))
  return variables.filter((v) => ownNames.has(v.name) || overrideNames.has(v.name))
}

export interface ModeSwitchResult {
  command: string
  stepDrafts: MacroStepDraft[]
  variables: CommandVariable[]
  plainDirty: boolean
}

/**
 * Plain <-> Macro 模式切换纯逻辑：
 * - 切走前将当前变量写入 `varCache`，往返切换不丢 defaultValue/required；
 * - `macro -> plain` 若 command 为空则用 send 步骤预填（不置 plainDirty，避免误覆盖原 steps）；
 * - `plain -> macro` 在 steps 为空或 plainDirty 为 true 时从编辑后的 command 重建 steps。
 */
export function computeModeSwitch(opts: {
  nextMode: 'plain' | 'macro'
  command: string
  stepDrafts: MacroStepDraft[]
  variables: CommandVariable[]
  plainDirty: boolean
  varCache: Map<string, CommandVariable>
  commands: readonly Command[]
  currentCommandId?: string
}): ModeSwitchResult {
  cacheVariables(opts.varCache, opts.variables)
  const cachedVars = [...opts.varCache.values()]

  if (opts.nextMode === 'macro') {
    const shouldReseed = opts.stepDrafts.length === 0 || opts.plainDirty
    const nextDrafts = shouldReseed ? plainCommandToDrafts(opts.command) : opts.stepDrafts
    const collected = collectMacroTemplatesAndVars(opts.commands, {
      id: opts.currentCommandId,
      command: '',
      steps: encodeDraftSteps(nextDrafts)
    })
    const nextVars = syncCommandVariables(
      collected.templateText,
      mergeVariableSeeds(opts.variables, cachedVars, collected.variables)
    )
    cacheVariables(opts.varCache, nextVars)
    return {
      command: opts.command,
      stepDrafts: nextDrafts,
      variables: nextVars,
      plainDirty: false
    }
  }

  const nextCommand = opts.command.trim() ? opts.command : draftsToPlainCommand(opts.stepDrafts)
  const nextVars = syncCommandVariables(
    nextCommand,
    mergeVariableSeeds(opts.variables, cachedVars)
  )
  cacheVariables(opts.varCache, nextVars)
  return {
    command: nextCommand,
    stepDrafts: opts.stepDrafts,
    variables: nextVars,
    plainDirty: false
  }
}
