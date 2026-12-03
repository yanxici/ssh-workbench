/**
 * 编辑器字面量查找。
 *
 * CodeMirror 的 SearchCursor 对 20MB Text rope 做逐行扫描很慢（实测秒级）；
 * 这里用一次 doc.toString() 的快照 + String.indexOf，20MB 只要十几毫秒。
 * 大文件路径会把快照交给 Web Worker，主线程只接收匹配区间。
 */

export interface LiteralSearchResult {
  /** 扁平区间：[start0, end0, start1, end1, ...]，方便跨 Worker 传输 */
  positions: Int32Array
  truncated: boolean
}

export function findLiteralMatchesRaw(
  haystack: string,
  needle: string,
  limit: number
): LiteralSearchResult {
  if (!needle) return { positions: new Int32Array(0), truncated: false }
  const max = Math.max(0, Math.floor(limit))
  const out: number[] = []
  let count = 0
  let from = 0
  while (count <= max) {
    const found = haystack.indexOf(needle, from)
    if (found < 0) break
    count++
    if (count <= max) out.push(found, found + needle.length)
    from = found + Math.max(1, needle.length)
  }
  return { positions: Int32Array.from(out), truncated: count > max }
}

export function findLiteralMatches(
  text: string,
  query: string,
  caseSensitive: boolean,
  limit: number
): LiteralSearchResult {
  if (!query) return { positions: new Int32Array(0), truncated: false }
  return findLiteralMatchesRaw(
    caseSensitive ? text : text.toLowerCase(),
    caseSensitive ? query : query.toLowerCase(),
    limit
  )
}

export interface SearchHighlightRange {
  from: number
  to: number
  active: boolean
}

/** 单段可视区域最多扫描字符数，防止 20MB 单行日志滚动时阻塞主线程 */
export const SEARCH_HIGHLIGHT_RANGE_MAX = 256 * 1024
/** 单次视口最多挂出的搜索高亮装饰数，防止搜索空格等高频字符塞爆 DOM */
export const SEARCH_HIGHLIGHT_DECO_LIMIT = 2000

/**
 * 计算当前 CodeMirror 可视区域内应挂出的搜索高亮区间。
 *
 * 只扫描 `visibleRanges`（与行级输出高亮同口径），即使全文命中超过 5000+
 * 截断上限，滚动到文档任意位置依然能即时高亮可视区里的全部命中。
 */
export function collectVisibleSearchHighlights(
  sliceText: (from: number, to: number) => string,
  docLength: number,
  visibleRanges: ReadonlyArray<{ from: number; to: number }>,
  query: string,
  caseSensitive: boolean,
  activeRange: { start: number; end: number } | null
): SearchHighlightRange[] {
  if (!query || docLength <= 0 || visibleRanges.length === 0) return []

  const active =
    activeRange &&
    activeRange.start >= 0 &&
    activeRange.end <= docLength &&
    activeRange.start < activeRange.end
      ? activeRange
      : null

  const pad = Math.max(0, query.length - 1)
  const out: SearchHighlightRange[] = []
  let lastTo = 0
  let activeAdded = false

  for (const range of visibleRanges) {
    if (out.length >= SEARCH_HIGHLIGHT_DECO_LIMIT) break
    const scanFrom = Math.max(lastTo, Math.max(0, range.from - pad))
    const scanTo = Math.min(
      docLength,
      range.to + pad,
      scanFrom + SEARCH_HIGHLIGHT_RANGE_MAX
    )
    if (scanTo <= scanFrom) continue

    const segment = sliceText(scanFrom, scanTo)
    const remaining = SEARCH_HIGHLIGHT_DECO_LIMIT - out.length
    const { positions } = findLiteralMatches(segment, query, caseSensitive, remaining)
    for (let i = 0; i + 1 < positions.length; i += 2) {
      const from = scanFrom + positions[i]
      const to = scanFrom + positions[i + 1]
      if (to <= from || from < lastTo || to > docLength) continue
      const isActive = active !== null && from === active.start && to === active.end
      if (isActive) activeAdded = true
      out.push({ from, to, active: isActive })
      lastTo = to
    }
  }

  /*
   * 极端场景（单行超长被截断或单字符查询提前触达装饰上限）：
   * 只要当前激活命中落在可视区内且文本仍匹配，就补挂激活态装饰。
   */
  if (
    active &&
    !activeAdded &&
    visibleRanges.some((range) => active.end > range.from && active.start < range.to)
  ) {
    const actual = sliceText(active.start, active.end)
    const matched = caseSensitive
      ? actual === query
      : actual.toLowerCase() === query.toLowerCase()
    if (matched) {
      const merged = out.filter((item) => item.to <= active.start || item.from >= active.end)
      merged.push({ from: active.start, to: active.end, active: true })
      merged.sort((a, b) => a.from - b.from)
      return merged
    }
  }

  return out
}

/** 选中词同屏高亮的字符长度边界：过短（如单空格）噪声太大，过长意义不大 */
export const SELECTION_MATCH_MIN_LEN = 2
export const SELECTION_MATCH_MAX_LEN = 120

/**
 * 收集可视区域内与当前选中文本相同的其他出现位置（排除主选区自身）。
 *
 * 与搜索高亮复用同一套视口扫描与上限保护，20MB 文件双击任意 token 零卡顿。
 */
export function collectVisibleSelectionMatches(
  sliceText: (from: number, to: number) => string,
  docLength: number,
  visibleRanges: ReadonlyArray<{ from: number; to: number }>,
  selectionText: string,
  selectionFrom: number,
  selectionTo: number
): Array<{ from: number; to: number }> {
  if (
    !selectionText ||
    selectionText.length < SELECTION_MATCH_MIN_LEN ||
    selectionText.length > SELECTION_MATCH_MAX_LEN ||
    selectionText.includes('\n') ||
    selectionText.includes('\r') ||
    selectionText.trim().length < SELECTION_MATCH_MIN_LEN
  ) {
    return []
  }

  const hits = collectVisibleSearchHighlights(
    sliceText,
    docLength,
    visibleRanges,
    selectionText,
    true,
    null
  )
  const out: Array<{ from: number; to: number }> = []
  for (const hit of hits) {
    if (hit.from === selectionFrom && hit.to === selectionTo) continue
    out.push({ from: hit.from, to: hit.to })
  }
  return out
}

/** 括号配对单侧最大扫描字符数：遇到未闭合括号时 O(1) 封顶，绝不扫穿 20MB 文件 */
export const BRACKET_SCAN_MAX = 16 * 1024

const OPEN_TO_CLOSE: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
const CLOSE_TO_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{' }

export interface BracketPair {
  open: number
  close: number
}

/**
 * 查找光标紧邻处（光标右侧或左侧）的配对括号位置。
 * 只扫描 ±16KB 窗口，编辑大 JSON/Nginx/日志时保持亚毫秒响应。
 */
export function findMatchingBracket(
  sliceText: (from: number, to: number) => string,
  docLength: number,
  cursorPos: number
): BracketPair | null {
  if (docLength <= 1 || cursorPos < 0 || cursorPos > docLength) return null

  const probe = (pos: number): BracketPair | null => {
    if (pos < 0 || pos >= docLength) return null
    const ch = sliceText(pos, pos + 1)
    if (ch in OPEN_TO_CLOSE) {
      const target = OPEN_TO_CLOSE[ch]
      const end = Math.min(docLength, pos + 1 + BRACKET_SCAN_MAX)
      const chunk = sliceText(pos + 1, end)
      let depth = 1
      for (let i = 0; i < chunk.length; i++) {
        const c = chunk[i]
        if (c === ch) depth++
        else if (c === target) {
          depth--
          if (depth === 0) return { open: pos, close: pos + 1 + i }
        }
      }
      return null
    }
    if (ch in CLOSE_TO_OPEN) {
      const target = CLOSE_TO_OPEN[ch]
      const start = Math.max(0, pos - BRACKET_SCAN_MAX)
      const chunk = sliceText(start, pos)
      let depth = 1
      for (let i = chunk.length - 1; i >= 0; i--) {
        const c = chunk[i]
        if (c === ch) depth++
        else if (c === target) {
          depth--
          if (depth === 0) return { open: start + i, close: pos }
        }
      }
      return null
    }
    return null
  }

  return probe(cursorPos) ?? probe(cursorPos - 1)
}
