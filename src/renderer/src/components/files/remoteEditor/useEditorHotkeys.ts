import { useEffect } from 'react'
import { EDITOR_FONT_DEFAULT, clampEditorFontSize } from '@/lib/editorText'
import { isImeComposing } from '@/lib/ime'
import type { EditorKeymapRefs } from './editorKeymap'
import type { MutRef, SetState } from './types'

/**
 * 窗口级编辑器快捷键（捕获阶段）：焦点不在 CodeMirror 内（如查找框、工具栏）时
 * 仍能 Ctrl+S / F3 / Alt+Z / 字号缩放；只在编辑器标签激活时挂载。
 */
export function useEditorHotkeys({
  active,
  findOpenRef,
  queryRef,
  setFindOpen,
  setFontSize,
  keymapRefs
}: {
  active: boolean
  findOpenRef: MutRef<boolean>
  queryRef: MutRef<string>
  setFindOpen: SetState<boolean>
  setFontSize: SetState<number>
  keymapRefs: EditorKeymapRefs
}): void {
  const { saveRef, openFindBarRef, openGotoBarRef, toggleWordWrapRef, jumpMatchRef } = keymapRefs

  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isImeComposing(e) || e.keyCode === 229) return
      const mod = e.ctrlKey || e.metaKey
      if (e.key === 'F3' && !mod && !e.altKey) {
        if (findOpenRef.current || queryRef.current) {
          e.preventDefault()
          e.stopPropagation()
          if (!findOpenRef.current) setFindOpen(true)
          jumpMatchRef.current(e.shiftKey ? 'prev' : 'next', false)
        }
        return
      }
      if (e.altKey && !mod && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.stopPropagation()
        toggleWordWrapRef.current()
        return
      }
      if (!mod || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 's') {
        e.preventDefault()
        e.stopPropagation()
        void saveRef.current(false)
      } else if (key === 'f') {
        e.preventDefault()
        e.stopPropagation()
        openFindBarRef.current(false)
      } else if (key === 'h') {
        e.preventDefault()
        e.stopPropagation()
        openFindBarRef.current(true)
      } else if (key === 'g') {
        e.preventDefault()
        e.stopPropagation()
        openGotoBarRef.current()
      } else if (key === '=' || key === '+') {
        e.preventDefault()
        e.stopPropagation()
        setFontSize((s) => clampEditorFontSize(s + 1))
      } else if (key === '-') {
        e.preventDefault()
        e.stopPropagation()
        setFontSize((s) => clampEditorFontSize(s - 1))
      } else if (key === '0') {
        e.preventDefault()
        e.stopPropagation()
        setFontSize(EDITOR_FONT_DEFAULT)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [
    active,
    findOpenRef,
    queryRef,
    setFindOpen,
    setFontSize,
    saveRef,
    openFindBarRef,
    openGotoBarRef,
    toggleWordWrapRef,
    jumpMatchRef
  ])
}
