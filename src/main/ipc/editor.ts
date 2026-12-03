import type { NativeEditorSearchResult } from '@shared/types'
import { IPC } from '@shared/ipc'
import { handle } from './handle'
import { getNative } from '../native/loader'
import { EditorSearchCache } from '../native/editorCache'
import type { NativeModule } from '../native/types'

/**
 * 超大文档查找缓存：只持有 Rust `LogIndex`，不保留 JS 字符串。
 *
 * 渲染层只在文档版本变化时送一次 text（与 editorSearch.worker 的协议相同），
 * 后续同一版本只送 query；关闭编辑器时通过 `editor:search-evict` 立即释放。
 */
const MAX_DOC_CACHE = 2
let cache: EditorSearchCache | null = null

function cacheFor(native: NativeModule): EditorSearchCache {
  if (!cache) cache = new EditorSearchCache(native, MAX_DOC_CACHE)
  return cache
}

export function registerEditorIpc(): void {
  handle(
    IPC.EDITOR_SEARCH_NATIVE,
    async (
      key: string,
      text: string | null,
      query: string,
      caseSensitive: boolean,
      limit: number
    ): Promise<NativeEditorSearchResult> => {
      const native = getNative()
      if (!native) {
        return Promise.resolve({
          supported: false,
          cached: false,
          positions: new Uint32Array(0),
          truncated: false
        })
      }
      const store = cacheFor(native)
      if (text !== null) {
        try {
          store.remember(key, text)
        } catch {
          store.evict(key)
          return Promise.resolve({
            supported: false,
            cached: false,
            positions: new Uint32Array(0),
            truncated: false
          })
        }
      }
      if (!store.get(key)) {
        return Promise.resolve({
          supported: true,
          cached: false,
          positions: new Uint32Array(0),
          truncated: false
        })
      }
      const hits = await store.search(key, query, caseSensitive, limit)
      return {
        supported: true,
        cached: hits.cached,
        positions: hits.positions,
        truncated: hits.truncated
      }
    }
  )

  handle(IPC.EDITOR_SEARCH_EVICT, (key: string): void => {
    cache?.evict(key)
  })
}

