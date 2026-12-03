import type { NativeLogIndex, NativeModule } from './types'

export interface EditorSearchCacheStats {
  documents: number
  /** 向 Rust 传送完整文档的次数；同一版本重复搜索必须保持 1 */
  copies: number
  searches: number
  evictions: number
}

export interface EditorCacheSearchResult {
  cached: boolean
  positions: Uint32Array
  truncated: boolean
}

/**
 * 超大文档的 Rust 行索引缓存。
 *
 * 缓存里只放 `native.LogIndex`（Rust 堆持有 32MB 原始字节），不保留 V8
 * 字符串；搜索走 `searchLiteralAsync`，每次字母输入都不会再跨 napi 拷贝
 * 整份文档，也不会同步堵住主进程事件循环。
 */
export class EditorSearchCache {
  private readonly docs = new Map<string, NativeLogIndex>()
  private copies = 0
  private searches = 0
  private evictions = 0

  constructor(
    private readonly native: NativeModule,
    private readonly maxDocs = 2
  ) {}

  remember(key: string, text: string): NativeLogIndex {
    this.evict(key)
    const LogIndex = this.native.LogIndex
    const index = new LogIndex(Buffer.from(text, 'utf8'))
    this.docs.set(key, index)
    this.copies += 1
    while (this.docs.size > this.maxDocs) {
      const oldest = this.docs.keys().next().value
      if (oldest === undefined) break
      this.evict(oldest)
    }
    return index
  }

  get(key: string): NativeLogIndex | undefined {
    return this.docs.get(key)
  }

  evict(key: string): boolean {
    const index = this.docs.get(key)
    if (!index) return false
    this.docs.delete(key)
    try {
      index.close()
    } catch {
      /* 原生对象已释放时 close 失败不影响缓存一致性 */
    }
    this.evictions += 1
    return true
  }

  clear(): void {
    for (const key of [...this.docs.keys()]) this.evict(key)
  }

  stats(): EditorSearchCacheStats {
    return {
      documents: this.docs.size,
      copies: this.copies,
      searches: this.searches,
      evictions: this.evictions
    }
  }

  async search(
    key: string,
    query: string,
    caseSensitive: boolean,
    limit: number
  ): Promise<EditorCacheSearchResult> {
    const index = this.docs.get(key)
    if (!index) {
      return { cached: false, positions: new Uint32Array(0), truncated: false }
    }
    if (!query) {
      return { cached: true, positions: new Uint32Array(0), truncated: false }
    }
    this.searches += 1
    const hits = await index.searchLiteralAsync(query, caseSensitive, limit)
    return {
      cached: true,
      positions: hits.positions,
      truncated: hits.truncated
    }
  }
}
