import type * as React from 'react'
import { useRef } from 'react'
import { EditorView } from '@codemirror/view'
import { findLiteralMatches } from '@/lib/editorSearch'
import { stepMatchIndex } from '@/lib/editorText'
import { isImeComposing } from '@/lib/ime'
import { useToastStore } from '@/stores/toastStore'
import { REPLACE_LIMIT } from './editorCore'
import type { EditorSearchState } from './useEditorSearch'
import type { EditorMatch, MutRef, Translate } from './types'

export interface FindReplaceActions {
  openFindBarRef: MutRef<(withReplace: boolean) => void>
  jumpMatchRef: MutRef<(direction: 'next' | 'prev', stealFocus?: boolean) => void>
  openFindBar: (withReplace: boolean) => void
  closeFind: () => void
  jumpMatch: (direction: 'next' | 'prev', stealFocus?: boolean) => void
  handleReplaceOne: () => void
  handleReplaceAll: () => void
  handleFindInputKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void
  handleReplaceInputKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => void
  displayMatchIdx: number
}

/** 查找条交互：命中跳转、打开/关闭、单个/全部替换与输入框回车语义 */
export function useFindReplace({
  viewRef,
  search,
  t
}: {
  viewRef: MutRef<EditorView | null>
  search: EditorSearchState
  t: Translate
}): FindReplaceActions {
  const {
    queryRef,
    caseSensitiveRef,
    scheduleSearchRef,
    setFindOpen,
    setReplaceOpen,
    setQuery,
    replacement,
    matches,
    activeMatch,
    setActiveMatch
  } = search
  const openFindBarRef = useRef<(withReplace: boolean) => void>(() => undefined)
  const jumpMatchRef = useRef<(direction: 'next' | 'prev', stealFocus?: boolean) => void>(
    () => undefined
  )

  const focusMatch = (index: number, list: EditorMatch[] = matches, stealFocus = false): void => {
    const view = viewRef.current
    const target = list[index]
    if (!view || !target) return
    setActiveMatch(index)
    view.dispatch({
      selection: { anchor: target.start, head: target.end },
      effects: EditorView.scrollIntoView(target.start, { y: 'center' })
    })
    if (stealFocus) view.focus()
  }

  const jumpMatch = (direction: 'next' | 'prev', stealFocus = false): void => {
    const view = viewRef.current
    if (!view || matches.length === 0) return
    let index: number
    if (activeMatch >= 0 && activeMatch < matches.length) {
      index =
        direction === 'next'
          ? (activeMatch + 1) % matches.length
          : (activeMatch - 1 + matches.length) % matches.length
    } else {
      index = stepMatchIndex(matches, view.state.selection.main.head, direction)
    }
    if (index >= 0) focusMatch(index, matches, stealFocus)
  }

  const openFindBar = (withReplace: boolean): void => {
    setFindOpen(true)
    if (withReplace) setReplaceOpen(true)
    const view = viewRef.current
    const selection = view?.state.selection.main
    if (view && selection && !selection.empty) {
      const selected = view.state.sliceDoc(selection.from, selection.to)
      if (!selected.includes('\n') && selected.length <= 120) setQuery(selected)
    }
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('[data-editor-find-input]')
      input?.focus()
      input?.select()
    })
  }
  openFindBarRef.current = openFindBar
  jumpMatchRef.current = jumpMatch

  const handleReplaceOne = (): void => {
    const view = viewRef.current
    if (!view || matches.length === 0) return
    let index = activeMatch
    if (index < 0 || index >= matches.length) {
      index = stepMatchIndex(matches, view.state.selection.main.from, 'next')
    }
    const target = matches[index]
    if (!target) return
    const caret = target.start + replacement.length
    view.dispatch({
      changes: { from: target.start, to: target.end, insert: replacement },
      selection: { anchor: caret }
    })
    view.focus()
    scheduleSearchRef.current(0)
  }

  const handleReplaceAll = (): void => {
    const view = viewRef.current
    if (!view || !queryRef.current) return
    const result = findLiteralMatches(
      view.state.doc.toString(),
      queryRef.current,
      caseSensitiveRef.current,
      REPLACE_LIMIT
    )
    if (result.positions.length === 0) return
    const changes: { from: number; to: number; insert: string }[] = []
    for (let i = 0; i + 1 < result.positions.length; i += 2) {
      changes.push({
        from: result.positions[i],
        to: result.positions[i + 1],
        insert: replacement
      })
    }
    view.dispatch({
      changes
    })
    view.focus()
    setActiveMatch(-1)
    if (result.truncated) {
      useToastStore.getState().push({
        kind: 'warning',
        title: t('editor.replaceLimit', { count: REPLACE_LIMIT })
      })
    }
    scheduleSearchRef.current(0)
  }

  const closeFind = (): void => {
    setFindOpen(false)
    viewRef.current?.focus()
  }

  const displayMatchIdx =
    matches.length === 0
      ? 0
      : activeMatch >= 0 && activeMatch < matches.length
        ? activeMatch + 1
        : 0

  const handleFindInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      jumpMatch(e.shiftKey ? 'prev' : 'next', false)
    }
  }

  const handleReplaceInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      handleReplaceOne()
    }
  }

  return {
    openFindBarRef,
    jumpMatchRef,
    openFindBar,
    closeFind,
    jumpMatch,
    handleReplaceOne,
    handleReplaceAll,
    handleFindInputKeyDown,
    handleReplaceInputKeyDown,
    displayMatchIdx
  }
}
