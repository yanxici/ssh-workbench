import { RangeSetBuilder, type Extension } from '@codemirror/state'
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate
} from '@codemirror/view'

const CONFIG_HIGHLIGHT_EXTS = new Set([
  '.json',
  '.yaml',
  '.yml',
  '.sh',
  '.ini',
  '.conf',
  '.toml',
  '.xml'
])

/**
 * 小配置文件轻量着色。
 *
 * 不引语言包：这里只需要注释 / 字符串 / 数字 / 布尔几类最醒目的 token，
 * 而且必须只扫视口。20 MB 文件已在调用处被 2 MB 阈值挡住，永远不会进来。
 */
export function configHighlightExtension(path: string, size: number): Extension {
  const dot = path.lastIndexOf('.')
  const ext = dot >= 0 ? path.slice(dot).toLowerCase() : ''
  if (size >= 2 * 1024 * 1024 || !CONFIG_HIGHLIGHT_EXTS.has(ext)) return []

  const comment = Decoration.mark({ class: 'cm-syn-comment' })
  const string = Decoration.mark({ class: 'cm-syn-string' })
  const number = Decoration.mark({ class: 'cm-syn-number' })
  const keyword = Decoration.mark({ class: 'cm-syn-keyword' })

  const decorate = (view: EditorView): DecorationSet => {
    const builder = new RangeSetBuilder<Decoration>()
    let minPos = 0
    for (const range of view.visibleRanges) {
      let pos = Math.max(minPos, range.from)
      while (pos <= range.to) {
        const line = view.state.doc.lineAt(pos)
        const text = line.text
        const marks: Array<{ from: number; to: number; deco: Decoration }> = []
        const commentMatch = /^\s*(#|\/\/)/.exec(text)
        if (commentMatch) {
          marks.push({ from: line.from, to: line.to, deco: comment })
        } else {
          for (const m of text.matchAll(/"[^"\n]*"|'[^'\n]*'/g)) {
            marks.push({ from: line.from + m.index, to: line.from + m.index + m[0].length, deco: string })
          }
          for (const m of text.matchAll(/\b\d+(?:\.\d+)?\b/g)) {
            marks.push({ from: line.from + m.index, to: line.from + m.index + m[0].length, deco: number })
          }
          for (const m of text.matchAll(/\b(true|false|null)\b/g)) {
            marks.push({ from: line.from + m.index, to: line.from + m.index + m[0].length, deco: keyword })
          }
        }
        marks.sort((a, b) => a.from - b.from)
        let last = -1
        for (const mark of marks) {
          if (mark.from < last) continue
          builder.add(mark.from, mark.to, mark.deco)
          last = mark.to
        }
        if (line.to + 1 > pos) pos = line.to + 1
        else break
      }
      minPos = Math.max(minPos, pos)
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
        if (update.docChanged || update.viewportChanged) this.decorations = decorate(update.view)
      }
    },
    { decorations: (v) => v.decorations }
  )
}
