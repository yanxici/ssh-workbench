import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, Braces, Loader2 } from 'lucide-react'
import type { Command, CommandInput, CommandVariable, ConnKind } from '@shared/types'
import { normalizeEnvs } from '@shared/commandEnv'
import { DEFAULT_COMMAND_GROUP } from '@shared/defaultGroups'
import { useCommandStore } from '@/stores/commandStore'
import { useToastStore } from '@/stores/toastStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { COLORS, COMMAND_ICONS, DynamicIcon } from '@/lib/icons'
import { cn } from '@/lib/utils'
import { Combobox, Field, Modal, Segmented, Toggle } from '@/components/ui'
import { useI18n } from '@/i18n'
import { syncCommandVariables } from '@/lib/commandVariables'
import {
  collectMacroTemplatesAndVars,
  encodeStepLine,
  isMacroCommand,
  parseStepDrafts,
  type MacroStepDraft
} from '@/lib/commandMacro'
import {
  cacheVariables,
  computeModeSwitch,
  encodeDraftSteps,
  mergeVariableSeeds,
  selectPersistedMacroVariables
} from './commandEditorHelpers'
import { MacroStepEditor } from './MacroStepEditor'

/**
 * 命令编辑器：命令文本中写 {{变量名}} 会自动生成变量表，
 * 可在表中为每个变量设置默认值与是否必填。
 */
export function CommandEditor({
  open,
  initial,
  presetGroup,
  onClose
}: {
  open: boolean
  initial: Command | null
  /** 新建时预填分组（从分组头的 + 进入） */
  presetGroup?: string
  onClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const save = useCommandStore((s) => s.save)
  const commands = useCommandStore((s) => s.commands)

  const [name, setName] = useState('')
  const [editorMode, setEditorMode] = useState<'plain' | 'macro'>('plain')
  const [command, setCommand] = useState('')
  const [stepDrafts, setStepDrafts] = useState<MacroStepDraft[]>([])
  const [description, setDescription] = useState('')
  const [group, setGroup] = useState('')
  const [icon, setIcon] = useState('Terminal')
  const [color, setColor] = useState('')
  const [confirmRequired, setConfirmRequired] = useState(false)
  /** undefined = 两种环境都适用（默认，不落库） */
  const [envs, setEnvs] = useState<ConnKind[] | undefined>(undefined)
  const [contextMatch, setContextMatch] = useState('')
  const [variables, setVariables] = useState<CommandVariable[]>([])
  const [saving, setSaving] = useState(false)
  const varCacheRef = useRef<Map<string, CommandVariable>>(new Map())
  const plainDirtyRef = useRef(false)
  const overrideVarNamesRef = useRef<Set<string>>(new Set())

  useEffect(() => {
    if (!open) return
    const allCommands = useCommandStore.getState().commands
    const macroMode = Boolean(initial && isMacroCommand(initial))
    setName(initial?.name ?? '')
    setEditorMode(macroMode ? 'macro' : 'plain')
    setCommand(initial?.command ?? '')
    setStepDrafts(macroMode ? parseStepDrafts(initial?.steps, allCommands) : [])
    setDescription(initial?.description ?? '')
    setGroup(initial?.group ?? presetGroup ?? DEFAULT_COMMAND_GROUP)
    setIcon(initial?.icon ?? 'Terminal')
    setColor(initial?.color ?? '')
    setConfirmRequired(initial?.confirmRequired ?? false)
    setEnvs(normalizeEnvs(initial?.envs))
    setContextMatch(initial?.contextMatch ?? '')
    plainDirtyRef.current = false
    varCacheRef.current = new Map()
    overrideVarNamesRef.current = new Set((initial?.variables ?? []).map((v) => v.name))
    const initialCollected = macroMode
      ? collectMacroTemplatesAndVars(allCommands, {
          id: initial?.id,
          command: initial?.command ?? '',
          steps: initial?.steps
        })
      : null
    const initialVarSource = initialCollected ? initialCollected.templateText : (initial?.command ?? '')
    const initialRefVars = initialCollected ? initialCollected.variables : []
    const hydratedSeed = mergeVariableSeeds(initial?.variables ?? [], initialRefVars)
    cacheVariables(varCacheRef.current, hydratedSeed)
    setVariables(syncCommandVariables(initialVarSource, mergeVariableSeeds(initial?.variables ?? [], initialRefVars)))
    setSaving(false)
  }, [open, initial, presetGroup])

  const syncFromStepDrafts = (drafts: MacroStepDraft[]): void => {
    const collected = collectMacroTemplatesAndVars(commands, {
      id: initial?.id,
      command: '',
      steps: encodeDraftSteps(drafts)
    })
    setVariables((prev) => {
      cacheVariables(varCacheRef.current, prev)
      const nextVars = syncCommandVariables(
        collected.templateText,
        mergeVariableSeeds(prev, [...varCacheRef.current.values()], collected.variables)
      )
      cacheVariables(varCacheRef.current, nextVars)
      return nextVars
    })
  }

  const switchMode = (nextMode: 'plain' | 'macro'): void => {
    if (nextMode === editorMode) return
    const next = computeModeSwitch({
      nextMode,
      command,
      stepDrafts,
      variables,
      plainDirty: plainDirtyRef.current,
      varCache: varCacheRef.current,
      commands,
      currentCommandId: initial?.id
    })
    plainDirtyRef.current = next.plainDirty
    setEditorMode(nextMode)
    setCommand(next.command)
    setStepDrafts(next.stepDrafts)
    setVariables(next.variables)
  }

  const updateVar = (varName: string, patch: Partial<CommandVariable>): void => {
    overrideVarNamesRef.current.add(varName)
    setVariables((prev) =>
      prev.map((v) => {
        if (v.name !== varName) return v
        const updated = { ...v, ...patch }
        varCacheRef.current.set(varName, updated)
        return updated
      })
    )
  }

  const submit = async (): Promise<void> => {
    if (!name.trim()) {
      useToastStore.getState().push({ kind: 'warning', title: t('cmd.editor.nameRequired') })
      return
    }
    let encodedSteps: string[] | undefined
    if (editorMode === 'macro') {
      const lines: string[] = []
      for (const draft of stepDrafts) {
        const res = encodeStepLine(draft.kind, draft.value, draft.unit)
        if (!res.ok) {
          useToastStore.getState().push({ kind: 'warning', title: t(res.errorKey) })
          return
        }
        if (res.line) lines.push(res.line)
      }
      if (lines.length === 0) {
        useToastStore.getState().push({ kind: 'warning', title: t('cmd.macro.stepsRequired') })
        return
      }
      encodedSteps = lines
    } else if (!command.trim()) {
      useToastStore.getState().push({ kind: 'warning', title: t('cmd.editor.cmdRequired') })
      return
    }
    setSaving(true)
    const input: CommandInput = {
      id: initial?.id,
      name: name.trim(),
      command: editorMode === 'macro' ? '' : command,
      steps: encodedSteps,
      description: description.trim() || undefined,
      group: group.trim() || DEFAULT_COMMAND_GROUP,
      icon,
      color: color || undefined,
      confirmRequired,
      envs,
      contextMatch: contextMatch.trim() || undefined,
      variables:
        editorMode === 'macro'
          ? selectPersistedMacroVariables(encodedSteps ?? [], variables, overrideVarNamesRef.current)
          : variables
    }
    const saved = await save(input)
    setSaving(false)
    if (saved) {
      useToastStore.getState().push({
        kind: 'success',
        title: initial
          ? t('cmd.toast.updated', { name: saved.name })
          : t('cmd.toast.created', { name: saved.name })
      })
      onClose()
    }
  }

  const extraGroups = useSettingsStore((s) => s.settings.commandGroups)
  const groupOptions = [
    ...new Set([...commands.map((c) => c.group), ...(extraGroups ?? [])].filter(Boolean))
  ]

  /**
   * 三态在这里折成三个 key 比较：normalizeEnvs 已经把「标了两种」和「没标」
   * 都归成 undefined，所以这里只需要区分 all / ssh / serial。
   */
  const envKey = normalizeEnvs(envs)?.join(',') ?? 'all'
  const ENV_CHOICES: Array<{ key: string; label: string; value: ConnKind[] | undefined }> = [
    { key: 'all', label: t('cmd.editor.envAll'), value: undefined },
    { key: 'ssh', label: t('cmd.editor.envSsh'), value: ['ssh'] },
    { key: 'serial', label: t('cmd.editor.envSerial'), value: ['serial'] },
    { key: 'local', label: t('cmd.editor.envLocal'), value: ['local'] }
  ]

  return (
    <Modal
      open={open}
      title={initial ? t('cmd.editor.editTitle', { name: initial.name }) : t('cmd.editor.newTitle')}
      onClose={onClose}
      width="max-w-xl"
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t('cmd.common.cancel')}
          </button>
          <button className="btn btn-primary" onClick={() => void submit()} disabled={saving}>
            {saving ? <Loader2 size={13} className="animate-spin" /> : null}
            {t('cmd.common.save')}
          </button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-x-3 gap-y-3.5">
        <Field label={t('cmd.editor.nameLabel')}>
          <input
            className="input selectable"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('cmd.editor.namePlaceholder')}
          />
        </Field>

        <Field label={t('cmd.editor.groupLabel')} hint={t('cmd.editor.groupHint')}>
          <Combobox
            value={group}
            onChange={setGroup}
            options={groupOptions}
            placeholder={t('cmd.defaultGroup')}
          />
        </Field>

        <Field
          label={t('cmd.macro.modeLabel')}
          hint={t('cmd.macro.modeHint')}
          className="col-span-2"
        >
          <Segmented
            value={editorMode}
            onChange={switchMode}
            options={[
              { value: 'plain', label: t('cmd.macro.modePlain') },
              { value: 'macro', label: t('cmd.macro.modeMacro') }
            ]}
          />
        </Field>

        {editorMode === 'plain' ? (
          <Field label={t('cmd.editor.cmdLabel')} hint={t('cmd.editor.cmdHint')} className="col-span-2">
            <textarea
              className="input scroll-thin h-20 resize-none selectable py-2 font-mono text-xs leading-relaxed"
              value={command}
              onChange={(e) => {
                const next = e.target.value
                plainDirtyRef.current = true
                setCommand(next)
                setVariables((prev) => {
                  cacheVariables(varCacheRef.current, prev)
                  const synced = syncCommandVariables(next, prev)
                  const restored = synced.map((v) =>
                    prev.some((p) => p.name === v.name)
                      ? v
                      : (varCacheRef.current.get(v.name) ?? v)
                  )
                  cacheVariables(varCacheRef.current, restored)
                  return restored
                })
              }}
              placeholder={t('cmd.editor.cmdPlaceholder')}
              spellCheck={false}
            />
          </Field>
        ) : (
          <Field
            label={t('cmd.macro.stepsLabel')}
            hint={t('cmd.macro.stepsHint')}
            className="col-span-2"
          >
            <MacroStepEditor
              steps={stepDrafts}
              commands={commands}
              currentCommandId={initial?.id}
              onChange={(nextDrafts) => {
                setStepDrafts(nextDrafts)
                syncFromStepDrafts(nextDrafts)
              }}
            />
          </Field>
        )}

        <Field label={t('cmd.editor.descLabel')} className="col-span-2">
          <input
            className="input selectable"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder={t('cmd.editor.descPlaceholder')}
          />
        </Field>

        {variables.length > 0 && (
          <div className="col-span-2">
            <div className="field-label flex items-center gap-1">
              <Braces size={11} className="text-accent" />
              {t('cmd.editor.varsTitle', { count: variables.length })}
            </div>
            <div className="space-y-1.5">
              {variables.map((v) => (
                <div
                  key={v.name}
                  className="flex items-center gap-2 rounded-md border border-edge-soft bg-app px-2 py-1.5"
                >
                  <span className="shrink-0 font-mono text-2xs text-accent">{`{{${v.name}}}`}</span>
                  <input
                    className="input h-6 flex-1 text-2xs"
                    placeholder={t('cmd.editor.varDefaultPlaceholder')}
                    value={v.defaultValue ?? ''}
                    onChange={(e) => updateVar(v.name, { defaultValue: e.target.value })}
                  />
                  <label className="flex shrink-0 cursor-pointer items-center gap-1 text-2xs text-ink-3">
                    <input
                      type="checkbox"
                      className="h-3 w-3 shrink-0 accent-accent"
                      checked={Boolean(v.required)}
                      onChange={(e) => updateVar(v.name, { required: e.target.checked })}
                    />
                    {t('cmd.varDialog.required')}
                  </label>
                </div>
              ))}
            </div>
          </div>
        )}

        <Field label={t('cmd.editor.iconLabel')} className="col-span-2">
          <div className="flex flex-wrap gap-1 pt-0.5">
            {COMMAND_ICONS.map((ic) => (
              <button
                key={ic}
                type="button"
                title={ic}
                onClick={() => setIcon(ic)}
                className={cn(
                  'flex h-6 w-6 items-center justify-center rounded-sm border transition-colors',
                  icon === ic
                    ? 'border-accent bg-accent/15 text-accent'
                    : 'border-edge-soft text-ink-3 hover:border-edge hover:text-ink'
                )}
              >
                <DynamicIcon name={ic} size={13} />
              </button>
            ))}
          </div>
        </Field>

        <Field label={t('cmd.editor.colorLabel')} className="col-span-2">
          <div className="flex items-center gap-2 pt-0.5">
            <button
              type="button"
              title={t('cmd.editor.noColor')}
              onClick={() => setColor('')}
              className={cn(
                'flex h-5 w-5 items-center justify-center rounded-full border text-2xs text-ink-3',
                color === '' ? 'border-accent text-accent' : 'border-edge'
              )}
            >
              ∅
            </button>
            {COLORS.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setColor(c)}
                className={cn(
                  'h-5 w-5 rounded-full border-2 transition-colors duration-fast hover:border-ink/45 focus-visible:border-accent/70',
                  color === c ? 'border-ink' : 'border-transparent'
                )}
                style={{ background: c }}
              />
            ))}
          </div>
        </Field>

        <Field
          label={t('cmd.editor.envLabel')}
          hint={t('cmd.editor.envHint')}
          className="col-span-2"
        >
          <Segmented
            value={envKey}
            onChange={(k) => {
              const found = ENV_CHOICES.find((c) => c.key === k)
              if (found) setEnvs(found.value)
            }}
            options={ENV_CHOICES.map((choice) => ({ value: choice.key, label: choice.label }))}
          />
        </Field>

        <Field
          label={t('cmd.editor.contextMatchLabel')}
          hint={t('cmd.editor.contextMatchHint')}
          className="col-span-2"
        >
          <input
            className="input selectable"
            value={contextMatch}
            onChange={(e) => setContextMatch(e.target.value)}
            placeholder={t('cmd.editor.contextMatchPlaceholder')}
          />
        </Field>

        <div className="col-span-2 flex items-center justify-between gap-3 rounded-lg border border-edge-soft bg-app px-3 py-2.5">
          <div className="flex min-w-0 items-start gap-2">
            <AlertTriangle size={13} className="mt-0.5 shrink-0 text-warning" />
            <div className="min-w-0">
              <div className="text-xs text-ink-2">{t('cmd.editor.dangerLabel')}</div>
              <div className="mt-0.5 text-2xs text-ink-3">
                {t('cmd.editor.dangerHint')}
              </div>
            </div>
          </div>
          <Toggle checked={confirmRequired} onChange={setConfirmRequired} />
        </div>
      </div>
    </Modal>
  )
}
