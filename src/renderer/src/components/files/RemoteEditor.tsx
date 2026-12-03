import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  FileText,
  Loader2,
  Replace,
  Save,
  Search,
  X
} from 'lucide-react'
import type { TextEncoding } from '@shared/types'
import {
  Annotation,
  Compartment,
  EditorState,
  RangeSetBuilder,
  type Extension
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab
} from '@codemirror/commands'
import { compileRules, matchRule, normalizeHighlight, stripAnsi } from '@/lib/highlight'
import { collectVisibleSearchHighlights, findLiteralMatches } from '@/lib/editorSearch'
import { useI18n } from '@/i18n'
import { isImeComposing } from '@/lib/ime'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { stepMatchIndex } from '@/lib/editorText'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { formatBytes } from '@/lib/utils'
import { call } from '@/lib/ipc'

/**
 * 远程文本编辑器（主工作区内的文件标签页，不是弹窗）。
 *
 * 性能约束：
 * - 文档只存在 CodeMirror 的 Text rope 里，React 不持有逐字符状态；
 * - 输入只更新光标/行数/脏标记，且用 rAF 合帧，避免每个按键重渲染外壳；
 * - 高亮只扫描 viewport，而不是打开时遍历 20MB 全文；
 * - 保存时才调用 doc.toString()，把 O(n) 的大字符串操作压到一次。
 */

const SEARCH_LIMIT = 5000
const REPLACE_LIMIT = 200_000
const LARGE_FILE_BYTES = 8 * 1024 * 1024
/**
 * 单行高亮最多看前 8K 字符。
 * 日志里偶尔会出现整份文件只有一行的极端情况；不截断的话，每次滚动都要对
 * 20MB 的 line.text 做一次 stripAnsi + 正则，viewport 高亮反而成了卡顿源。
 */
const HIGHLIGHT_LINE_MAX = 8192

/** 后台追加远端内容不是用户编辑：不计脏、不进撤销历史 */
const remoteAppend = Annotation.define<boolean>()

interface EditorMatch {
  start: number
  end: number
}

interface SearchWorkerResponse {
  id: number
  version: number
  positions: Int32Array
  truncated: boolean
}

function detectLineSeparator(text: string): '\n' | '\r\n' | undefined {
  let crlf = 0
  let lf = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++
    else lf++
  }
  if (crlf > 0 && lf === 0) return '\r\n'
  if (lf > 0 && crlf === 0) return '\n'
  // 混合换行：交给 CodeMirror 的默认解析（\n/\r\n/\r 全认），保存时统一成 \n
  return undefined
}

function logHighlightExtension(rules: ReturnType<typeof compileRules>['compiled']): Extension {
  if (rules.length === 0) return []

  const decorate = (view: EditorView): DecorationSet => {
    const builder = new RangeSetBuilder<Decoration>()
    const doc = view.state.doc
    for (const range of view.visibleRanges) {
      let pos = range.from
      while (pos <= range.to) {
        const line = doc.lineAt(pos)
        if (line.from > range.to) break
        const probe =
          line.text.length > HIGHLIGHT_LINE_MAX
            ? line.text.slice(0, HIGHLIGHT_LINE_MAX)
            : line.text
        const rule = matchRule(rules, stripAnsi(probe))
        if (rule) {
          const style: string[] = []
          if (rule.background) style.push(`background-color:${rule.background}`)
          if (rule.foreground) {
            style.push(`color:${rule.foreground}`)
            style.push(`box-shadow:inset 2px 0 0 ${rule.foreground}`)
          }
          builder.add(
            line.from,
            line.from,
            Decoration.line({
              attributes: style.length > 0 ? { style: style.join(';') } : undefined
            })
          )
        }
        if (line.to + 1 > range.to) break
        pos = line.to + 1
      }
    }
    return builder.finish()
  }

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = decorate(view)
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = decorate(update.view)
        }
      }
    },
    { decorations: (value) => value.decorations }
  )
}

const searchMatchMark = Decoration.mark({ class: 'cm-searchMatch' })
const activeSearchMatchMark = Decoration.mark({ class: 'cm-searchMatch cm-searchMatch-selected' })

/**
 * 视口级搜索命中高亮扩展。
 *
 * 与 logHighlightExtension 同口径：只在 visibleRanges 里挂 Decoration.mark，
 * 焦点停在搜索框或文档超过 5000+ 命中截断时，可视区命中与当前跳转项依然清晰可见。
 */
function searchHighlightExtension(
  query: string,
  caseSensitive: boolean,
  activeRange: EditorMatch | null
): Extension {
  if (!query) return []

  const decorate = (view: EditorView): DecorationSet => {
    const doc = view.state.doc
    const ranges = collectVisibleSearchHighlights(
      (from, to) => doc.sliceString(from, to),
      doc.length,
      view.visibleRanges,
      query,
      caseSensitive,
      activeRange
    )
    const builder = new RangeSetBuilder<Decoration>()
    for (const item of ranges) {
      builder.add(item.from, item.to, item.active ? activeSearchMatchMark : searchMatchMark)
    }
    return builder.finish()
  }

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = decorate(view)
      }

      update(update: ViewUpdate): void {
        if (update.docChanged || update.viewportChanged) {
          this.decorations = decorate(update.view)
        }
      }
    },
    { decorations: (value) => value.decorations }
  )
}

// 必须用双库共有的 --c-* 三通道变量与等宽字体兜底，避免同步到 TW3 发布库时 var(--color-*) / var(--font-mono) 失效
const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'rgb(var(--c-app))',
    color: 'rgb(var(--c-ink))'
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: "var(--font-mono, 'JetBrains Mono', 'Fira Code', Consolas, monospace)",
    fontSize: '12px',
    lineHeight: '20px'
  },
  '.cm-content': {
    padding: '10px 0',
    caretColor: 'rgb(var(--c-accent))'
  },
  '.cm-line': { padding: '0 12px 0 10px' },
  '.cm-gutters': {
    backgroundColor: 'rgb(var(--c-panel))',
    color: 'rgb(var(--c-ink-3))',
    borderRight: '1px solid rgb(var(--c-edge-soft))',
    minWidth: '48px'
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 10px' },
  '.cm-activeLine': { backgroundColor: 'rgb(var(--c-hover))' },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgb(var(--c-hover))',
    color: 'rgb(var(--c-ink-2))'
  },
  '.cm-selectionBackground, ::selection': { backgroundColor: 'rgb(var(--c-select))' },
  '.cm-searchMatch': {
    backgroundColor: 'rgb(var(--c-warning) / 0.28)',
    boxShadow: 'inset 0 0 0 1px rgb(var(--c-warning) / 0.45)',
    borderRadius: '2px'
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgb(var(--c-accent))',
    color: 'rgb(var(--c-on-accent))',
    boxShadow: 'none'
  },
  '.cm-cursor': { borderLeftColor: 'rgb(var(--c-accent))' }
})

export function RemoteEditor({
  path,
  content,
  encoding = 'utf-8',
  active,
  readMs = 0,
  size,
  received: initialReceived,
  loading: initialLoading,
  streamId,
  closeRequest,
  pendingOpenPath,
  onClose,
  onSave,
  onDirtyChange,
  onConfirmPendingOpen,
  onCancelPendingOpen
}: {
  path: string
  content: string
  encoding?: TextEncoding
  active: boolean
  readMs?: number
  size: number
  received: number
  loading: boolean
  streamId: string | null
  closeRequest: number
  pendingOpenPath?: string | null
  onClose: () => void
  onSave: (content: string, close?: boolean) => Promise<boolean> | void
  onDirtyChange: (dirty: boolean) => void
  onConfirmPendingOpen: () => void
  onCancelPendingOpen: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const initialContentRef = useRef(content)
  /*
   * 大文件扫描只做一次。写成 useRef(detectLineSeparator(content)) 会让
   * 20MB 的换行统计在每次光标/搜索/脏状态更新时都重跑一遍，直接毁掉输入延迟。
   */
  const [initialLineSeparator] = useState(() => detectLineSeparator(content))
  const initialBytes = size
  const rulesCompartmentRef = useRef(new Compartment())
  const searchCompartmentRef = useRef(new Compartment())
  const rulesRef = useRef<ReturnType<typeof compileRules>['compiled']>([])
  const onSaveRef = useRef(onSave)
  const onCloseRef = useRef(onClose)
  const onDirtyChangeRef = useRef(onDirtyChange)
  const tRef = useRef(t)
  const saveRef = useRef<(closeAfter: boolean) => Promise<boolean>>(() =>
    Promise.resolve(false)
  )
  const requestCloseRef = useRef<() => void>(() => undefined)
  const openFindBarRef = useRef<(withReplace: boolean) => void>(() => undefined)
  const scheduleSearchRef = useRef<(delay?: number) => void>(() => undefined)
  const queryRef = useRef('')
  const caseSensitiveRef = useRef(false)
  const findOpenRef = useRef(false)
  const dirtyRef = useRef(false)
  const savingRef = useRef(false)
  const loadingRef = useRef(initialLoading)
  const loadErrorRef = useRef(false)
  const lastCloseRequestRef = useRef(closeRequest)
  const searchWorkerRef = useRef<Worker | null>(null)
  const searchReqIdRef = useRef(0)
  const searchVersionRef = useRef(0)
  const searchSentVersionRef = useRef(-1)
  /*
   * 原生查找的主进程缓存键：同一文件标签固定不变，切文件重新挂载时换新键。
   * 渲染层只在这个 ref 的版次变化时把整份文档送过 IPC。
   */
  const nativeDocKeyRef = useRef<string>(
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${path}:${Math.random().toString(36).slice(2)}`
  )
  const nativeSearchAvailableRef = useRef<boolean | null>(null)
  const nativeSentVersionRef = useRef(-1)

  const [ready, setReady] = useState(false)
  const [buildMs, setBuildMs] = useState(0)
  const [loading, setLoading] = useState(initialLoading)
  const [received, setReceived] = useState(initialReceived)
  const [streamPerf, setStreamPerf] = useState({ readMs: 0, appendMs: 0 })
  const [loadError, setLoadError] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [cursor, setCursor] = useState<{ line: number; col: number }>({ line: 1, col: 1 })
  const [lineCount, setLineCount] = useState(1)
  const [findOpen, setFindOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [matches, setMatches] = useState<EditorMatch[]>([])
  const [totalMatches, setTotalMatches] = useState(0)
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [searching, setSearching] = useState(false)
  const [activeMatch, setActiveMatch] = useState(-1)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const outputHighlight = useSettingsStore((s) => s.settings.outputHighlight)
  const rules = useMemo(() => {
    const prefs = normalizeHighlight(outputHighlight)
    return prefs.enabled ? compileRules(prefs.rules).compiled : []
  }, [outputHighlight])
  rulesRef.current = rules
  onSaveRef.current = onSave
  onCloseRef.current = onClose
  onDirtyChangeRef.current = onDirtyChange
  tRef.current = t
  queryRef.current = query
  caseSensitiveRef.current = caseSensitive
  findOpenRef.current = findOpen
  loadingRef.current = loading
  loadErrorRef.current = loadError

  const isLarge = initialBytes >= LARGE_FILE_BYTES

  const applySearchResult = (positions: ArrayLike<number>, truncated: boolean): void => {
    const next: EditorMatch[] = []
    for (let i = 0; i + 1 < positions.length; i += 2) {
      next.push({ start: positions[i], end: positions[i + 1] })
    }
    setMatches(next)
    setTotalMatches(next.length)
    setSearchTruncated(truncated)
    setSearching(false)
    setActiveMatch((prev) => (prev >= next.length ? -1 : prev))
  }

  const fallbackSearch = (): void => {
    const view = viewRef.current
    const query = queryRef.current
    if (!view || !query || !findOpenRef.current) {
      setMatches([])
      setTotalMatches(0)
      setSearchTruncated(false)
      setSearching(false)
      setActiveMatch(-1)
      return
    }
    const result = findLiteralMatches(
      view.state.doc.toString(),
      query,
      caseSensitiveRef.current,
      SEARCH_LIMIT
    )
    applySearchResult(result.positions, result.truncated)
  }

  const ensureSearchWorker = (): Worker => {
    const existing = searchWorkerRef.current
    if (existing) return existing
    const worker = new Worker(new URL('../../workers/editorSearch.worker.ts', import.meta.url), {
      type: 'module'
    })
    worker.onmessage = (event: MessageEvent<SearchWorkerResponse>): void => {
      const data = event.data
      if (data.id !== searchReqIdRef.current || data.version !== searchVersionRef.current) return
      applySearchResult(data.positions, data.truncated)
    }
    worker.onerror = (): void => {
      worker.terminate()
      if (searchWorkerRef.current === worker) searchWorkerRef.current = null
      fallbackSearch()
    }
    searchWorkerRef.current = worker
    return worker
  }

  const postToWorker = (id: number, version: number, text: string | null): void => {
    try {
      ensureSearchWorker().postMessage({
        id,
        version,
        text,
        query: queryRef.current,
        caseSensitive: caseSensitiveRef.current,
        limit: SEARCH_LIMIT
      })
    } catch {
      fallbackSearch()
    }
  }

  const runSearch = (): void => {
    const view = viewRef.current
    if (!view || !findOpenRef.current || !queryRef.current) {
      setMatches([])
      setTotalMatches(0)
      setSearchTruncated(false)
      setSearching(false)
      setActiveMatch(-1)
      return
    }
    // 载入中的文档每来一块就变一次；等完整后再扫，避免把 20 次全量查找都跑一遍
    if (loadingRef.current) {
      setSearching(true)
      return
    }
    setSearching(true)
    const id = ++searchReqIdRef.current
    const version = searchVersionRef.current
    const sendText = searchSentVersionRef.current !== version
    if (sendText) searchSentVersionRef.current = version

    /*
     * 大文档优先走主进程原生索引。第一次调用如果 native 不可用，主进程会
     * 明确回 supported=false，这一次之后固定回退 Web Worker，避免每次查找
     * 都白跑一趟 IPC。小文档继续用 worker，省掉跨进程拷贝。
     */
    if (initialBytes >= LARGE_FILE_BYTES && nativeSearchAvailableRef.current !== false) {
      const text =
        nativeSentVersionRef.current !== version ? view.state.doc.toString() : null
      if (text !== null) nativeSentVersionRef.current = version
      void (async () => {
        const current = (): boolean =>
          id === searchReqIdRef.current && version === searchVersionRef.current
        let result = await call(
          window.api.editor.searchNative(
            nativeDocKeyRef.current,
            text,
            queryRef.current,
            caseSensitiveRef.current,
            SEARCH_LIMIT
          ),
          { silent: true }
        )
        if (!current()) return
        if (result?.supported) {
          nativeSearchAvailableRef.current = true
          if (!result.cached && text === null) {
            const full = view.state.doc.toString()
            nativeSentVersionRef.current = version
            result = await call(
              window.api.editor.searchNative(
                nativeDocKeyRef.current,
                full,
                queryRef.current,
                caseSensitiveRef.current,
                SEARCH_LIMIT
              ),
              { silent: true }
            )
            if (!current()) return
          }
          if (result?.supported && result.cached) {
            applySearchResult(result.positions, result.truncated)
            return
          }
        } else {
          nativeSearchAvailableRef.current = false
        }
        // 原生不可用/缓存异常：把当前完整文档交给 worker，之后不再尝试原生
        searchSentVersionRef.current = version
        postToWorker(id, version, view.state.doc.toString())
      })()
      return
    }

    postToWorker(id, version, sendText ? view.state.doc.toString() : null)
  }

  const scheduleSearch = (delay = 140): void => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    searchTimerRef.current = setTimeout(runSearch, delay)
  }
  scheduleSearchRef.current = scheduleSearch

  const focusMatch = (index: number, list = matches, stealFocus = false): void => {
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

  const requestClose = (): void => {
    if (savingRef.current) return
    if (dirtyRef.current) {
      setConfirmClose(true)
      return
    }
    onCloseRef.current()
  }
  requestCloseRef.current = requestClose

  const doSave = async (closeAfter: boolean): Promise<boolean> => {
    const view = viewRef.current
    if (!view || savingRef.current) return false
    if (loadingRef.current || loadErrorRef.current) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tRef.current(
          loadErrorRef.current ? 'editor.partialReadonly' : 'editor.waitLoad'
        )
      })
      return false
    }
    savingRef.current = true
    setSaving(true)
    setConfirmClose(false)
    try {
      const ok = await onSaveRef.current(view.state.doc.toString(), closeAfter)
      if (ok === false) return false
      dirtyRef.current = false
      setDirty(false)
      onDirtyChangeRef.current(false)
      if (!closeAfter) {
        setJustSaved(true)
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setJustSaved(false), 2000)
      }
      return true
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  saveRef.current = doSave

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
        if (!remote && !dirtyRef.current) {
          dirtyRef.current = true
          setDirty(true)
          onDirtyChangeRef.current(true)
        }
        queueLineCount()
        if (!remote && findOpenRef.current) scheduleSearchRef.current(160)
      }
      if (!remote && (update.selectionSet || update.docChanged)) queueCursor()
    })

    const customKeys = [
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          void saveRef.current(false)
          return true
        }
      },
      {
        key: 'Mod-f',
        preventDefault: true,
        run: () => {
          openFindBarRef.current(false)
          return true
        }
      },
      {
        key: 'Mod-h',
        preventDefault: true,
        run: () => {
          openFindBarRef.current(true)
          return true
        }
      }
    ]

    const build = (): void => {
      if (destroyed || !host) return
      const started = performance.now()
      const state = EditorState.create({
        doc: initialContentRef.current,
        extensions: [
          ...(initialLineSeparator ? [EditorState.lineSeparator.of(initialLineSeparator)] : []),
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
          EditorView.contentAttributes.of({
            spellcheck: 'false',
            autocorrect: 'off',
            autocapitalize: 'off',
            'aria-label': path
          }),
          rulesCompartmentRef.current.of(logHighlightExtension(rulesRef.current)),
          searchCompartmentRef.current.of([])
        ]
      })
      const view = new EditorView({ state, parent: host })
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
  }, [rules])

  const activeMatchRange =
    findOpen && activeMatch >= 0 && activeMatch < matches.length ? matches[activeMatch] : null
  const activeMatchStart = activeMatchRange?.start ?? -1
  const activeMatchEnd = activeMatchRange?.end ?? -1

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const activeRange =
      activeMatchStart >= 0 && activeMatchEnd > activeMatchStart
        ? { start: activeMatchStart, end: activeMatchEnd }
        : null
    view.dispatch({
      effects: searchCompartmentRef.current.reconfigure(
        searchHighlightExtension(findOpen ? query : '', caseSensitive, activeRange)
      )
    })
  }, [ready, findOpen, query, caseSensitive, activeMatchStart, activeMatchEnd])

  /*
   * 后台流式拉取剩余内容。
   *
   * 串行申请下一块，主进程按需读 SFTP —— 天然形成背压，不会一次性把 20MB
   * 塞进渲染进程。第 1 块之外的所有内容都不触发脏标记/撤销历史。
   */
  useEffect(() => {
    if (!streamId || !ready) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let readMs = 0
    let appendMs = 0
    const pause = (): Promise<void> =>
      new Promise((resolve) => {
        timer = setTimeout(resolve, 40)
      })

    const pull = async (): Promise<void> => {
      while (!cancelled) {
        const readStarted = performance.now()
        const chunk = await call(window.api.sftp.readTextChunk(streamId), {
          silent: true
        })
        const readDone = performance.now()
        if (cancelled) return
        if (!chunk) {
          loadingRef.current = false
          loadErrorRef.current = true
          setLoading(false)
          setLoadError(true)
          useToastStore.getState().push({
            kind: 'error',
            title: tRef.current('editor.loadError')
          })
          return
        }
        const view = viewRef.current
        if (!view) return
        // 用户正在输入法组词时先让路，避免远端追加事务打断组合串
        while (view.composing && !cancelled) await pause()
        if (cancelled) return
        if (chunk.content) {
          view.dispatch({
            changes: { from: view.state.doc.length, insert: chunk.content },
            annotations: remoteAppend.of(true)
          })
        }
        const appendDone = performance.now()
        readMs += readDone - readStarted
        appendMs += appendDone - readDone
        setReceived(chunk.received)
        if (chunk.done) {
          /*
           * 最后一次 dispatch 的 lineCount 原本要等 rAF 才更新，而 loading=0
           * 会立刻触发渲染 —— 测试和用户都会先看到少一行的旧值。收尾时同步算一次。
           */
          setLineCount(view.state.doc.lines)
          loadingRef.current = false
          setLoading(false)
          setReceived(initialBytes)
          setStreamPerf({ readMs: Math.round(readMs), appendMs: Math.round(appendMs) })
          return
        }
      }
    }

    void pull()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      void call(window.api.sftp.cancelReadText(streamId), { silent: true })
    }
  }, [streamId, ready, initialBytes])

  useEffect(() => {
    if (!findOpen) {
      setMatches([])
      setTotalMatches(0)
      setSearchTruncated(false)
      setActiveMatch(-1)
      return
    }
    scheduleSearchRef.current(120)
  }, [findOpen, query, caseSensitive])

  useEffect(() => {
    // 载入完成：之前被挡住的查找现在补跑一次
    if (!loading && findOpen) scheduleSearchRef.current(0)
  }, [loading, findOpen])

  useEffect(() => {
    if (!active || !ready) return
    const raf = requestAnimationFrame(() => {
      const view = viewRef.current
      if (!view) return
      view.requestMeasure()
      view.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [active, ready])

  useEffect(() => {
    if (closeRequest === lastCloseRequestRef.current) return
    lastCloseRequestRef.current = closeRequest
    requestCloseRef.current()
  }, [closeRequest])

  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isImeComposing(e) || e.keyCode === 229) return
      const mod = e.ctrlKey || e.metaKey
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
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active])

  useOverlayEscape(active && (findOpen || confirmClose), () => {
    if (confirmClose) {
      setConfirmClose(false)
      return
    }
    if (findOpen) closeFind()
  })

  useEffect(() => {
    const nativeDocKey = nativeDocKeyRef.current
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      searchWorkerRef.current?.terminate()
      searchWorkerRef.current = null
      // 关闭编辑器立刻归还 Rust 堆上的索引，不等 V8 GC。
      void call(window.api.editor.evict(nativeDocKey), { silent: true })
    }
  }, [])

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

  return (
    <div
      data-editor-pane=""
      data-editor-bytes={String(initialBytes)}
      data-editor-lines={String(lineCount)}
      data-editor-dirty={dirty ? '1' : '0'}
      data-editor-active={active ? '1' : '0'}
      data-editor-pending={pendingOpenPath ? '1' : '0'}
      data-editor-read-ms={String(readMs)}
      data-editor-build-ms={String(buildMs)}
      data-editor-loading={loading ? '1' : '0'}
      data-editor-received={String(received)}
      data-editor-load-error={loadError ? '1' : '0'}
      data-editor-stream-read-ms={String(streamPerf.readMs)}
      data-editor-stream-append-ms={String(streamPerf.appendMs)}
      className="flex h-full min-h-0 flex-col bg-app"
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <FileText size={13} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink" title={path}>
          {path}
        </span>
        {isLarge && (
          <span className="shrink-0 rounded border border-edge bg-app px-1.5 py-0.5 text-3xs text-ink-3">
            {t('editor.largeFile')}
          </span>
        )}
        <span
          className="shrink-0 rounded border border-edge bg-app px-1.5 py-0.5 font-mono text-3xs uppercase text-ink-3"
          title={t('editor.encoding')}
        >
          {encoding}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            className={`btn-icon h-6 w-6 ${findOpen ? 'bg-active text-ink' : ''}`}
            title={`${t('editor.find')} (Ctrl+F)`}
            onClick={() => (findOpen ? closeFind() : openFindBar(false))}
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className={`btn-icon h-6 w-6 ${findOpen && replaceOpen ? 'bg-active text-ink' : ''}`}
            title={`${t('editor.replaceOne')} (Ctrl+H)`}
            onClick={() => openFindBar(true)}
          >
            <Replace size={13} />
          </button>
          <button
            type="button"
            className="btn-icon h-6 w-6"
            title={t('editor.close')}
            onClick={requestClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {(loading || loadError) && (
        <div
          data-editor-load-banner=""
          className="flex h-7 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3 text-2xs text-ink-3"
        >
          {loading ? (
            <Loader2 size={12} className="shrink-0 animate-spin text-accent" />
          ) : (
            <AlertTriangle size={12} className="shrink-0 text-warning" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {loading
              ? t('editor.loadingProgress', {
                  loaded: formatBytes(received),
                  total: formatBytes(initialBytes)
                })
              : t('editor.loadError')}
          </span>
          {loading && (
            <span className="h-1 w-28 shrink-0 overflow-hidden rounded-full bg-edge">
              <span
                className="block h-full bg-accent"
                style={{
                  width: `${initialBytes > 0 ? Math.min(100, Math.round((received / initialBytes) * 100)) : 0}%`
                }}
              />
            </span>
          )}
        </div>
      )}

      {pendingOpenPath && (
        <div
          data-editor-pending-bar=""
          className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
        >
          <span className="flex min-w-0 items-center gap-1.5 text-ink">
            <AlertTriangle size={13} className="shrink-0 text-warning" />
            <span className="min-w-0 truncate" title={pendingOpenPath}>
              {t('editor.pendingOpen', { path: pendingOpenPath })}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={onCancelPendingOpen}
            >
              {t('editor.keepEditing')}
            </button>
            <button
              type="button"
              className="btn h-6 px-2 text-2xs text-danger"
              onClick={onConfirmPendingOpen}
            >
              {t('editor.discardOpen')}
            </button>
            <button
              type="button"
              className="btn btn-primary h-6 px-2 text-2xs"
              disabled={saving}
              onClick={() => {
                void doSave(false).then((ok) => {
                  if (ok) onConfirmPendingOpen()
                })
              }}
            >
              {t('editor.saveAndOpen')}
            </button>
          </div>
        </div>
      )}

      {findOpen && (
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-edge bg-panel px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <Search size={12} className="shrink-0 text-ink-3" />
            <input
              data-editor-find-input=""
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setActiveMatch(-1)
              }}
              onKeyDown={handleFindInputKeyDown}
              placeholder={t('editor.findPlaceholder')}
              className="input h-6 flex-1 font-mono text-2xs"
            />
            <button
              type="button"
              className={`btn h-6 px-1.5 font-mono text-2xs ${caseSensitive ? 'btn-primary' : ''}`}
              title={t('editor.caseSensitive')}
              onClick={() => {
                setCaseSensitive((value) => !value)
                setActiveMatch(-1)
              }}
            >
              Aa
            </button>
            <span
              data-editor-find-status=""
              className="min-w-14 text-center font-mono text-2xs text-ink-3"
            >
              {searching
                ? t('editor.searching')
                : query
                  ? matches.length > 0
                    ? t('editor.matchOf', {
                        current: displayMatchIdx || 1,
                        total: totalMatches
                      }) + (searchTruncated ? '+' : '')
                    : t('editor.noMatch')
                  : ''}
            </span>
            <button
              type="button"
              className="btn-icon h-6 w-6"
              data-editor-find-prev=""
              disabled={matches.length === 0}
              title={t('editor.prevMatch')}
              onClick={() => jumpMatch('prev')}
            >
              <ChevronUp size={13} />
            </button>
            <button
              type="button"
              className="btn-icon h-6 w-6"
              data-editor-find-next=""
              disabled={matches.length === 0}
              title={t('editor.nextMatch')}
              onClick={() => jumpMatch('next')}
            >
              <ChevronDown size={13} />
            </button>
            <button
              type="button"
              className="btn-icon h-6 w-6"
              title={t('editor.closeFind')}
              onClick={closeFind}
            >
              <X size={13} />
            </button>
          </div>
          {replaceOpen && (
            <div className="flex items-center gap-1.5">
              <Replace size={12} className="shrink-0 text-ink-3" />
              <input
                value={replacement}
                onChange={(e) => setReplacement(e.target.value)}
                onKeyDown={handleReplaceInputKeyDown}
                placeholder={t('editor.replacePlaceholder')}
                className="input h-6 flex-1 font-mono text-2xs"
              />
              <button
                type="button"
                className="btn h-6 px-2 text-2xs"
                disabled={matches.length === 0}
                onClick={handleReplaceOne}
              >
                {t('editor.replaceOne')}
              </button>
              <button
                type="button"
                className="btn h-6 px-2 text-2xs"
                disabled={matches.length === 0}
                onClick={handleReplaceAll}
              >
                {t('editor.replaceAll')}
              </button>
            </div>
          )}
        </div>
      )}

      {confirmClose && (
        <div
          data-editor-close-confirm=""
          className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
        >
          <span className="flex items-center gap-1.5 text-ink">
            <AlertTriangle size={13} className="shrink-0 text-warning" />
            {t('editor.dirtyPrompt')}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() => setConfirmClose(false)}
            >
              {t('editor.keepEditing')}
            </button>
            <button
              type="button"
              data-editor-discard-close=""
              className="btn h-6 px-2 text-2xs text-danger"
              onClick={onClose}
            >
              {t('editor.discardClose')}
            </button>
            <button
              type="button"
              className="btn btn-primary h-6 px-2 text-2xs"
              disabled={saving}
              onClick={() => void doSave(true)}
            >
              {t('editor.saveAndClose')}
            </button>
          </div>
        </div>
      )}

      <div className="relative min-h-0 flex-1">
        <div ref={hostRef} data-editor-host="" className="h-full w-full overflow-hidden" />
        {!ready && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 bg-app text-xs text-ink-3">
            <Loader2 size={14} className="animate-spin" />
            {t('editor.loading')}
          </div>
        )}
      </div>

      <div className="flex h-8 shrink-0 items-center gap-2.5 border-t border-edge-soft bg-panel px-3 text-2xs text-ink-3">
        <span className="font-mono">
          {t('editor.lineCol', { line: cursor.line, col: cursor.col })}
        </span>
        <span className="font-mono">{t('editor.linesTotal', { count: lineCount })}</span>
        <span className="font-mono text-ink-3">
          {loading
            ? `${formatBytes(received)} / ${formatBytes(initialBytes)}`
            : formatBytes(initialBytes)}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {t('files.ui.editor.bakPrefix')}
          <span className="font-mono">.bak</span>
        </span>
        {dirty && <span className="shrink-0 text-warning">{t('files.ui.editor.unsaved')}</span>}
        {!dirty && justSaved && <span className="shrink-0 text-success">{t('editor.saved')}</span>}
        <button type="button" className="btn h-6 px-2 text-2xs" disabled={saving} onClick={requestClose}>
          {t('editor.close')}
        </button>
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          disabled={saving || loading || loadError || !dirty}
          title={loading || loadError ? t('editor.waitLoad') : 'Ctrl+S'}
          onClick={() => void doSave(false)}
        >
          {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
          {saving ? t('editor.saving') : t('editor.save')}
        </button>
        <button
          type="button"
          className="btn btn-primary h-6 px-2 text-2xs"
          disabled={saving || loading || loadError}
          title={loading || loadError ? t('editor.waitLoad') : undefined}
          onClick={() => void doSave(true)}
        >
          <Save size={12} />
          {t('editor.saveAndClose')}
        </button>
      </div>
    </div>
  )
}
