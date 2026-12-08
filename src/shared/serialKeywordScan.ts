/** 跨分片关键字计数：保留 maxLen-1 尾部，避免 UART 小包拆词漏计。 */
export function scanKeywordChunk(
  tail: string,
  data: string,
  keywords: readonly string[]
): { tail: string; hits: Record<string, number> } {
  const combined = tail + data
  const hits: Record<string, number> = {}
  for (const keyword of keywords) {
    const from = Math.max(0, tail.length - (keyword.length - 1))
    let count = 0
    if (keyword.length > 0) {
      let at = combined.indexOf(keyword, from)
      while (at >= 0) {
        count++
        at = combined.indexOf(keyword, at + keyword.length)
      }
    }
    if (count > 0) hits[keyword] = count
  }
  const keep = Math.max(0, Math.max(0, ...keywords.map((k) => k.length)) - 1)
  return { tail: keep > 0 ? combined.slice(-keep) : '', hits }
}
