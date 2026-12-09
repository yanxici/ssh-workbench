import { useEffect, useRef, useState } from 'react'
import { Compartment } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'
import { findLiteralMatches } from '@/lib/editorSearch'
import { call } from '@/lib/ipc'
import { LARGE_FILE_BYTES, SEARCH_LIMIT } from './editorCore'
import { searchHighlightExtension } from './searchDecorations'
import type { EditorMatch, MutRef, SearchWorkerResponse, SetState } from './types'

export interface EditorSearchState {
  searchCompartmentRef: MutRef<Compartment>
  queryRef: MutRef<string>
  caseSensitiveRef: MutRef<boolean>
  findOpenRef: MutRef<boolean>
  searchVersionRef: MutRef<number>
  scheduleSearchRef: MutRef<(delay?: number) => void>
  findOpen: boolean
  setFindOpen: SetState<boolean>
  replaceOpen: boolean
  setReplaceOpen: SetState<boolean>
  query: string
  setQuery: SetState<string>
  replacement: string
  setReplacement: SetState<string>
  caseSensitive: boolean
  setCaseSensitive: SetState<boolean>
  matches: EditorMatch[]
  totalMatches: number
  searchTruncated: boolean
  searching: boolean
  activeMatch: number
  setActiveMatch: SetState<number>
}

/**
 * 查找引擎：Web Worker / 主进程原生索引 / 同步回退三级，外加视口命中高亮。
 *
 * 只持有命中区间与查询条件；文档本身仍只在 CodeMirror Text rope 里。
 */
export function useEditorSearch({
  viewRef,
  loadingRef,
  loading,
  ready,
  initialBytes,
  path
}: {
  viewRef: MutRef<EditorView | null>
  loadingRef: MutRef<boolean>
  loading: boolean
  ready: boolean
  initialBytes: number
  path: string
}): EditorSearchState {
  const searchCompartmentRef = useRef(new Compartment())
  const scheduleSearchRef = useRef<(delay?: number) => void>(() => undefined)
  const queryRef = useRef('')
  const caseSensitiveRef = useRef(false)
  const findOpenRef = useRef(false)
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

  queryRef.current = query
  caseSensitiveRef.current = caseSensitive
  findOpenRef.current = findOpen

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
    const worker = new Worker(new URL('../../../workers/editorSearch.worker.ts', import.meta.url), {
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
  }, [viewRef, ready, findOpen, query, caseSensitive, activeMatchStart, activeMatchEnd])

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
    const nativeDocKey = nativeDocKeyRef.current
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
      searchWorkerRef.current?.terminate()
      searchWorkerRef.current = null
      // 关闭编辑器立刻归还 Rust 堆上的索引，不等 V8 GC。
      void call(window.api.editor.evict(nativeDocKey), { silent: true })
    }
  }, [])

  return {
    searchCompartmentRef,
    queryRef,
    caseSensitiveRef,
    findOpenRef,
    searchVersionRef,
    scheduleSearchRef,
    findOpen,
    setFindOpen,
    replaceOpen,
    setReplaceOpen,
    query,
    setQuery,
    replacement,
    setReplacement,
    caseSensitive,
    setCaseSensitive,
    matches,
    totalMatches,
    searchTruncated,
    searching,
    activeMatch,
    setActiveMatch
  }
}
