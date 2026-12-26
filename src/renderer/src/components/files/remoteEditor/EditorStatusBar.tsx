import type * as React from 'react'
import { Loader2, Save } from 'lucide-react'
import { useI18n } from '@/i18n'
import { EDITOR_FONT_DEFAULT, type SelectionSummary } from '@/lib/editorText'
import { formatBytes } from '@/lib/utils'
import type { CursorPos } from './types'

/** 底部状态栏：行列、选区统计、行数、换行符、字号、体积、脏标与保存/关闭按钮 */
export function EditorStatusBar({
  cursor,
  selectionSummary,
  lineCount,
  eolLabel,
  fontSize,
  loading,
  loadError,
  received,
  initialBytes,
  decodeErrors = false,
  dirty,
  justSaved,
  saving,
  onOpenGoto,
  onResetFontSize,
  onRequestClose,
  onSave
}: {
  cursor: CursorPos
  selectionSummary: SelectionSummary
  lineCount: number
  eolLabel: string
  fontSize: number
  loading: boolean
  loadError: boolean
  received: number
  initialBytes: number
  decodeErrors?: boolean
  dirty: boolean
  justSaved: boolean
  saving: boolean
  onOpenGoto: () => void
  onResetFontSize: () => void
  onRequestClose: () => void
  onSave: (closeAfter: boolean) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="flex h-8 shrink-0 items-center gap-2.5 border-t border-edge-soft bg-panel px-3 text-2xs text-ink-3">
      <button
        type="button"
        className="rounded px-1 py-0.5 font-mono text-ink-3 hover:bg-hover hover:text-ink"
        title={t('editor.gotoLineTitle')}
        onClick={onOpenGoto}
      >
        {t('editor.lineCol', { line: cursor.line, col: cursor.col })}
      </button>
      {selectionSummary.chars > 0 && (
        <span data-editor-selection="" className="shrink-0 font-mono text-accent">
          {selectionSummary.lines > 1
            ? t('editor.selectedCharsLines', {
                chars: selectionSummary.chars,
                lines: selectionSummary.lines
              })
            : t('editor.selectedChars', { chars: selectionSummary.chars })}
          {selectionSummary.cursors > 1
            ? ` · ${t('editor.cursorsCount', { count: selectionSummary.cursors })}`
            : ''}
        </span>
      )}
      <span className="font-mono">{t('editor.linesTotal', { count: lineCount })}</span>
      <span data-editor-eol="" className="font-mono text-ink-3" title={t('editor.lineEnding')}>
        {eolLabel}
      </span>
      {fontSize !== EDITOR_FONT_DEFAULT && (
        <button
          type="button"
          className="rounded px-1 py-0.5 font-mono text-ink-3 hover:bg-hover hover:text-ink"
          title={t('editor.fontSizeReset', { size: fontSize })}
          onClick={onResetFontSize}
        >
          {fontSize}px
        </button>
      )}
      <span className="font-mono text-ink-3">
        {loading
          ? `${formatBytes(received)} / ${formatBytes(initialBytes)}`
          : formatBytes(initialBytes)}
      </span>
      <span className="min-w-0 flex-1 truncate">
        {t('files.ui.editor.bakPrefix')}
        <span className="font-mono">.bak</span>
      </span>
      {decodeErrors && (
        <span
          data-editor-decode-warning=""
          className="shrink-0 text-warning"
          title={t('editor.decodeWarningHint')}
        >
          {t('editor.decodeWarningBadge')}
        </span>
      )}
      {dirty && <span className="shrink-0 text-warning">{t('files.ui.editor.unsaved')}</span>}
      {!dirty && justSaved && <span className="shrink-0 text-success">{t('editor.saved')}</span>}
      <button type="button" className="btn h-6 px-2 text-2xs" disabled={saving} onClick={onRequestClose}>
        {t('editor.close')}
      </button>
      <button
        type="button"
        className="btn h-6 px-2 text-2xs"
        disabled={saving || loading || loadError || !dirty}
        title={loading || loadError ? t('editor.waitLoad') : 'Ctrl+S'}
        onClick={() => onSave(false)}
      >
        {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
        {saving ? t('editor.saving') : t('editor.save')}
      </button>
      <button
        type="button"
        className="btn btn-primary h-6 px-2 text-2xs"
        disabled={saving || loading || loadError}
        title={loading || loadError ? t('editor.waitLoad') : undefined}
        onClick={() => onSave(true)}
      >
        <Save size={12} />
        {t('editor.saveAndClose')}
      </button>
    </div>
  )
}
