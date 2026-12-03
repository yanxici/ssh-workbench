import { findLiteralMatchesRaw } from '../lib/editorSearch'

interface SearchRequest {
  id: number
  version: number
  /** 仅在文档版本变化时发送；null 表示复用 worker 缓存 */
  text: string | null
  query: string
  caseSensitive: boolean
  limit: number
}

interface SearchResponse {
  id: number
  version: number
  positions: Int32Array
  truncated: boolean
}

interface WorkerScope {
  onmessage: ((event: MessageEvent<SearchRequest>) => void) | null
  postMessage(message: SearchResponse, transfer?: Transferable[]): void
}

const scope = globalThis as unknown as WorkerScope
let cachedVersion = -1
let cachedText = ''
let cachedLower = ''

scope.onmessage = (event): void => {
  const request = event.data
  if (request.text !== null && request.version !== cachedVersion) {
    cachedVersion = request.version
    cachedText = request.text
    cachedLower = ''
  }

  let haystack = cachedText
  if (!request.caseSensitive) {
    if (!cachedLower) cachedLower = cachedText.toLowerCase()
    haystack = cachedLower
  }
  const needle = request.caseSensitive ? request.query : request.query.toLowerCase()
  const result = findLiteralMatchesRaw(haystack, needle, request.limit)
  scope.postMessage(
    {
      id: request.id,
      version: request.version,
      positions: result.positions,
      truncated: result.truncated
    },
    [result.positions.buffer]
  )
}
