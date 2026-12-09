import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

export function editorFontTheme(fontSize: number): Extension {
  return EditorView.theme({
    '.cm-scroller': {
      fontSize: `${fontSize}px`,
      lineHeight: `${Math.round(fontSize * 1.65)}px`
    }
  })
}

// 必须用双库共有的 --c-* 三通道变量与等宽字体兜底，避免同步到 TW3 发布库时 var(--color-*) / var(--font-mono) 失效
export const editorTheme = EditorView.theme({
  '&': {
    height: '100%',
    backgroundColor: 'rgb(var(--c-app))',
    color: 'rgb(var(--c-ink))'
  },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': {
    overflow: 'auto',
    fontFamily: "var(--font-mono, 'JetBrains Mono', 'Fira Code', Consolas, monospace)"
  },
  '.cm-content': {
    padding: '10px 0',
    caretColor: 'rgb(var(--c-accent))'
  },
  '.cm-line': { padding: '0 12px 0 10px' },
  '.cm-gutters': {
    backgroundColor: 'rgb(var(--c-panel))',
    color: 'rgb(var(--c-ink-3))',
    borderRight: '1px solid rgb(var(--c-edge-soft))',
    minWidth: '48px'
  },
  '.cm-lineNumbers .cm-gutterElement': { padding: '0 8px 0 10px' },
  /*
   * 活动行必须用半透明底色：CodeMirror 的 .cm-selectionLayer 位于 z-index: -2
   * （在 .cm-content 下方），不透明的 .cm-activeLine 会把当前行的选区彻底遮死。
   */
  '.cm-activeLine': { backgroundColor: 'rgb(var(--c-accent) / 0.06)' },
  '.cm-activeLineGutter': {
    backgroundColor: 'rgb(var(--c-accent) / 0.1)',
    color: 'rgb(var(--c-ink-2))'
  },
  /*
   * 完整选择器覆盖 drawSelection 的内置 baseTheme 优先级；
   * 聚焦态用明显强调色半透明、失焦态保留柔和可见底色，浅/暗全主题清晰可辨。
   */
  '& .cm-selectionBackground, ::selection': {
    backgroundColor: 'rgb(var(--c-ink) / 0.14)'
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground': {
    backgroundColor: 'rgb(var(--c-accent) / 0.28)'
  },
  '.cm-selectionMatch': {
    backgroundColor: 'rgb(var(--c-accent) / 0.14)',
    boxShadow: 'inset 0 0 0 1px rgb(var(--c-accent) / 0.4)',
    borderRadius: '2px'
  },
  '.cm-bracketMatch': {
    backgroundColor: 'rgb(var(--c-accent) / 0.2)',
    boxShadow: 'inset 0 0 0 1px rgb(var(--c-accent) / 0.65)',
    borderRadius: '2px'
  },
  '.cm-searchMatch': {
    backgroundColor: 'rgb(var(--c-warning) / 0.28)',
    boxShadow: 'inset 0 0 0 1px rgb(var(--c-warning) / 0.45)',
    borderRadius: '2px'
  },
  '.cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'rgb(var(--c-accent))',
    color: 'rgb(var(--c-on-accent))',
    boxShadow: 'none'
  },
  '.cm-cursor': { borderLeftColor: 'rgb(var(--c-accent))' },
  /*
   * 屏幕外行（光标行/缓冲区）不撑宽 .cm-content：contain:inline-size 让其对父容器
   * flex 固有宽度贡献为 0，overflow:hidden 阻止内部溢出文本撑大 scrollWidth。
   * 当前屏幕可见行绝不加此类，保证完整宽度、选区、光标、搜索高亮与滚动到行尾零截断。
   */
  '.cm-hscroll-offscreen': {
    contain: 'inline-size',
    overflow: 'hidden'
  }
})
