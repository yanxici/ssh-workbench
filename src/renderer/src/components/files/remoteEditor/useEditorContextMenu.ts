import type * as React from 'react'
import { useEffect, useState } from 'react'
import type { EditorView } from '@codemirror/view'
import { call } from '@/lib/ipc'
import { selectedTextOf } from './editorCore'
import type { ContextMenuPos, MutRef, SetState } from './types'

export interface EditorContextMenuState {
  contextMenu: ContextMenuPos | null
  setContextMenu: SetState<ContextMenuPos | null>
  handleEditorContextMenu: (e: React.MouseEvent<HTMLDivElement>) => void
  handleContextCopy: () => void
  handleContextCut: () => void
  handleContextPaste: () => void
  handleContextSelectAll: () => void
  handleContextFindSelection: () => void
}

/** 编辑区右键菜单：剪贴板统一走 window.api.clip 桥，读一律 await 回包 */
export function useEditorContextMenu({
  viewRef,
  openFindBar
}: {
  viewRef: MutRef<EditorView | null>
  openFindBar: (withReplace: boolean) => void
}): EditorContextMenuState {
  const [contextMenu, setContextMenu] = useState<ContextMenuPos | null>(null)

  const handleContextCopy = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    const text = selectedTextOf(view)
    if (!text) return
    void call(window.api.clip.write(text), { silent: true })
    view.focus()
  }

  const handleContextCut = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    const text = selectedTextOf(view)
    if (!text) return
    void call(window.api.clip.write(text), { silent: true })
    const changes = view.state.selection.ranges
      .filter((r) => !r.empty)
      .map((r) => ({ from: r.from, to: r.to, insert: '' }))
    if (changes.length > 0) view.dispatch({ changes, userEvent: 'delete.cut' })
    view.focus()
  }

  const handleContextPaste = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    void call(window.api.clip.read(), { silent: true }).then((text) => {
      if (!text || !viewRef.current) return
      const current = viewRef.current
      current.dispatch(current.state.replaceSelection(text))
      current.focus()
    })
  }

  const handleContextSelectAll = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
    view.focus()
  }

  const handleContextFindSelection = (): void => {
    setContextMenu(null)
    openFindBar(false)
  }

  const handleEditorContextMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const menuW = 200
    const menuH = 220
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8))
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8))
    setContextMenu({ x, y })
  }

  useEffect(() => {
    if (!contextMenu) return
    const close = (): void => setContextMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  return {
    contextMenu,
    setContextMenu,
    handleEditorContextMenu,
    handleContextCopy,
    handleContextCut,
    handleContextPaste,
    handleContextSelectAll,
    handleContextFindSelection
  }
}
