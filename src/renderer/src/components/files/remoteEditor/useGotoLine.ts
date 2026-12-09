import type * as React from 'react'
import { useRef, useState } from 'react'
import { EditorView } from '@codemirror/view'
import { parseGoToLine } from '@/lib/editorText'
import { isImeComposing } from '@/lib/ime'
import type { ContextMenuPos, MutRef, SetState } from './types'

export interface GotoLineState {
  openGotoBarRef: MutRef<() => void>
  gotoOpen: boolean
  gotoInput: string
  setGotoInput: SetState<string>
  openGotoBar: () => void
  closeGoto: () => void
  submitGotoLine: () => void
  handleGotoInputKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void
}

/** 跳转行浮层：预填当前行号，支持「行:列」并把目标行滚到视口中央 */
export function useGotoLine({
  viewRef,
  cursorLine,
  setContextMenu
}: {
  viewRef: MutRef<EditorView | null>
  cursorLine: number
  setContextMenu: SetState<ContextMenuPos | null>
}): GotoLineState {
  const openGotoBarRef = useRef<() => void>(() => undefined)
  const [gotoOpen, setGotoOpen] = useState(false)
  const [gotoInput, setGotoInput] = useState('')

  const openGotoBar = (): void => {
    setContextMenu(null)
    setGotoInput(String(cursorLine))
    setGotoOpen(true)
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('[data-editor-goto-input]')
      input?.focus()
      input?.select()
    })
  }
  openGotoBarRef.current = openGotoBar

  const closeGoto = (): void => {
    setGotoOpen(false)
    viewRef.current?.focus()
  }

  const submitGotoLine = (): void => {
    const view = viewRef.current
    if (!view) return
    const target = parseGoToLine(gotoInput, view.state.doc.lines)
    if (!target) return
    const line = view.state.doc.line(target.line)
    const pos = Math.min(line.to, line.from + Math.max(0, target.col - 1))
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' })
    })
    setGotoOpen(false)
    view.focus()
  }

  const handleGotoInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      submitGotoLine()
    }
  }

  return {
    openGotoBarRef,
    gotoOpen,
    gotoInput,
    setGotoInput,
    openGotoBar,
    closeGoto,
    submitGotoLine,
    handleGotoInputKeyDown
  }
}
