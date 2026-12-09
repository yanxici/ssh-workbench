import type * as React from 'react'
import { Trash2 } from 'lucide-react'
import type { HighlightRule } from '@shared/types'
import { Toggle } from '@/components/ui'
import { cn } from '@/lib/utils'
import { assessPattern, sanitizeFlags } from '@/lib/highlight'
import { useI18n } from '@/i18n'
import { ColorPicker } from './ColorPicker'

/** 单条规则：开关 + 名称 + 底色/前景色 + 删除；第二行是 /pattern/flags 与错误、回溯风险提示 */
export function RuleRow({
  rule,
  error,
  onPatch,
  onRemove
}: {
  rule: HighlightRule
  error?: string
  onPatch: (patch: Partial<HighlightRule>) => void
  onRemove: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  /*
   * 正则体检只对「合法」的正则做：编译不过的规则谈不上回溯风险，
   * 把它同时标红又标黄只会让人以为有两个问题。
   */
  const risk = error ? { level: 'ok' as const, reasons: [] } : assessPattern(rule.pattern)

  return (
    <div
      className={cn(
        'rounded-md border px-2 py-1.5 transition-colors',
        error ? 'border-danger/50 bg-danger/5' : 'border-edge bg-app/40'
      )}
    >
      <div className="flex items-center gap-1.5">
        <Toggle checked={rule.enabled} onChange={(v) => onPatch({ enabled: v })} />
        <input
          className="input h-7 min-w-0 flex-1 px-2 text-xs"
          value={rule.name}
          placeholder={t('settings.ext.highlight.namePlaceholder')}
          onChange={(e) => onPatch({ name: e.target.value })}
        />
        <ColorPicker
          value={rule.background}
          title={t('settings.ext.highlight.bgTitle')}
          onChange={(v) => onPatch({ background: v })}
        />
        <ColorPicker
          value={rule.foreground}
          title={t('settings.ext.highlight.fgTitle')}
          onChange={(v) => onPatch({ foreground: v })}
        />
        <button
          type="button"
          data-highlight-delete={rule.id}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-hover hover:text-danger"
          title={t('settings.ext.highlight.deleteTitle')}
          onClick={onRemove}
        >
          <Trash2 size={12} />
        </button>
      </div>

      <div className="mt-1 flex items-center gap-1.5">
        <span className="shrink-0 text-2xs text-ink-3">/</span>
        <input
          className={cn('input h-7 min-w-0 flex-1 px-2 font-mono text-xs', error && 'border-danger/60')}
          value={rule.pattern}
          placeholder={t('settings.ext.highlight.patternPlaceholder')}
          spellCheck={false}
          onChange={(e) => onPatch({ pattern: e.target.value })}
        />
        <span className="shrink-0 text-2xs text-ink-3">/</span>
        <input
          className="input h-7 w-14 shrink-0 px-2 font-mono text-xs"
          value={rule.flags ?? ''}
          placeholder="i"
          spellCheck={false}
          title={t('settings.ext.highlight.flagsTitle')}
          onChange={(e) => onPatch({ flags: sanitizeFlags(e.target.value) })}
        />
      </div>

      {error && (
        <div className="mt-1 text-2xs leading-snug text-danger">
          {t('settings.ext.highlight.invalidRegex', { error })}
        </div>
      )}
      {risk.level === 'warn' && (
        <div className="mt-1 text-2xs leading-snug text-warning">
          {t('settings.ext.highlight.riskWarn', {
            reasons: risk.reasons.join(t('settings.ext.shortcuts.listSep'))
          })}
        </div>
      )}
    </div>
  )
}
