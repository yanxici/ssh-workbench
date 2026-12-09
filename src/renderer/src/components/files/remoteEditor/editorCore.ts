import { Annotation } from '@codemirror/state'
import type { EditorView } from '@codemirror/view'

/*
 * 远程编辑器共享常量与纯工具：不依赖 React，供 hook / 扩展 / 主组件共同引用，
 * 保持模块图单向（RemoteEditor.tsx → remoteEditor/* → 本文件）。
 */

export const SEARCH_LIMIT = 5000
export const REPLACE_LIMIT = 200_000
export const LARGE_FILE_BYTES = 8 * 1024 * 1024

/** 后台追加远端内容不是用户编辑：不计脏、不进撤销历史 */
export const remoteAppend = Annotation.define<boolean>()

export function detectLineSeparator(text: string): '\n' | '\r\n' | undefined {
  let crlf = 0
  let lf = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 10) continue
    if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++
    else lf++
  }
  if (crlf > 0 && lf === 0) return '\r\n'
  if (lf > 0 && crlf === 0) return '\n'
  // 混合换行：交给 CodeMirror 的默认解析（\n/\r\n/\r 全认），保存时统一成 \n
  return undefined
}

export function selectedTextOf(view: EditorView): string {
  const parts: string[] = []
  for (const range of view.state.selection.ranges) {
    if (!range.empty) parts.push(view.state.sliceDoc(range.from, range.to))
  }
  return parts.join('\n')
}
