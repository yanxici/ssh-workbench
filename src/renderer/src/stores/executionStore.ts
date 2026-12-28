import { create } from 'zustand'
import type { Command, CommandVariable } from '@shared/types'
import { call } from '@/lib/ipc'
import { tNow } from '@/i18n/core'
import { isTerminalBufferSensitive } from '@/lib/pasteGuard'
import { extractVarSpecs, renderCommandTemplate } from '@/lib/commandVariables'
import {
  collectMacroTemplatesAndVars,
  executeMacroActions,
  formatMacroPreview,
  isMacroCommand,
  resolveMacroActions,
  type MacroAction
} from '@/lib/commandMacro'
import { useCommandStore } from './commandStore'
import { clearTerminalInputBuffer, feedTerminalInput } from './cwdStore'
import { createMacroDisconnectGuard } from './macroSessionGuard'
import { terminalRegistry, useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { useToastStore } from './toastStore'

/**
 * 执行流水线（常用命令与多步宏的核心）：
 *
 *   单击命令 → 无活动终端？提示先连接
 *            → 含变量（含宏所有步骤与 @引用 目标）？弹窗统一填写
 *            → 危险命令（自身标记 / 引用危险命令 / 任意展开行命中全局关键词）？预览二次确认
 *            → 普通命令单次发送 / 宏按步执行（中途断线立即中止），并写入历史
 */

export interface ExecutionRequest {
  name: string
  /** 命令模板，支持 {{var}} / {{var:default}} */
  template: string
  /** 可选多步宏序列（非空时走真多步宏引擎） */
  steps?: string[]
  variables: CommandVariable[]
  snippetId?: string
  confirmRequired: boolean
  source: 'snippet' | 'manual'
}

interface ExecutionState {
  pending: ExecutionRequest | null
  pendingValues: Record<string, string>
  pendingSessionId: string | null
  danger: {
    request: ExecutionRequest
    finalText: string
    actions?: MacroAction[]
    values: Record<string, string>
    sessionId: string
  } | null

  requestRun: (request: ExecutionRequest) => void
  setPendingValue: (name: string, value: string) => void
  submitVariables: () => void
  cancelVariables: () => void
  confirmDanger: () => void
  cancelDanger: () => void
}

/** 变量替换：支持 {{ name }} 与 {{ name:default }} */
export function renderTemplate(
  template: string,
  values: Record<string, string>,
  variables: readonly CommandVariable[] = []
): string {
  return renderCommandTemplate(template, values, variables)
}

/** 为变量弹窗提供实时预览：普通命令替换模板，宏命令展开所有步骤与 [wait Nms] */
export function previewExecutionRequest(
  request: ExecutionRequest,
  values: Record<string, string>
): string {
  if (isMacroCommand({ steps: request.steps })) {
    const allCommands = useCommandStore.getState().commands
    const resolved = resolveMacroActions(
      allCommands,
      {
        id: request.snippetId,
        command: request.template,
        steps: request.steps,
        variables: request.variables,
        confirmRequired: request.confirmRequired
      },
      values
    )
    return formatMacroPreview(resolved.actions)
  }
  return renderTemplate(request.template, values, request.variables)
}

/** 危险命令检测：命令自身标记 或 命中全局关键词 */
export function isDangerous(finalText: string, confirmRequired: boolean): boolean {
  if (confirmRequired) return true
  const patterns = useSettingsStore.getState().settings.dangerPatterns
  const lower = finalText.toLowerCase()
  return patterns.some((p) => p.trim() && lower.includes(p.trim().toLowerCase()))
}

function pushMissingRefsToast(missingRefs: readonly string[]): void {
  useToastStore.getState().push({
    kind: 'warning',
    title: tNow('cmd.macro.missingRefWarn'),
    detail: tNow('cmd.macro.missingRefDetail', {
      refs: missingRefs.map((r) => `@${r}`).join(tNow('cmd.exec.listSep'))
    })
  })
}

export const useExecutionStore = create<ExecutionState>()((set, get) => {
  const sendPlain = async (
    sessionId: string,
    request: ExecutionRequest,
    finalText: string,
    values: Record<string, string>
  ): Promise<void> => {
    const store = useSessionStore.getState()
    const session = store.sessions.find((s) => s.id === sessionId)

    if (!session) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('cmd.exec.noSession'),
        detail: tNow('cmd.exec.noSessionHint')
      })
      return
    }
    if (session.status !== 'connected') {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('cmd.exec.notConnected'),
        detail: tNow('cmd.exec.sessionStatus', { title: session.title, status: session.status })
      })
      return
    }

    const termEntry = terminalRegistry.get(session.id)
    const sensitiveContext = termEntry ? isTerminalBufferSensitive(termEntry.term.buffer) : false

    const written = await call(window.api.session.write(session.id, `${finalText}\r`), {
      errorTitle: tNow('cmd.exec.sendFailed')
    })
    if (written === null) return
    if (sensitiveContext) {
      clearTerminalInputBuffer(session.id)
    } else {
      feedTerminalInput(session.id, `${finalText}\r`)
    }

    if (request.snippetId) {
      useCommandStore.getState().bumpUseCount(request.snippetId)
      void call(window.api.command.touch(request.snippetId), { silent: true })
    }

    if (!sensitiveContext) {
      void call(
        window.api.history.add({
          sessionId: session.id,
          connectionId: session.connectionId,
          connectionName: session.connectionName,
          command: finalText,
          variables: Object.keys(values).length > 0 ? values : undefined,
          source: request.source,
          snippetId: request.snippetId,
          executedAt: Date.now()
        }),
        { silent: true }
      )
    }
  }

  const sendMacro = async (
    sessionId: string,
    request: ExecutionRequest,
    actions: readonly MacroAction[],
    values: Record<string, string>
  ): Promise<void> => {
    const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId)
    if (!session) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('cmd.exec.noSession'),
        detail: tNow('cmd.exec.noSessionHint')
      })
      return
    }
    if (session.status !== 'connected') {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('cmd.exec.notConnected'),
        detail: tNow('cmd.exec.sessionStatus', { title: session.title, status: session.status })
      })
      return
    }

    const totalSends = actions.filter((a) => a.type === 'send').length
    const sentLines: string[] = []
    let blockedHistory = false
    const disconnectGuard = createMacroDisconnectGuard(sessionId)

    let result: Awaited<ReturnType<typeof executeMacroActions>>
    try {
      result = await executeMacroActions({
        actions,
        isConnected: disconnectGuard.isConnected,
        sleep: disconnectGuard.sleep,
        writeLine: async (line) => {
          const entry = terminalRegistry.get(sessionId)
          const sensitive = entry ? isTerminalBufferSensitive(entry.term.buffer) : false
          if (sensitive) blockedHistory = true
          const written = await call(window.api.session.write(sessionId, `${line}\r`), {
            errorTitle: tNow('cmd.exec.sendFailed')
          })
          if (written === null) return false
          if (sensitive) clearTerminalInputBuffer(sessionId)
          else feedTerminalInput(sessionId, `${line}\r`)
          sentLines.push(line)
          return true
        }
      })
    } finally {
      disconnectGuard.dispose()
    }

    if (request.snippetId && result.sentCount > 0) {
      useCommandStore.getState().bumpUseCount(request.snippetId)
      void call(window.api.command.touch(request.snippetId), { silent: true })
    }

    if (result.abortedReason === 'disconnected') {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('cmd.macro.abortedDisconnected'),
        detail: tNow('cmd.macro.abortedDetail', { sent: result.sentCount, total: totalSends })
      })
    }

    if (!blockedHistory && sentLines.length > 0) {
      void call(
        window.api.history.add({
          sessionId: session.id,
          connectionId: session.connectionId,
          connectionName: session.connectionName,
          command: sentLines.join('\n'),
          variables: Object.keys(values).length > 0 ? values : undefined,
          source: request.source,
          snippetId: request.snippetId,
          executedAt: Date.now()
        }),
        { silent: true }
      )
    }
  }

  /** 变量已齐备（或无需变量）后的下一步：宏展开 / 危险检查 → 发送 */
  const proceed = (
    sessionId: string,
    request: ExecutionRequest,
    values: Record<string, string>
  ): void => {
    if (isMacroCommand({ steps: request.steps })) {
      const allCommands = useCommandStore.getState().commands
      const resolved = resolveMacroActions(
        allCommands,
        {
          id: request.snippetId,
          command: request.template,
          steps: request.steps,
          variables: request.variables,
          confirmRequired: request.confirmRequired
        },
        values
      )
      if (resolved.missingRefs.length > 0) {
        pushMissingRefsToast(resolved.missingRefs)
        return
      }
      if (resolved.cycleDetected || resolved.depthExceeded || resolved.limitExceeded) {
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('cmd.macro.cycleWarn')
        })
      }
      if (resolved.actions.length === 0) return
      const preview = formatMacroPreview(resolved.actions)
      const sendTexts = resolved.actions
        .filter((a): a is { type: 'send'; text: string } => a.type === 'send')
        .map((a) => a.text)
      const needDangerConfirm =
        request.confirmRequired ||
        resolved.referencedDanger ||
        sendTexts.some((line) => isDangerous(line, false))
      if (needDangerConfirm) {
        set({
          danger: {
            request,
            finalText: preview,
            actions: resolved.actions,
            values,
            sessionId
          }
        })
        return
      }
      void sendMacro(sessionId, request, resolved.actions, values)
      return
    }

    const finalText = renderTemplate(request.template, values, request.variables)
    if (isDangerous(finalText, request.confirmRequired)) {
      set({ danger: { request, finalText, values, sessionId } })
      return
    }
    void sendPlain(sessionId, request, finalText, values)
  }

  return {
    pending: null,
    pendingValues: {},
    pendingSessionId: null,
    danger: null,

    requestRun: (request) => {
      const store = useSessionStore.getState()
      const session = store.sessions.find((s) => s.id === store.activeId)

      if (!session) {
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('cmd.exec.noSession'),
          detail: tNow('cmd.exec.noSessionDblClickHint')
        })
        return
      }

      const isMacro = isMacroCommand({ steps: request.steps })
      const collected = isMacro
        ? collectMacroTemplatesAndVars(useCommandStore.getState().commands, {
            id: request.snippetId,
            command: request.template,
            steps: request.steps,
            variables: request.variables
          })
        : { templateText: request.template, variables: request.variables, missingRefs: [] }

      if (collected.missingRefs.length > 0) {
        pushMissingRefsToast(collected.missingRefs)
        return
      }

      const declared = new Map(collected.variables.map((v) => [v.name, v]))
      const specs = extractVarSpecs(collected.templateText)
      const variables: CommandVariable[] = specs.map(({ name, inlineDefault }) => {
        const hit = declared.get(name)
        if (hit) {
          return hit.defaultValue === undefined && inlineDefault !== undefined
            ? { ...hit, defaultValue: inlineDefault }
            : hit
        }
        return {
          name,
          type: 'text',
          defaultValue: inlineDefault,
          required: inlineDefault === undefined
        }
      })

      const effective: ExecutionRequest = { ...request, variables }
      const sessionId = session.id
      if (variables.length === 0) {
        proceed(sessionId, effective, {})
        return
      }

      const values: Record<string, string> = {}
      for (const v of variables) values[v.name] = v.defaultValue ?? ''
      set({ pending: effective, pendingValues: values, pendingSessionId: sessionId })
    },

    setPendingValue: (name, value) =>
      set((s) => ({ pendingValues: { ...s.pendingValues, [name]: value } })),

    submitVariables: () => {
      const { pending, pendingValues, pendingSessionId } = get()
      if (!pending) return
      const missing = pending.variables.filter(
        (v) => v.required && !(pendingValues[v.name] ?? '').trim()
      )
      if (missing.length > 0) {
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('cmd.exec.missingVars', {
            fields: missing.map((v) => v.label ?? v.name).join(tNow('cmd.exec.listSep'))
          })
        })
        return
      }
      if (!pendingSessionId) {
        set({ pending: null, pendingValues: {}, pendingSessionId: null })
        return
      }
      const target = useSessionStore.getState().sessions.find((s) => s.id === pendingSessionId)
      if (!target || target.status !== 'connected') {
        set({ pending: null, pendingValues: {}, pendingSessionId: null })
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('cmd.exec.targetClosed'),
          detail: tNow('cmd.exec.targetClosedHint')
        })
        return
      }
      set({ pending: null, pendingValues: {}, pendingSessionId: null })
      proceed(pendingSessionId, pending, pendingValues)
    },

    cancelVariables: () => set({ pending: null, pendingValues: {}, pendingSessionId: null }),

    confirmDanger: () => {
      const { danger } = get()
      if (!danger) return
      set({ danger: null })
      const target = useSessionStore.getState().sessions.find((s) => s.id === danger.sessionId)
      if (!target || target.status !== 'connected') {
        useToastStore.getState().push({
          kind: 'warning',
          title: tNow('cmd.exec.targetDisconnected'),
          detail: tNow('cmd.exec.targetDisconnectedHint')
        })
        return
      }
      if (danger.actions && danger.actions.length > 0) {
        void sendMacro(danger.sessionId, danger.request, danger.actions, danger.values)
        return
      }
      void sendPlain(danger.sessionId, danger.request, danger.finalText, danger.values)
    },

    cancelDanger: () => set({ danger: null })
  }
})

let lastSnippetRun = { id: '', ts: 0 }

/** 从常用命令发起执行（面板单击入口） */
export function runCommand(command: Command): void {
  const now = Date.now()
  if (lastSnippetRun.id === command.id && now - lastSnippetRun.ts < 400) return
  lastSnippetRun = { id: command.id, ts: now }
  useExecutionStore.getState().requestRun({
    name: command.name,
    template: command.command,
    steps: command.steps,
    variables: command.variables,
    snippetId: command.id,
    confirmRequired: command.confirmRequired,
    source: 'snippet'
  })
}
