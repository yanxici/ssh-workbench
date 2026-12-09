import type { HighlightRule } from '@shared/types'
import type { useI18n } from '@/i18n'
import { useToastStore } from '@/stores/toastStore'
import { call } from '@/lib/ipc'
import {
  MAX_RULES,
  mergeHighlightRules,
  parseHighlightImport,
  type HighlightImportMode
} from '@/lib/highlight'

type T = ReturnType<typeof useI18n>['t']

/** 导出当前规则到文件；取消或失败（call 已弹 toast）时静默返回 */
export async function exportHighlightRules(rules: HighlightRule[], t: T): Promise<void> {
  const res = await call(window.api.settings.exportHighlight(rules), {
    errorTitle: t('settings.ext.highlight.exportFailed')
  })
  if (!res || res.canceled) return
  useToastStore.getState().push({
    kind: 'success',
    title: t('settings.ext.highlight.exportDone', { count: res.count }),
    detail: res.path
  })
}

/** 从文件导入规则：merge 追加去重 / replace 整体替换，结果经 commit 落盘并汇总成一条 toast */
export async function importHighlightRules(
  rules: HighlightRule[],
  mode: HighlightImportMode,
  commit: (rules: HighlightRule[]) => void,
  t: T
): Promise<void> {
  const res = await call(window.api.settings.importHighlight(), {
    errorTitle: t('settings.ext.highlight.importFailed')
  })
  if (!res || res.canceled) return
  const parsed = parseHighlightImport(res.data)
  if (!parsed) {
    useToastStore.getState().push({
      kind: 'error',
      title: t('settings.ext.highlight.importFailed'),
      detail: t('settings.ext.highlight.importInvalidFormat')
    })
    return
  }
  if (parsed.rules.length === 0) {
    useToastStore.getState().push({
      kind: 'warning',
      title: t('settings.ext.highlight.importEmptyFile'),
      detail:
        parsed.invalid > 0
          ? t('settings.ext.highlight.importDetailInvalid', { count: parsed.invalid })
          : undefined
    })
    return
  }
  const merged = mergeHighlightRules(rules, parsed.rules, mode)
  commit(merged.rules)
  const details: string[] = []
  if (merged.skipped > 0) {
    details.push(t('settings.ext.highlight.importDetailSkipped', { count: merged.skipped }))
  }
  if (parsed.invalid > 0) {
    details.push(t('settings.ext.highlight.importDetailInvalid', { count: parsed.invalid }))
  }
  if (merged.truncated > 0) {
    details.push(
      t('settings.ext.highlight.importDetailTruncated', {
        count: merged.truncated,
        max: MAX_RULES
      })
    )
  }
  useToastStore.getState().push({
    kind: merged.added > 0 || mode === 'replace' ? 'success' : 'info',
    title:
      mode === 'replace'
        ? t('settings.ext.highlight.importDoneReplace', { added: merged.added })
        : t('settings.ext.highlight.importDoneMerge', { added: merged.added }),
    detail:
      details.length > 0
        ? details.join(t('settings.ext.highlight.importDetailSep'))
        : res.path
  })
}
