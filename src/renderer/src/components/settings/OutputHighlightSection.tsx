import type * as React from 'react'
import { useMemo, useState } from 'react'
import { ChevronDown, Download, ListPlus, Plus, RefreshCw, RotateCcw, Upload } from 'lucide-react'
import type { HighlightRule } from '@shared/types'
import { useSettingsStore } from '@/stores/settingsStore'
import { ContextMenu, Toggle } from '@/components/ui'
import {
  MAX_RULES,
  compileRules,
  defaultHighlightPrefs,
  normalizeHighlight,
  type HighlightImportMode
} from '@/lib/highlight'
import { Row } from './sectionUi'
import { useI18n } from '@/i18n'
import { RuleRow } from './outputHighlight/RuleRow'
import { PreviewPane } from './outputHighlight/PreviewPane'
import { exportHighlightRules, importHighlightRules } from './outputHighlight/highlightIO'

/**
 * 设置 → 终端输出高亮。
 *
 * 这一版只做行级染色（见 lib/highlight.ts 顶部注释），所以颜色只有两个：
 * 整行底色 + 文字前景色。两者都可以留空 —— 留空表示「不动那一项」，
 * 想让规则只染底不盖字，就把前景色清掉。
 *
 * 三个刻意的设计取舍：
 *   1. 规则编辑是**即时生效**的，没有「保存」按钮。改一个字就落盘看起来激进，
 *      但这里的每一条改动都能在下面的试匹配框里立刻看到结果，比「改完点保存
 *      才发现整批规则都错了」友好得多。
 *   2. 正则写错不会阻断其它规则：compileRules 把坏规则单独挑出来，
 *      这里就地标红显示错误信息，剩下的照常工作。
 *   3. 回溯风险（ReDoS）只警告不阻断 —— 这是用户自己写的规则，
 *      本地个人工具，拒绝保存比卡顿更让人火大。标黄 + 显示实测耗时。
 *
 * 单条规则、试匹配框与导入导出拆在 ./outputHighlight/ 下。
 */
export function OutputHighlightSection(): React.JSX.Element {
  const { t } = useI18n()
  const settings = useSettingsStore((s) => s.settings)
  const update = useSettingsStore((s) => s.update)

  const prefs = useMemo(() => normalizeHighlight(settings.outputHighlight), [settings.outputHighlight])
  const { compiled, errors } = useMemo(() => compileRules(prefs.rules), [prefs.rules])
  const errorById = useMemo(() => new Map(errors.map((e) => [e.id, e.message])), [errors])

  const commit = (rules: HighlightRule[]): void => {
    void update({ outputHighlight: { enabled: prefs.enabled, rules } })
  }

  const patchRule = (id: string, patch: Partial<HighlightRule>): void => {
    commit(prefs.rules.map((r) => (r.id === id ? { ...r, ...patch } : r)))
  }

  const removeRule = (id: string): void => {
    commit(prefs.rules.filter((r) => r.id !== id))
  }

  const [importMenu, setImportMenu] = useState<{ x: number; y: number } | null>(null)

  const addRule = (): void => {
    if (prefs.rules.length >= MAX_RULES) return
    const id = 'rule-' + Date.now().toString(36)
    commit([
      ...prefs.rules,
      {
        id,
        name: t('settings.ext.highlight.newRuleName'),
        pattern: '',
        flags: 'i',
        enabled: true,
        background: '#2b3a55',
        foreground: '#cfe3ff'
      }
    ])
  }

  const handleExport = (): Promise<void> => exportHighlightRules(prefs.rules, t)

  const handleImport = (mode: HighlightImportMode): Promise<void> =>
    importHighlightRules(prefs.rules, mode, commit, t)

  return (
    <>
      <div className="text-2xs leading-relaxed text-ink-3">
        {t('settings.ext.highlight.introPrefix')}
        <span className="font-mono">e&#123;ESC&#125;rror</span>
        {t('settings.ext.highlight.introSuffix')}
      </div>

      <Row
        label={t('settings.ext.highlight.enable')}
        hint={t('settings.ext.highlight.enableHint')}
      >
        <Toggle
          checked={prefs.enabled}
          onChange={(v) => void update({ outputHighlight: { enabled: v, rules: prefs.rules } })}
        />
      </Row>

      {prefs.enabled && (
        <>
          <div className="space-y-1.5">
            {prefs.rules.map((rule) => (
              <RuleRow
                key={rule.id}
                rule={rule}
                error={errorById.get(rule.id)}
                onPatch={(patch) => patchRule(rule.id, patch)}
                onRemove={() => removeRule(rule.id)}
              />
            ))}
            {prefs.rules.length === 0 && (
              <div className="rounded-md border border-dashed border-edge px-2 py-3 text-center text-2xs text-ink-3">
                {t('settings.ext.highlight.empty')}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="btn h-7 px-2.5 text-xs"
              onClick={addRule}
              disabled={prefs.rules.length >= MAX_RULES}
              title={
                prefs.rules.length >= MAX_RULES
                  ? t('settings.ext.highlight.maxReached', { max: MAX_RULES })
                  : t('settings.ext.highlight.addTitle')
              }
            >
              <Plus size={12} />
              {t('settings.ext.highlight.add')}
            </button>
            <button
              type="button"
              className="btn h-7 px-2.5 text-xs"
              title={t('settings.ext.highlight.importTitle')}
              onMouseDown={(e) => {
                if (importMenu) e.stopPropagation()
              }}
              onClick={(e) => {
                const rect = e.currentTarget.getBoundingClientRect()
                setImportMenu((prev) => (prev ? null : { x: rect.left, y: rect.bottom + 4 }))
              }}
            >
              <Upload size={12} />
              {t('settings.ext.highlight.import')}
              <ChevronDown size={11} className="text-ink-3" />
            </button>
            <button
              type="button"
              className="btn h-7 px-2.5 text-xs"
              disabled={prefs.rules.length === 0}
              title={
                prefs.rules.length === 0
                  ? t('settings.ext.highlight.exportEmptyTitle')
                  : t('settings.ext.highlight.exportTitle')
              }
              onClick={() => void handleExport()}
            >
              <Download size={12} />
              {t('settings.ext.highlight.export')}
            </button>
            <button
              type="button"
              className="btn h-7 px-2.5 text-xs"
              onClick={() => void update({ outputHighlight: defaultHighlightPrefs() })}
              title={t('settings.ext.highlight.resetTitle')}
            >
              <RotateCcw size={12} />
              {t('settings.ext.highlight.reset')}
            </button>
            <span className="ml-auto text-2xs text-ink-3">
              {t('settings.ext.highlight.stats', {
                total: prefs.rules.length,
                max: MAX_RULES,
                active: compiled.length
              })}
              {errors.length > 0 && (
                <span className="ml-1 text-danger">
                  {t('settings.ext.highlight.invalidCount', { count: errors.length })}
                </span>
              )}
            </span>
          </div>

          {importMenu && (
            <ContextMenu
              x={importMenu.x}
              y={importMenu.y}
              onClose={() => setImportMenu(null)}
              items={[
                {
                  label: t('settings.ext.highlight.importMerge'),
                  icon: <ListPlus size={12} />,
                  onClick: () => void handleImport('merge')
                },
                {
                  label: t('settings.ext.highlight.importReplace'),
                  icon: <RefreshCw size={12} />,
                  danger: prefs.rules.length > 0,
                  onClick: () => void handleImport('replace')
                }
              ]}
            />
          )}

          <PreviewPane compiled={compiled} />
        </>
      )}
    </>
  )
}
