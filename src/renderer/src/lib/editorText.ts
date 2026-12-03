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

export interface GoToTarget {
  line: number
  col: number
}

/**
 * 解析「跳转到行」输入：支持 `120`、`120:15`、`120,15`、`120 15`。
 * 行号自动钳位到 `[1, maxLines]`，列号下限为 1；非法输入返回 null。
 */
export function parseGoToLine(raw: string, maxLines: number): GoToTarget | null {
  const trimmed = raw.trim()
  if (!trimmed || maxLines < 1) return null
  const match = /^(\d+)(?:[:,\s]+(\d+))?$/.exec(trimmed)
  if (!match) return null
  const parsedLine = Number.parseInt(match[1], 10)
  if (!Number.isFinite(parsedLine) || parsedLine < 1) return null
  const parsedCol = match[2] ? Number.parseInt(match[2], 10) : 1
  return {
    line: Math.min(Math.max(1, parsedLine), maxLines),
    col: Number.isFinite(parsedCol) && parsedCol >= 1 ? parsedCol : 1
  }
}

export interface SelectionSummary {
  /** 所有选区累计字符数 */
  chars: number
  /** 选区覆盖的行数（有选区时 >= 1，无选区时为 0） */
  lines: number
  /** 光标/选区个数（多光标时 > 1） */
  cursors: number
}

/** 汇总当前编辑器选区（支持多光标）：用于状态栏展示选中字符/行数。 */
export function summarizeSelection(
  ranges: ReadonlyArray<{ from: number; to: number }>,
  lineAt: (pos: number) => number
): SelectionSummary {
  if (ranges.length === 0) return { chars: 0, lines: 0, cursors: 0 }
  let chars = 0
  const touchedLines = new Set<number>()
  for (const range of ranges) {
    if (range.to <= range.from) continue
    chars += range.to - range.from
    const startLine = lineAt(range.from)
    const endLine = lineAt(range.to)
    // 选区很大时（例如 Ctrl+A 全选 10 万行）不能把每一行塞进 Set，直接按起止差估算
    if (endLine - startLine > 500) {
      return {
        chars: ranges.reduce((sum, r) => sum + Math.max(0, r.to - r.from), 0),
        lines: endLine - startLine + 1,
        cursors: ranges.length
      }
    }
    for (let ln = startLine; ln <= endLine; ln++) touchedLines.add(ln)
  }
  return { chars, lines: touchedLines.size, cursors: ranges.length }
}

export const EDITOR_FONT_MIN = 10
export const EDITOR_FONT_MAX = 22
export const EDITOR_FONT_DEFAULT = 12

export function clampEditorFontSize(size: number): number {
  if (!Number.isFinite(size)) return EDITOR_FONT_DEFAULT
  return Math.min(EDITOR_FONT_MAX, Math.max(EDITOR_FONT_MIN, Math.round(size)))
}

/** 把 #RRGGBB 转为半透明 rgba，避免日志高亮行的不透明背景把底层 .cm-selectionLayer 盖住 */
export function translucentLineBg(color: string, alpha = 0.28): string {
  const hex = color.trim()
  const match = /^#([0-9a-f]{6})$/i.exec(hex)
  if (!match) return color
  const n = Number.parseInt(match[1], 16)
  const r = (n >> 16) & 0xff
  const g = (n >> 8) & 0xff
  const b = n & 0xff
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}
