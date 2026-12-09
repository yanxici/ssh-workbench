import { RangeSetBuilder, type Extension } from '@codemirror/state'
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate
} from '@codemirror/view'
import { matchRule, stripAnsi, type compileRules } from '@/lib/highlight'
import { translucentLineBg } from '@/lib/editorText'

/**
 * 单行高亮最多看前 8K 字符。
 * 日志里偶尔会出现整份文件只有一行的极端情况；不截断的话，每次滚动都要对
 * 20MB 的 line.text 做一次 stripAnsi + 正则，viewport 高亮反而成了卡顿源。
 */
const HIGHLIGHT_LINE_MAX = 8192

export type CompiledHighlightRules = ReturnType<typeof compileRules>['compiled']

export function logHighlightExtension(rules: CompiledHighlightRules): Extension {
  if (rules.length === 0) return []

  const decorate = (view: EditorView): DecorationSet => {
    const builder = new RangeSetBuilder<Decoration>()
    const doc = view.state.doc
    for (const range of view.visibleRanges) {
      let pos = range.from
      while (pos <= range.to) {
        const line = doc.lineAt(pos)
        if (line.from > range.to) break
        const probe =
          line.text.length > HIGHLIGHT_LINE_MAX
            ? line.text.slice(0, HIGHLIGHT_LINE_MAX)
            : line.text
        const rule = matchRule(rules, stripAnsi(probe))
        if (rule) {
          const style: string[] = []
          // 日志行背景转半透明，避免不透明 #RRGGBB 把底层 .cm-selectionLayer 选区遮死
          if (rule.background) style.push(`background-color:${translucentLineBg(rule.background)}`)
          if (rule.foreground) {
            style.push(`color:${rule.foreground}`)
            style.push(`box-shadow:inset 2px 0 0 ${rule.foreground}`)
          }
          builder.add(
            line.from,
            line.from,
            Decoration.line({
              attributes: style.length > 0 ? { style: style.join(';') } : undefined
            })
          )
        }
        if (line.to + 1 > range.to) break
        pos = line.to + 1
      }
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
