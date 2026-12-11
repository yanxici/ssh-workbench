import type * as React from 'react'
import { useI18n } from '@/i18n'
import type { EditorContextMenuState } from './useEditorContextMenu'
import type { ContextMenuPos } from './types'

const ITEM_CLASS =
  'flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover'
const ITEM_DISABLABLE_CLASS = `${ITEM_CLASS} disabled:cursor-default disabled:opacity-40`

/** 编辑区右键菜单：剪切/复制/粘贴/全选/查找选中/跳转行 */
export function EditorContextMenu({
  position,
  hasSelection,
  hasSingleLineSelection,
  menu,
  onGotoLine
}: {
  position: ContextMenuPos
  hasSelection: boolean
  hasSingleLineSelection: boolean
  menu: EditorContextMenuState
  onGotoLine: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const {
    handleContextCopy: onCopy,
    handleContextCut: onCut,
    handleContextPaste: onPaste,
    handleContextSelectAll: onSelectAll,
    handleContextFindSelection: onFindSelection
  } = menu
  return (
    <div
      role="menu"
      data-editor-context-menu=""
      className="fixed z-(--z-menu) w-48 rounded-md border border-edge bg-panel py-1 text-xs shadow-pop"
      style={{ left: position.x, top: position.y }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        role="menuitem"
        className={ITEM_DISABLABLE_CLASS}
        disabled={!hasSelection}
        onClick={onCopy}
      >
        <span>{t('editor.menu.copy')}</span>
        <span className="font-mono text-3xs text-ink-3">Ctrl+C</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={ITEM_DISABLABLE_CLASS}
        disabled={!hasSelection}
        onClick={onCut}
      >
        <span>{t('editor.menu.cut')}</span>
        <span className="font-mono text-3xs text-ink-3">Ctrl+X</span>
      </button>
      <button type="button" role="menuitem" className={ITEM_CLASS} onClick={onPaste}>
        <span>{t('editor.menu.paste')}</span>
        <span className="font-mono text-3xs text-ink-3">Ctrl+V</span>
      </button>
      <div className="my-1 border-t border-edge-soft" />
      <button type="button" role="menuitem" className={ITEM_CLASS} onClick={onSelectAll}>
        <span>{t('editor.menu.selectAll')}</span>
        <span className="font-mono text-3xs text-ink-3">Ctrl+A</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className={ITEM_DISABLABLE_CLASS}
        disabled={!hasSingleLineSelection}
        onClick={onFindSelection}
      >
        <span>{t('editor.menu.findSelection')}</span>
        <span className="font-mono text-3xs text-ink-3">Ctrl+F</span>
      </button>
      <button type="button" role="menuitem" className={ITEM_CLASS} onClick={onGotoLine}>
        <span>{t('editor.menu.gotoLine')}</span>
        <span className="font-mono text-3xs text-ink-3">Ctrl+G</span>
      </button>
    </div>
  )
}
