import type * as React from 'react'
import { CornerDownLeft, X } from 'lucide-react'
import { useI18n } from '@/i18n'
import { parseGoToLine } from '@/lib/editorText'
import type { GotoLineState } from './useGotoLine'

/** 跳转行浮层（Ctrl+G） */
export function EditorGotoBar({
  goto,
  lineCount
}: {
  goto: GotoLineState
  lineCount: number
}): React.JSX.Element {
  const { t } = useI18n()
  const { gotoInput, setGotoInput, handleGotoInputKeyDown, submitGotoLine, closeGoto } = goto
  return (
    <div
      data-editor-goto-bar=""
      className="flex shrink-0 items-center gap-1.5 border-b border-edge bg-panel px-3 py-2 text-xs"
    >
      <CornerDownLeft size={12} className="shrink-0 text-ink-3" />
      <input
        data-editor-goto-input=""
        value={gotoInput}
        onChange={(e) => setGotoInput(e.target.value)}
        onKeyDown={handleGotoInputKeyDown}
        placeholder={t('editor.gotoLinePlaceholder', { max: lineCount })}
        className="input h-6 flex-1 font-mono text-2xs"
      />
      <button
        type="button"
        className="btn btn-primary h-6 px-2 text-2xs"
        disabled={!parseGoToLine(gotoInput, lineCount)}
        onClick={submitGotoLine}
      >
        {t('editor.gotoAction')}
      </button>
      <button
        type="button"
        className="btn-icon h-6 w-6"
        title={t('editor.closeFind')}
        onClick={closeGoto}
      >
        <X size={13} />
      </button>
    </div>
  )
}
