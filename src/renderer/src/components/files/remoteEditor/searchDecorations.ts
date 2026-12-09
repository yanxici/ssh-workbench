import { RangeSetBuilder, type Extension } from '@codemirror/state'
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate
} from '@codemirror/view'
import {
  collectVisibleSearchHighlights,
  collectVisibleSelectionMatches,
  findMatchingBracket
} from '@/lib/editorSearch'
import type { EditorMatch } from './types'

const searchMatchMark = Decoration.mark({ class: 'cm-searchMatch' })
const activeSearchMatchMark = Decoration.mark({ class: 'cm-searchMatch cm-searchMatch-selected' })
const selectionMatchMark = Decoration.mark({ class: 'cm-selectionMatch' })
const bracketMatchMark = Decoration.mark({ class: 'cm-bracketMatch' })

/**
 * 视口级搜索命中高亮扩展。
 *
 * 与 logHighlightExtension 同口径：只在 visibleRanges 里挂 Decoration.mark，
 * 焦点停在搜索框或文档超过 5000+ 命中截断时，可视区命中与当前跳转项依然清晰可见。
 */
export function searchHighlightExtension(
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

/**
 * 选中词同屏高亮：双击或拖选单行词（2–120 字符）时，标出视口内其余相同出现处。
 * 只扫描 visibleRanges，20MB 日志无卡顿。
 */
export function selectionMatchExtension(): Extension {
  const decorate = (view: EditorView): DecorationSet => {
    const { selection, doc } = view.state
    if (selection.ranges.length !== 1) return Decoration.none
    const main = selection.main
    if (main.empty || main.to - main.from < 2 || main.to - main.from > 120) return Decoration.none
    const text = doc.sliceString(main.from, main.to)
    const hits = collectVisibleSelectionMatches(
      (from, to) => doc.sliceString(from, to),
      doc.length,
      view.visibleRanges,
      text,
      main.from,
      main.to
    )
    if (hits.length === 0) return Decoration.none
    const builder = new RangeSetBuilder<Decoration>()
    for (const hit of hits) {
      builder.add(hit.from, hit.to, selectionMatchMark)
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
        if (update.selectionSet || update.docChanged || update.viewportChanged) {
          this.decorations = decorate(update.view)
        }
      }
    },
    { decorations: (value) => value.decorations }
  )
}

/** 光标旁 () [] {} 配对高亮，限定 ±16KB 窗口，兼顾配置编辑体验与大文件性能 */
export function bracketMatchExtension(): Extension {
  const decorate = (view: EditorView): DecorationSet => {
    const { selection, doc } = view.state
    if (!selection.main.empty) return Decoration.none
    const pair = findMatchingBracket(
      (from, to) => doc.sliceString(from, to),
      doc.length,
      selection.main.head
    )
    if (!pair) return Decoration.none
    const builder = new RangeSetBuilder<Decoration>()
    const first = Math.min(pair.open, pair.close)
    const second = Math.max(pair.open, pair.close)
    builder.add(first, first + 1, bracketMatchMark)
    builder.add(second, second + 1, bracketMatchMark)
    return builder.finish()
  }

  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet

      constructor(view: EditorView) {
        this.decorations = decorate(view)
      }

      update(update: ViewUpdate): void {
        if (update.selectionSet || update.docChanged) {
          this.decorations = decorate(update.view)
        }
      }
    },
    { decorations: (value) => value.decorations }
  )
}
