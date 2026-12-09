import { useEffect, useMemo, useRef, useState } from 'react'
import { Compartment, EditorState, type Text } from '@codemirror/state'
import {
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers
} from '@codemirror/view'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { compileRules, normalizeHighlight } from '@/lib/highlight'
import { EDITOR_FONT_DEFAULT, summarizeSelection, type SelectionSummary } from '@/lib/editorText'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSftpStore } from '@/stores/sftpStore'
import { remoteAppend } from './editorCore'
import { createEditorKeymap, type EditorKeymapRefs } from './editorKeymap'
import { editorFontTheme, editorTheme } from './editorTheme'
import { configHighlightExtension } from './configHighlight'
import { horizontalExtentExtension } from './horizontalExtent'
import { logHighlightExtension, type CompiledHighlightRules } from './logHighlight'
import { bracketMatchExtension, selectionMatchExtension } from './searchDecorations'
import type { CursorPos, MutRef, SetState } from './types'

interface EditorViewOptions {
  content: string
  path: string
  initialBytes: number
  initialLineSeparator: '\n' | '\r\n' | undefined
  ready: boolean
  wordWrap: boolean
  fontSize: number
  viewRef: MutRef<EditorView | null>
  savedDocRef: MutRef<Text | null>
  dirtyRef: MutRef<boolean>
  onDirtyChangeRef: MutRef<(dirty: boolean) => void>
  searchCompartmentRef: MutRef<Compartment>
  searchVersionRef: MutRef<number>
  findOpenRef: MutRef<boolean>
  scheduleSearchRef: MutRef<(delay?: number) => void>
  keymapRefs: EditorKeymapRefs
  setDirty: SetState<boolean>
  setReady: SetState<boolean>
  setLineCount: SetState<number>
  setCursor: SetState<CursorPos>
  setSelectionSummary: SetState<SelectionSummary>
}

/**
 * CodeMirror 视图生命周期：挂载时一次性建 EditorState/EditorView，
 * 之后只经 Compartment 热切换日志高亮、自动换行与字号，不重建文档。
 */
export function useEditorView({
  content,
  path,
  initialBytes,
  initialLineSeparator,
  ready,
  wordWrap,
  fontSize,
  viewRef,
  savedDocRef,
  dirtyRef,
  onDirtyChangeRef,
  searchCompartmentRef,
  searchVersionRef,
  findOpenRef,
  scheduleSearchRef,
  keymapRefs,
  setDirty,
  setReady,
  setLineCount,
  setCursor,
  setSelectionSummary
}: EditorViewOptions): { hostRef: MutRef<HTMLDivElement | null>; buildMs: number } {
  const hostRef = useRef<HTMLDivElement>(null)
  const initialContentRef = useRef(content)
  const rulesCompartmentRef = useRef(new Compartment())
  const wrapCompartmentRef = useRef(new Compartment())
  const fontCompartmentRef = useRef(new Compartment())
  const rulesRef = useRef<CompiledHighlightRules>([])
  const [buildMs, setBuildMs] = useState(0)

  const outputHighlight = useSettingsStore((s) => s.settings.outputHighlight)
  const rules = useMemo(() => {
    const prefs = normalizeHighlight(outputHighlight)
    return prefs.enabled ? compileRules(prefs.rules).compiled : []
  }, [outputHighlight])
  rulesRef.current = rules

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let destroyed = false
    let resizeObserver: ResizeObserver | undefined
    let raf = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let cursorRaf = 0
    let lineRaf = 0

    const queueCursor = (): void => {
      if (cursorRaf) return
      cursorRaf = requestAnimationFrame(() => {
        cursorRaf = 0
        const view = viewRef.current
        if (!view) return
        const head = view.state.selection.main.head
        const line = view.state.doc.lineAt(head)
        const next = { line: line.number, col: head - line.from + 1 }
        setCursor((prev) =>
          prev.line === next.line && prev.col === next.col ? prev : next
        )
        const nextSel = summarizeSelection(view.state.selection.ranges, (pos) =>
          view.state.doc.lineAt(pos).number
        )
        setSelectionSummary((prev) =>
          prev.chars === nextSel.chars &&
          prev.lines === nextSel.lines &&
          prev.cursors === nextSel.cursors
            ? prev
            : nextSel
        )
      })
    }

    const queueLineCount = (): void => {
      if (lineRaf) return
      lineRaf = requestAnimationFrame(() => {
        lineRaf = 0
        const view = viewRef.current
        if (view) setLineCount(view.state.doc.lines)
      })
    }

    const updateListener = EditorView.updateListener.of((update) => {
      const remote = update.transactions.some(
        (tr) => tr.annotation(remoteAppend) === true
      )
      if (update.docChanged) {
        searchVersionRef.current++
        if (!remote) {
          // 记录一次真实用户编辑：Store 用它区分「读取/保存开始后是否又改过」
          useSftpStore.getState().noteEditorEdit()
          const nextDirty = !savedDocRef.current?.eq(update.state.doc)
          if (nextDirty !== dirtyRef.current) {
            dirtyRef.current = nextDirty
            setDirty(nextDirty)
            onDirtyChangeRef.current(nextDirty)
          }
        }
        queueLineCount()
        if (!remote && findOpenRef.current) scheduleSearchRef.current(160)
      }
      if (!remote && (update.selectionSet || update.docChanged)) queueCursor()
    })

    // keymapRefs 里全是稳定的 ref 对象，挂载时取一次即可读到最新回调
    const customKeys = createEditorKeymap(keymapRefs)

    const build = (): void => {
      if (destroyed || !host) return
      const started = performance.now()
      const state = EditorState.create({
        doc: initialContentRef.current,
        extensions: [
          ...(initialLineSeparator ? [EditorState.lineSeparator.of(initialLineSeparator)] : []),
          EditorState.allowMultipleSelections.of(true),
          EditorState.tabSize.of(2),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          highlightSpecialChars(),
          drawSelection(),
          history(),
          keymap.of([...customKeys, ...defaultKeymap, ...historyKeymap, indentWithTab]),
          updateListener,
          editorTheme,
          horizontalExtentExtension(),
          selectionMatchExtension(),
          bracketMatchExtension(),
          EditorView.contentAttributes.of({
            spellcheck: 'false',
            autocorrect: 'off',
            autocapitalize: 'off',
            'aria-label': path
          }),
          configHighlightExtension(path, initialBytes),
          rulesCompartmentRef.current.of(logHighlightExtension(rulesRef.current)),
          searchCompartmentRef.current.of([]),
          wrapCompartmentRef.current.of([]),
          fontCompartmentRef.current.of(editorFontTheme(EDITOR_FONT_DEFAULT))
        ]
      })
      const view = new EditorView({ state, parent: host })
      savedDocRef.current = state.doc
      viewRef.current = view
      host.dataset.buildMs = String(Math.round(performance.now() - started))
      setBuildMs(Math.round(performance.now() - started))
      setLineCount(state.doc.lines)
      setReady(true)
      const head = state.selection.main.head
      const line = state.doc.lineAt(head)
      setCursor({ line: line.number, col: head - line.from + 1 })
      resizeObserver = new ResizeObserver(() => view.requestMeasure())
      resizeObserver.observe(host)
      requestAnimationFrame(() => {
        if (!destroyed) view.focus()
      })
    }

    raf = requestAnimationFrame(() => {
      timer = setTimeout(build, 0)
    })

    return () => {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      if (timer) clearTimeout(timer)
      if (cursorRaf) cancelAnimationFrame(cursorRaf)
      if (lineRaf) cancelAnimationFrame(lineRaf)
      resizeObserver?.disconnect()
      viewRef.current?.destroy()
      viewRef.current = null
    }
    // 组件按 sessionId:path 重新挂载；文档只在挂载时交给 CodeMirror。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: rulesCompartmentRef.current.reconfigure(logHighlightExtension(rules))
    })
  }, [viewRef, rules])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : [])
    })
  }, [viewRef, ready, wordWrap])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: fontCompartmentRef.current.reconfigure(editorFontTheme(fontSize))
    })
  }, [viewRef, ready, fontSize])

  return { hostRef, buildMs }
}
