import type * as React from 'react'
import { ArrowDown, ArrowUp, Clock, Link2, Plus, Terminal, Trash2 } from 'lucide-react'
import type { Command } from '@shared/types'
import {
  nextStepDraftId,
  type MacroStepDraft,
  type MacroStepKind,
  type MacroWaitUnit
} from '@/lib/commandMacro'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'

/**
 * 宏流程结构化步骤编辑器：
 * - 每行支持切换「命令 | 等待 | 引用」三种形态；
 * - 等待行提供 `ms | s` 单位切换；引用行提供已有命令候选列表；
 * - 支持上移、下移、删除与底部快捷追加。
 */
export function MacroStepEditor({
  steps,
  commands,
  currentCommandId,
  onChange
}: {
  steps: MacroStepDraft[]
  commands: Command[]
  currentCommandId?: string
  onChange: (next: MacroStepDraft[]) => void
}): React.JSX.Element {
  const { t } = useI18n()
  const refCandidates = commands.filter((c) => c.id !== currentCommandId)

  const addStep = (kind: MacroStepKind): void => {
    const defaultValue = kind === 'wait' ? '500' : ''
    onChange([...steps, { id: nextStepDraftId(), kind, value: defaultValue, unit: 'ms' }])
  }

  const updateStep = (id: string, patch: Partial<MacroStepDraft>): void => {
    onChange(steps.map((s) => (s.id === id ? { ...s, ...patch } : s)))
  }

  const moveStep = (idx: number, delta: -1 | 1): void => {
    const target = idx + delta
    if (target < 0 || target >= steps.length) return
    const next = [...steps]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item)
    onChange(next)
  }

  const removeStep = (id: string): void => {
    onChange(steps.filter((s) => s.id !== id))
  }

  const kindLabel = (kind: MacroStepKind): string => {
    if (kind === 'wait') return t('cmd.macro.stepKindWait')
    if (kind === 'ref') return t('cmd.macro.stepKindRef')
    return t('cmd.macro.stepKindSend')
  }

  const toggleUnit = (step: MacroStepDraft, unit: MacroWaitUnit): void => {
    updateStep(step.id, { unit })
  }

  return (
    <div className="space-y-2" data-macro-step-editor="">
      {steps.length === 0 ? (
        <div className="rounded-md border border-dashed border-edge-soft bg-app px-3 py-3 text-center text-2xs text-ink-3">
          {t('cmd.macro.emptySteps')}
        </div>
      ) : (
        <div className="scroll-thin max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
          {steps.map((step, idx) => (
            <div
              key={step.id}
              data-macro-step-row={step.kind}
              className="flex items-center gap-1.5 rounded-md border border-edge-soft bg-app px-2 py-1.5"
            >
              <span className="w-4 shrink-0 text-center font-mono text-3xs text-ink-3">
                {idx + 1}
              </span>
              <select
                className="input h-6 w-[66px] shrink-0 px-1 text-2xs"
                value={step.kind}
                onChange={(e) => {
                  const nextKind = e.target.value as MacroStepKind
                  const nextVal = nextKind === 'wait' && !step.value ? '500' : step.value
                  updateStep(step.id, { kind: nextKind, value: nextVal })
                }}
              >
                <option value="send">{kindLabel('send')}</option>
                <option value="wait">{kindLabel('wait')}</option>
                <option value="ref">{kindLabel('ref')}</option>
              </select>

              {step.kind === 'wait' ? (
                <div className="flex min-w-0 flex-1 items-center gap-1">
                  <input
                    className="input h-6 min-w-0 flex-1 selectable font-mono text-2xs"
                    value={step.value}
                    onChange={(e) => updateStep(step.id, { value: e.target.value })}
                    placeholder={t('cmd.macro.waitPlaceholder')}
                    spellCheck={false}
                  />
                  <div className="flex shrink-0 overflow-hidden rounded-sm border border-edge-soft">
                    {(['ms', 's'] as const).map((u) => (
                      <button
                        key={u}
                        type="button"
                        onClick={() => toggleUnit(step, u)}
                        className={cn(
                          'h-6 px-1.5 font-mono text-3xs transition-colors',
                          step.unit === u
                            ? 'bg-accent/15 text-accent'
                            : 'bg-panel text-ink-3 hover:text-ink'
                        )}
                      >
                        {u}
                      </button>
                    ))}
                  </div>
                </div>
              ) : step.kind === 'ref' ? (
                <div className="min-w-0 flex-1">
                  <input
                    list={`macro-ref-list-${step.id}`}
                    className="input h-6 w-full selectable font-mono text-2xs"
                    value={step.value}
                    onChange={(e) => updateStep(step.id, { value: e.target.value })}
                    placeholder={t('cmd.macro.refPlaceholder')}
                    spellCheck={false}
                  />
                  <datalist id={`macro-ref-list-${step.id}`}>
                    {refCandidates.map((c) => (
                      <option key={c.id} value={c.name} />
                    ))}
                  </datalist>
                </div>
              ) : (
                <input
                  className="input h-6 min-w-0 flex-1 selectable font-mono text-2xs"
                  value={step.value}
                  onChange={(e) => updateStep(step.id, { value: e.target.value })}
                  placeholder={t('cmd.macro.sendPlaceholder')}
                  spellCheck={false}
                />
              )}

              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  className="btn-icon h-5 w-5"
                  disabled={idx === 0}
                  title={t('cmd.macro.moveUp')}
                  onClick={() => moveStep(idx, -1)}
                >
                  <ArrowUp size={10} />
                </button>
                <button
                  type="button"
                  className="btn-icon h-5 w-5"
                  disabled={idx === steps.length - 1}
                  title={t('cmd.macro.moveDown')}
                  onClick={() => moveStep(idx, 1)}
                >
                  <ArrowDown size={10} />
                </button>
                <button
                  type="button"
                  className="btn-icon h-5 w-5 text-danger/70 hover:text-danger"
                  title={t('cmd.macro.removeStep')}
                  onClick={() => removeStep(step.id)}
                >
                  <Trash2 size={10} />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className="btn h-6 gap-1 px-2 text-2xs"
          onClick={() => addStep('send')}
        >
          <Plus size={10} />
          <Terminal size={10} />
          {t('cmd.macro.addSend')}
        </button>
        <button
          type="button"
          className="btn h-6 gap-1 px-2 text-2xs"
          onClick={() => addStep('wait')}
        >
          <Clock size={10} />
          {t('cmd.macro.addWait')}
        </button>
        <button
          type="button"
          className="btn h-6 gap-1 px-2 text-2xs"
          onClick={() => addStep('ref')}
        >
          <Link2 size={10} />
          {t('cmd.macro.addRef')}
        </button>
      </div>
    </div>
  )
}
