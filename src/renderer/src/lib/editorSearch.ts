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
