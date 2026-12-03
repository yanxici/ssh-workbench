/**
 * 编辑器查找结果的循环定位。
 *
 * 文本本身由 CodeMirror 的 Text rope 持有；这里只处理「从当前位置找下一处」
 * 的纯索引逻辑，方便回归测试。
 */

export interface TextRange {
  start: number
  end: number
}

export function stepMatchIndex(
  matches: readonly TextRange[],
  cursorPos: number,
  direction: 'next' | 'prev'
): number {
  if (matches.length === 0) return -1
  if (direction === 'next') {
    const idx = matches.findIndex((m) => m.start >= cursorPos)
    return idx === -1 ? 0 : idx
  }
  for (let i = matches.length - 1; i >= 0; i--) {
    if (matches[i].start < cursorPos) return i
  }
  return matches.length - 1
}
