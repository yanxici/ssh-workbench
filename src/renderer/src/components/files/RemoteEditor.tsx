import type * as React from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  FileText,
  Loader2,
  Replace,
  RefreshCw,
  Save,
  Search,
  WrapText,
  X
} from 'lucide-react'
import type { RemoteTextReadMode, TextEncoding } from '@shared/types'
import {
  Annotation,
  Compartment,
  EditorState,
  RangeSetBuilder,
  StateEffect,
  type Text,
  type Extension
} from '@codemirror/state'
import {
  Decoration,
  EditorView,
  ViewPlugin,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type DecorationSet,
  type ViewUpdate
} from '@codemirror/view'
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  isolateHistory
} from '@codemirror/commands'
import { selectNextOccurrence } from '@codemirror/search'
import { compileRules, matchRule, normalizeHighlight, stripAnsi } from '@/lib/highlight'
import {
  collectVisibleSearchHighlights,
  collectVisibleSelectionMatches,
  findLiteralMatches,
  findMatchingBracket
} from '@/lib/editorSearch'
import { useI18n } from '@/i18n'
import { useSftpStore, type EditorTabMeta, type EditorConflict } from '@/stores/sftpStore'
import { isImeComposing } from '@/lib/ime'
import { useOverlayEscape } from '@/lib/overlayKeys'
import {
  EDITOR_FONT_DEFAULT,
  clampEditorFontSize,
  parseGoToLine,
  stepMatchIndex,
  summarizeSelection,
  translucentLineBg,
  type SelectionSummary
} from '@/lib/editorText'
import { useSettingsStore } from '@/stores/settingsStore'
import { useToastStore } from '@/stores/toastStore'
import { formatBytes } from '@/lib/utils'
import { call } from '@/lib/ipc'

/**
 * 远程文本编辑器（主工作区内的文件标签页，不是弹窗）。
 *
 * 性能约束：
 * - 文档只存在 CodeMirror 的 Text rope 里，React 不持有逐字符状态；
 * - 输入只更新光标/行数/脏标记，且用 rAF 合帧，避免每个按键重渲染外壳；
 * - 高亮只扫描 viewport，而不是打开时遍历 20MB 全文；
 * - 保存时才按原换行格式序列化文档，保存点复用 CodeMirror 的不可变文本。
 */

const SEARCH_LIMIT = 5000
const REPLACE_LIMIT = 200_000
const LARGE_FILE_BYTES = 8 * 1024 * 1024
/**
 * 单行高亮最多看前 8K 字符。
 * 日志里偶尔会出现整份文件只有一行的极端情况；不截断的话，每次滚动都要对
 * 20MB 的 line.text 做一次 stripAnsi + 正则，viewport 高亮反而成了卡顿源。
 */
const HIGHLIGHT_LINE_MAX = 8192

/** 后台追加远端内容不是用户编辑：不计脏、不进撤销历史 */
const remoteAppend = Annotation.define<boolean>()

interface EditorMatch {
  start: number
  end: number
}

interface SearchWorkerResponse {
  id: number
  version: number
  positions: Int32Array
  truncated: boolean
}

function detectLineSeparator(text: string): '\n' | '\r\n' | undefined {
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

function logHighlightExtension(rules: ReturnType<typeof compileRules>['compiled']): Extension {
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
function searchHighlightExtension(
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
function selectionMatchExtension(): Extension {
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
function bracketMatchExtension(): Extension {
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

/*
 * 横向滚动宽度跟随当前视口回收（双层根因修复）。
 *
 * 第一层：CodeMirror 见过一次超宽行就把 flexBasis 锁成 docView.minWidth，
 * 只有改动那一行或字体刷新才会释放；纵向滚走、跳转、大文件流式追加都不清。
 *
 * 第二层：即便 minWidth=0 & flexBasis=""，屏幕外光标行与 ±1000px 缓冲区的
 * .cm-line 仍挂在 .cm-content DOM 中，CSS 盒模型让 scrollWidth 撑到数万像素。
 *
 * 双层修复：(1) 停顿 160ms 后清 minWidth/flexBasis；(2) 给屏幕外已渲染行挂
 * .cm-hscroll-offscreen（contain:inline-size + overflow:hidden），让其对
 * .cm-content 固有宽度贡献为 0。滚入即展开（0 截断）、停顿后收缩（0 额外开销）。
 */
const EXTENT_RESET_DELAY = 160
// 可视区上下各留 48px（约 2 行）防微滚闪烁
const VIS_PAD = 48

const syncHorizontalExtentEffect = StateEffect.define<void>()
const setVisibleExtentEffect = StateEffect.define<{ from: number; to: number } | null>()

const offscreenLineDeco = Decoration.line({ class: 'cm-hscroll-offscreen' })

interface DocViewExtent {
  minWidth?: unknown
  minWidthFrom?: unknown
  minWidthTo?: unknown
}

/**
 * 计算当前屏幕可视文档范围（严禁在 update() 内同步调用，lineBlockAtHeight 会触发 readMeasured）。
 */
function computeVisibleDocRange(view: EditorView): { from: number; to: number } {
  const padTop = view.documentPadding.top
  const topH = Math.max(0, view.scrollDOM.scrollTop - padTop - VIS_PAD)
  const botH = Math.max(0, view.scrollDOM.scrollTop - padTop + view.scrollDOM.clientHeight + VIS_PAD)
  return {
    from: view.lineBlockAtHeight(topH).from,
    to: view.lineBlockAtHeight(botH).to
  }
}

/**
 * 构建屏幕外行装饰：所有已渲染但不在 [visFrom, visTo] 内的行首挂 .cm-hscroll-offscreen。
 */
function buildOffscreenDecorations(
  view: EditorView,
  visFrom: number,
  visTo: number
): DecorationSet {
  if (view.lineWrapping) return Decoration.none
  const { state, viewport } = view
  const { doc } = state
  const offscreen = new Set<number>()
  // 收集 viewport 内所有屏幕外缓冲行
  let pos = viewport.from
  while (pos <= viewport.to) {
    const line = doc.lineAt(pos)
    if (line.to < visFrom || line.from > visTo) offscreen.add(line.from)
    if (line.to + 1 > viewport.to) break
    pos = line.to + 1
  }
  // 追加屏幕外光标行（anchor & head）：CodeMirror 会把 viewport 外的选区行保留在 DOM 中
  const { anchor, head } = state.selection.main
  const anchorLine = doc.lineAt(anchor)
  if (anchorLine.to < visFrom || anchorLine.from > visTo) offscreen.add(anchorLine.from)
  if (head !== anchor) {
    const headLine = doc.lineAt(head)
    if (headLine.to < visFrom || headLine.from > visTo) offscreen.add(headLine.from)
  }
  if (offscreen.size === 0) return Decoration.none
  const sorted = Array.from(offscreen).sort((a, b) => a - b)
  const builder = new RangeSetBuilder<Decoration>()
  for (const lineFrom of sorted) builder.add(lineFrom, lineFrom, offscreenLineDeco)
  return builder.finish()
}

function horizontalExtentExtension(): Extension {
  return ViewPlugin.fromClass(
    class {
      view: EditorView
      /** 当前装饰覆盖的可视范围（null = 全部可见，无装饰） */
      visRange: { from: number; to: number } | null = null
      decorations: DecorationSet = Decoration.none
      lastScrollTop: number
      lastScrollLeft: number
      expandRaf: number | undefined
      timer: ReturnType<typeof setTimeout> | undefined
      pending = false
      onScroll: () => void

      constructor(view: EditorView) {
        this.view = view
        this.lastScrollTop = view.scrollDOM.scrollTop
        this.lastScrollLeft = view.scrollDOM.scrollLeft
        this.onScroll = (): void => {
          const curTop = this.view.scrollDOM.scrollTop
          const curLeft = this.view.scrollDOM.scrollLeft
          if (curTop !== this.lastScrollTop) {
            this.lastScrollTop = curTop
            this.schedule()
            // 纵向滚动：若已有屏幕外遮罩，下一帧立即扩展 visRange 包含新滚入区域，避免截断
            if (this.visRange && !this.expandRaf) {
              this.expandRaf = requestAnimationFrame(() => {
                this.expandRaf = undefined
                if (this.view.lineWrapping || !this.visRange) return
                const cur = computeVisibleDocRange(this.view)
                if (cur.from < this.visRange.from || cur.to > this.visRange.to) {
                  this.view.dispatch({
                    effects: setVisibleExtentEffect.of({
                      from: Math.min(this.visRange.from, cur.from),
                      to: Math.max(this.visRange.to, cur.to)
                    })
                  })
                }
              })
            }
          }
          if (curLeft !== this.lastScrollLeft) {
            this.lastScrollLeft = curLeft
            // 横向滚动：顺延回收，避免滑块在手中跳变
            if (this.timer) this.schedule()
          }
        }
        view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true })
      }

      update(update: ViewUpdate): void {
        const sync = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(syncHorizontalExtentEffect))
        )
        const setVisList = update.transactions.flatMap((tr) =>
          tr.effects.filter((e) => e.is(setVisibleExtentEffect)).map((e) => e.value)
        )
        const hasSetVis = setVisList.length > 0
        const setVis = hasSetVis ? setVisList[setVisList.length - 1] : undefined
        const hasScrollIntoView = update.transactions.some((tr) => tr.scrollIntoView)

        // 自动换行开启时立即清空屏幕外装饰，不干扰折行高度测量
        if (this.view.lineWrapping && (this.visRange !== null || this.decorations !== Decoration.none)) {
          this.visRange = null
          this.decorations = Decoration.none
        }

        // 收到 setVisibleExtentEffect：更新 visRange & decorations
        if (hasSetVis) {
          this.visRange = setVis ?? null
          this.decorations =
            this.visRange === null || this.view.lineWrapping
              ? Decoration.none
              : buildOffscreenDecorations(this.view, this.visRange.from, this.visRange.to)
        }

        // scrollIntoView（光标跳转/查找/打字）：立即清空装饰，保证光标行完整宽度
        if (hasScrollIntoView) {
          this.visRange = null
          this.decorations = Decoration.none
          this.schedule()
          return
        }

        // docChanged：映射 visRange，重建或 map decorations
        if (update.docChanged && this.visRange) {
          this.visRange = {
            from: update.changes.mapPos(this.visRange.from, -1),
            to: update.changes.mapPos(this.visRange.to, 1)
          }
          if (this.decorations !== Decoration.none) {
            this.decorations = this.decorations.map(update.changes)
          }
        }

        // viewport/selection 变化：重建 decorations 使新挂载的屏幕外行受控
        if ((update.viewportChanged || update.selectionSet) && this.visRange) {
          this.decorations = buildOffscreenDecorations(this.view, this.visRange.from, this.visRange.to)
        }

        // 触发停顿后回收
        if (
          sync ||
          this.pending ||
          update.docChanged ||
          update.viewportChanged ||
          update.geometryChanged ||
          update.selectionSet
        ) {
          this.schedule()
        }
      }

      schedule(): void {
        if (this.timer) clearTimeout(this.timer)
        this.timer = setTimeout(() => {
          this.timer = undefined
          this.settle()
        }, EXTENT_RESET_DELAY)
      }

      settle(): void {
        const view = this.view
        if (view.dom.offsetParent === null) {
          this.pending = true
          return
        }
        this.pending = false

        // 计算新的可视范围（换行模式下为 null）
        const nextRange = view.lineWrapping ? null : computeVisibleDocRange(view)
        const docView = (view as unknown as { docView?: DocViewExtent }).docView
        const hasMinWidth = typeof docView?.minWidth === 'number' && docView.minWidth > 0
        const hasBasis = view.contentDOM.style.flexBasis !== ''

        // 判断 visRange 是否变化
        const rangeChanged =
          (this.visRange === null) !== (nextRange === null) ||
          (this.visRange !== null &&
            nextRange !== null &&
            (this.visRange.from !== nextRange.from || this.visRange.to !== nextRange.to))

        // 彻底收敛：无任何变化
        if (!rangeChanged && !hasMinWidth && !hasBasis) return

        // 清 minWidth（使后续同步重绘直接写空 flexBasis）
        if (hasMinWidth && docView && typeof docView.minWidth === 'number') {
          docView.minWidth = 0
          if (typeof docView.minWidthFrom === 'number') docView.minWidthFrom = 0
          if (typeof docView.minWidthTo === 'number') docView.minWidthTo = 0
        }

        // 派发 visRange 变化
        if (rangeChanged) {
          view.dispatch({ effects: setVisibleExtentEffect.of(nextRange) })
        }

        // 清 flexBasis 并通知 CodeMirror 重新同步 contentDOMWidth
        if (hasBasis || hasMinWidth) {
          view.contentDOM.style.flexBasis = ''
        }
        this.lastScrollLeft = view.scrollDOM.scrollLeft
        this.lastScrollTop = view.scrollDOM.scrollTop
        view.requestMeasure()
      }

      destroy(): void {
        if (this.timer) clearTimeout(this.timer)
        if (this.expandRaf) cancelAnimationFrame(this.expandRaf)
        this.timer = undefined
        this.expandRaf = undefined
        this.view.scrollDOM.removeEventListener('scroll', this.onScroll)
      }
    },
    { decorations: (v) => v.decorations }
  )
}

function editorFontTheme(fontSize: number): Extension {
  return EditorView.theme({
    '.cm-scroller': {
      fontSize: `${fontSize}px`,
      lineHeight: `${Math.round(fontSize * 1.65)}px`
    }
  })
}

// 必须用双库共有的 --c-* 三通道变量与等宽字体兜底，避免同步到 TW3 发布库时 var(--color-*) / var(--font-mono) 失效
const editorTheme = EditorView.theme({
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
function configHighlightExtension(path: string, size: number): Extension {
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

export function RemoteEditor({
  revision,
  path,
  content,
  encoding = 'utf-8',
  active,
  readMs = 0,
  readMode,
  fallbackReason,
  size,
  received: initialReceived,
  loading: initialLoading,
  streamId,
  closeRequest,
  pendingOpen,
  onClose,
  onReload,
  conflict,
  onResolveConflict,
  onDirtyChange,
  onConfirmPendingOpen,
  onCancelPendingOpen
}: {
  revision: number
  path: string
  content: string
  encoding?: TextEncoding
  active: boolean
  readMs?: number
  readMode?: RemoteTextReadMode
  fallbackReason?: string
  size: number
  received: number
  loading: boolean
  streamId: string | null
  closeRequest: number
  pendingOpen: EditorTabMeta | null
  onClose: () => void
  onReload: () => void
  conflict: EditorConflict | null
  onResolveConflict: (mode: 'reload' | 'cancel', expected: EditorConflict) => void
  onDirtyChange: (dirty: boolean) => void
  onConfirmPendingOpen: (expected: EditorTabMeta) => void
  onCancelPendingOpen: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const hostRef = useRef<HTMLDivElement>(null)
  const viewRef = useRef<EditorView | null>(null)
  const initialContentRef = useRef(content)
  /*
   * 大文件扫描只做一次。写成 useRef(detectLineSeparator(content)) 会让
   * 20MB 的换行统计在每次光标/搜索/脏状态更新时都重跑一遍，直接毁掉输入延迟。
   */
  const [initialLineSeparator] = useState(() => detectLineSeparator(content))
  const initialBytes = size
  const rulesCompartmentRef = useRef(new Compartment())
  const searchCompartmentRef = useRef(new Compartment())
  const wrapCompartmentRef = useRef(new Compartment())
  const fontCompartmentRef = useRef(new Compartment())
  const rulesRef = useRef<ReturnType<typeof compileRules>['compiled']>([])
  const onCloseRef = useRef(onClose)
  const onDirtyChangeRef = useRef(onDirtyChange)
  const tRef = useRef(t)
  const saveRef = useRef<(closeAfter: boolean) => Promise<boolean>>(() =>
    Promise.resolve(false)
  )
  const requestCloseRef = useRef<() => void>(() => undefined)
  const openFindBarRef = useRef<(withReplace: boolean) => void>(() => undefined)
  const openGotoBarRef = useRef<() => void>(() => undefined)
  const jumpMatchRef = useRef<(direction: 'next' | 'prev', stealFocus?: boolean) => void>(
    () => undefined
  )
  const toggleWordWrapRef = useRef<() => void>(() => undefined)
  const scheduleSearchRef = useRef<(delay?: number) => void>(() => undefined)
  const queryRef = useRef('')
  const caseSensitiveRef = useRef(false)
  const findOpenRef = useRef(false)
  const dirtyRef = useRef(false)
  const savedDocRef = useRef<Text | null>(null)
  const savingRef = useRef(false)
  const loadingRef = useRef(initialLoading)
  const loadErrorRef = useRef(false)
  const lastCloseRequestRef = useRef(closeRequest)
  const searchWorkerRef = useRef<Worker | null>(null)
  const searchReqIdRef = useRef(0)
  const searchVersionRef = useRef(0)
  const searchSentVersionRef = useRef(-1)
  /*
   * 原生查找的主进程缓存键：同一文件标签固定不变，切文件重新挂载时换新键。
   * 渲染层只在这个 ref 的版次变化时把整份文档送过 IPC。
   */
  const nativeDocKeyRef = useRef<string>(
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${path}:${Math.random().toString(36).slice(2)}`
  )
  const nativeSearchAvailableRef = useRef<boolean | null>(null)
  const nativeSentVersionRef = useRef(-1)

  const [ready, setReady] = useState(false)
  const [buildMs, setBuildMs] = useState(0)
  const [loading, setLoading] = useState(initialLoading)
  const [received, setReceived] = useState(initialReceived)
  const [streamPerf, setStreamPerf] = useState({ readMs: 0, appendMs: 0 })
  const [loadError, setLoadError] = useState(false)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [justSaved, setJustSaved] = useState(false)
  const [pathCopied, setPathCopied] = useState(false)
  const [confirmClose, setConfirmClose] = useState(false)
  const [cursor, setCursor] = useState<{ line: number; col: number }>({ line: 1, col: 1 })
  const [selectionSummary, setSelectionSummary] = useState<SelectionSummary>({
    chars: 0,
    lines: 0,
    cursors: 1
  })
  const [lineCount, setLineCount] = useState(1)
  const [wordWrap, setWordWrap] = useState(false)
  const [fontSize, setFontSize] = useState(EDITOR_FONT_DEFAULT)
  const [gotoOpen, setGotoOpen] = useState(false)
  const [gotoInput, setGotoInput] = useState('')
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [replacement, setReplacement] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [matches, setMatches] = useState<EditorMatch[]>([])
  const [totalMatches, setTotalMatches] = useState(0)
  const [searchTruncated, setSearchTruncated] = useState(false)
  const [searching, setSearching] = useState(false)
  const [activeMatch, setActiveMatch] = useState(-1)
  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const outputHighlight = useSettingsStore((s) => s.settings.outputHighlight)
  const rules = useMemo(() => {
    const prefs = normalizeHighlight(outputHighlight)
    return prefs.enabled ? compileRules(prefs.rules).compiled : []
  }, [outputHighlight])
  rulesRef.current = rules
  onCloseRef.current = onClose
  onDirtyChangeRef.current = onDirtyChange
  tRef.current = t
  queryRef.current = query
  caseSensitiveRef.current = caseSensitive
  findOpenRef.current = findOpen
  loadingRef.current = loading
  loadErrorRef.current = loadError

  const isLarge = initialBytes >= LARGE_FILE_BYTES

  const applySearchResult = (positions: ArrayLike<number>, truncated: boolean): void => {
    const next: EditorMatch[] = []
    for (let i = 0; i + 1 < positions.length; i += 2) {
      next.push({ start: positions[i], end: positions[i + 1] })
    }
    setMatches(next)
    setTotalMatches(next.length)
    setSearchTruncated(truncated)
    setSearching(false)
    setActiveMatch((prev) => (prev >= next.length ? -1 : prev))
  }

  const fallbackSearch = (): void => {
    const view = viewRef.current
    const query = queryRef.current
    if (!view || !query || !findOpenRef.current) {
      setMatches([])
      setTotalMatches(0)
      setSearchTruncated(false)
      setSearching(false)
      setActiveMatch(-1)
      return
    }
    const result = findLiteralMatches(
      view.state.doc.toString(),
      query,
      caseSensitiveRef.current,
      SEARCH_LIMIT
    )
    applySearchResult(result.positions, result.truncated)
  }

  const ensureSearchWorker = (): Worker => {
    const existing = searchWorkerRef.current
    if (existing) return existing
    const worker = new Worker(new URL('../../workers/editorSearch.worker.ts', import.meta.url), {
      type: 'module'
    })
    worker.onmessage = (event: MessageEvent<SearchWorkerResponse>): void => {
      const data = event.data
      if (data.id !== searchReqIdRef.current || data.version !== searchVersionRef.current) return
      applySearchResult(data.positions, data.truncated)
    }
    worker.onerror = (): void => {
      worker.terminate()
      if (searchWorkerRef.current === worker) searchWorkerRef.current = null
      fallbackSearch()
    }
    searchWorkerRef.current = worker
    return worker
  }

  const postToWorker = (id: number, version: number, text: string | null): void => {
    try {
      ensureSearchWorker().postMessage({
        id,
        version,
        text,
        query: queryRef.current,
        caseSensitive: caseSensitiveRef.current,
        limit: SEARCH_LIMIT
      })
    } catch {
      fallbackSearch()
    }
  }

  const runSearch = (): void => {
    const view = viewRef.current
    if (!view || !findOpenRef.current || !queryRef.current) {
      setMatches([])
      setTotalMatches(0)
      setSearchTruncated(false)
      setSearching(false)
      setActiveMatch(-1)
      return
    }
    // 载入中的文档每来一块就变一次；等完整后再扫，避免把 20 次全量查找都跑一遍
    if (loadingRef.current) {
      setSearching(true)
      return
    }
    setSearching(true)
    const id = ++searchReqIdRef.current
    const version = searchVersionRef.current
    const sendText = searchSentVersionRef.current !== version
    if (sendText) searchSentVersionRef.current = version

    /*
     * 大文档优先走主进程原生索引。第一次调用如果 native 不可用，主进程会
     * 明确回 supported=false，这一次之后固定回退 Web Worker，避免每次查找
     * 都白跑一趟 IPC。小文档继续用 worker，省掉跨进程拷贝。
     */
    if (initialBytes >= LARGE_FILE_BYTES && nativeSearchAvailableRef.current !== false) {
      const text =
        nativeSentVersionRef.current !== version ? view.state.doc.toString() : null
      if (text !== null) nativeSentVersionRef.current = version
      void (async () => {
        const current = (): boolean =>
          id === searchReqIdRef.current && version === searchVersionRef.current
        let result = await call(
          window.api.editor.searchNative(
            nativeDocKeyRef.current,
            text,
            queryRef.current,
            caseSensitiveRef.current,
            SEARCH_LIMIT
          ),
          { silent: true }
        )
        if (!current()) return
        if (result?.supported) {
          nativeSearchAvailableRef.current = true
          if (!result.cached && text === null) {
            const full = view.state.doc.toString()
            nativeSentVersionRef.current = version
            result = await call(
              window.api.editor.searchNative(
                nativeDocKeyRef.current,
                full,
                queryRef.current,
                caseSensitiveRef.current,
                SEARCH_LIMIT
              ),
              { silent: true }
            )
            if (!current()) return
          }
          if (result?.supported && result.cached) {
            applySearchResult(result.positions, result.truncated)
            return
          }
        } else {
          nativeSearchAvailableRef.current = false
        }
        // 原生不可用/缓存异常：把当前完整文档交给 worker，之后不再尝试原生
        searchSentVersionRef.current = version
        postToWorker(id, version, view.state.doc.toString())
      })()
      return
    }

    postToWorker(id, version, sendText ? view.state.doc.toString() : null)
  }

  const scheduleSearch = (delay = 140): void => {
    if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
    searchTimerRef.current = setTimeout(runSearch, delay)
  }
  scheduleSearchRef.current = scheduleSearch

  const focusMatch = (index: number, list = matches, stealFocus = false): void => {
    const view = viewRef.current
    const target = list[index]
    if (!view || !target) return
    setActiveMatch(index)
    view.dispatch({
      selection: { anchor: target.start, head: target.end },
      effects: EditorView.scrollIntoView(target.start, { y: 'center' })
    })
    if (stealFocus) view.focus()
  }

  const jumpMatch = (direction: 'next' | 'prev', stealFocus = false): void => {
    const view = viewRef.current
    if (!view || matches.length === 0) return
    let index: number
    if (activeMatch >= 0 && activeMatch < matches.length) {
      index =
        direction === 'next'
          ? (activeMatch + 1) % matches.length
          : (activeMatch - 1 + matches.length) % matches.length
    } else {
      index = stepMatchIndex(matches, view.state.selection.main.head, direction)
    }
    if (index >= 0) focusMatch(index, matches, stealFocus)
  }

  const openFindBar = (withReplace: boolean): void => {
    setFindOpen(true)
    if (withReplace) setReplaceOpen(true)
    const view = viewRef.current
    const selection = view?.state.selection.main
    if (view && selection && !selection.empty) {
      const selected = view.state.sliceDoc(selection.from, selection.to)
      if (!selected.includes('\n') && selected.length <= 120) setQuery(selected)
    }
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('[data-editor-find-input]')
      input?.focus()
      input?.select()
    })
  }
  openFindBarRef.current = openFindBar

  const requestClose = (): void => {
    if (savingRef.current) return
    if (dirtyRef.current) {
      setConfirmClose(true)
      return
    }
    onCloseRef.current()
  }
  requestCloseRef.current = requestClose

  const doSave = async (
    closeAfter: boolean,
    open?: EditorTabMeta,
    overwrite?: EditorConflict
  ): Promise<boolean> => {
    const view = viewRef.current
    if (!view || savingRef.current || useSftpStore.getState().editing?.rev !== revision) return false
    if (loadingRef.current || loadErrorRef.current) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tRef.current(
          loadErrorRef.current ? 'editor.partialReadonly' : 'editor.waitLoad'
        )
      })
      return false
    }
    savingRef.current = true
    setSaving(true)
    setConfirmClose(false)
    /*
     * 保存的是这一刻的文档快照：等待回包期间用户完全可能继续输入，
     * 收尾时必须拿快照和当前文档比对，只有完全一致才能清掉脏标记，
     * 否则会把这期间敲进去、根本没写进远端的内容当成「已保存」。
     */
    const snapshot = view.state
    try {
      view.dispatch({ annotations: isolateHistory.of('full') })
      const written = await useSftpStore.getState().saveEditor(snapshot.sliceDoc(), {
        close: closeAfter, open, overwrite
      })
      /*
       * 保存期间用户已经切走/关掉这份文档：当前文档另有其人，
       * 这里不能再用旧回调去清脏或关闭，否则会误关别人正在编辑的标签。
       */
      if (!written || viewRef.current !== view || useSftpStore.getState().editing?.rev !== revision) return false
      savedDocRef.current = snapshot.doc
      if (!snapshot.doc.eq(view.state.doc)) {
        dirtyRef.current = true
        setDirty(true)
        onDirtyChangeRef.current(true)
        useToastStore.getState().push({
          kind: 'warning',
          title: tRef.current('editor.changedWhileSaving')
        })
        return false
      }
      dirtyRef.current = false
      setDirty(false)
      onDirtyChangeRef.current(false)
      if (closeAfter) {
        onCloseRef.current()
      } else if (open) {
        onConfirmPendingOpen(open)
      } else {
        setJustSaved(true)
        if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
        savedTimerRef.current = setTimeout(() => setJustSaved(false), 2000)
      }
      return true
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  saveRef.current = doSave

  const openGotoBar = (): void => {
    setContextMenu(null)
    setGotoInput(String(cursor.line))
    setGotoOpen(true)
    requestAnimationFrame(() => {
      const input = document.querySelector<HTMLInputElement>('[data-editor-goto-input]')
      input?.focus()
      input?.select()
    })
  }
  openGotoBarRef.current = openGotoBar

  const closeGoto = (): void => {
    setGotoOpen(false)
    viewRef.current?.focus()
  }

  const submitGotoLine = (): void => {
    const view = viewRef.current
    if (!view) return
    const target = parseGoToLine(gotoInput, view.state.doc.lines)
    if (!target) return
    const line = view.state.doc.line(target.line)
    const pos = Math.min(line.to, line.from + Math.max(0, target.col - 1))
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'center' })
    })
    setGotoOpen(false)
    view.focus()
  }

  const handleCopyPath = (): void => {
    void call(window.api.clip.write(path), { silent: true }).then((res) => {
      if (res === null) return
      setPathCopied(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setPathCopied(false), 1800)
    })
  }

  const selectedTextOf = (view: EditorView): string => {
    const parts: string[] = []
    for (const range of view.state.selection.ranges) {
      if (!range.empty) parts.push(view.state.sliceDoc(range.from, range.to))
    }
    return parts.join('\n')
  }

  const handleContextCopy = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    const text = selectedTextOf(view)
    if (!text) return
    void call(window.api.clip.write(text), { silent: true })
    view.focus()
  }

  const handleContextCut = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    const text = selectedTextOf(view)
    if (!text) return
    void call(window.api.clip.write(text), { silent: true })
    const changes = view.state.selection.ranges
      .filter((r) => !r.empty)
      .map((r) => ({ from: r.from, to: r.to, insert: '' }))
    if (changes.length > 0) view.dispatch({ changes, userEvent: 'delete.cut' })
    view.focus()
  }

  const handleContextPaste = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    void call(window.api.clip.read(), { silent: true }).then((text) => {
      if (!text || !viewRef.current) return
      const current = viewRef.current
      current.dispatch(current.state.replaceSelection(text))
      current.focus()
    })
  }

  const handleContextSelectAll = (): void => {
    const view = viewRef.current
    setContextMenu(null)
    if (!view) return
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } })
    view.focus()
  }

  const handleContextFindSelection = (): void => {
    setContextMenu(null)
    openFindBar(false)
  }

  const handleEditorContextMenu = (e: React.MouseEvent<HTMLDivElement>): void => {
    e.preventDefault()
    const menuW = 200
    const menuH = 220
    const x = Math.max(8, Math.min(e.clientX, window.innerWidth - menuW - 8))
    const y = Math.max(8, Math.min(e.clientY, window.innerHeight - menuH - 8))
    setContextMenu({ x, y })
  }

  toggleWordWrapRef.current = () => setWordWrap((v) => !v)
  jumpMatchRef.current = jumpMatch

  const handleReplaceOne = (): void => {
    const view = viewRef.current
    if (!view || matches.length === 0) return
    let index = activeMatch
    if (index < 0 || index >= matches.length) {
      index = stepMatchIndex(matches, view.state.selection.main.from, 'next')
    }
    const target = matches[index]
    if (!target) return
    const caret = target.start + replacement.length
    view.dispatch({
      changes: { from: target.start, to: target.end, insert: replacement },
      selection: { anchor: caret }
    })
    view.focus()
    scheduleSearchRef.current(0)
  }

  const handleReplaceAll = (): void => {
    const view = viewRef.current
    if (!view || !queryRef.current) return
    const result = findLiteralMatches(
      view.state.doc.toString(),
      queryRef.current,
      caseSensitiveRef.current,
      REPLACE_LIMIT
    )
    if (result.positions.length === 0) return
    const changes: { from: number; to: number; insert: string }[] = []
    for (let i = 0; i + 1 < result.positions.length; i += 2) {
      changes.push({
        from: result.positions[i],
        to: result.positions[i + 1],
        insert: replacement
      })
    }
    view.dispatch({
      changes
    })
    view.focus()
    setActiveMatch(-1)
    if (result.truncated) {
      useToastStore.getState().push({
        kind: 'warning',
        title: t('editor.replaceLimit', { count: REPLACE_LIMIT })
      })
    }
    scheduleSearchRef.current(0)
  }

  const closeFind = (): void => {
    setFindOpen(false)
    viewRef.current?.focus()
  }

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let destroyed = false
    let resizeObserver: ResizeObserver | undefined
    let raf = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    let cursorRaf = 0
    let lineRaf = 0

    const queueCursor = (): void => {
      if (cursorRaf) return
      cursorRaf = requestAnimationFrame(() => {
        cursorRaf = 0
        const view = viewRef.current
        if (!view) return
        const head = view.state.selection.main.head
        const line = view.state.doc.lineAt(head)
        const next = { line: line.number, col: head - line.from + 1 }
        setCursor((prev) =>
          prev.line === next.line && prev.col === next.col ? prev : next
        )
        const nextSel = summarizeSelection(view.state.selection.ranges, (pos) =>
          view.state.doc.lineAt(pos).number
        )
        setSelectionSummary((prev) =>
          prev.chars === nextSel.chars &&
          prev.lines === nextSel.lines &&
          prev.cursors === nextSel.cursors
            ? prev
            : nextSel
        )
      })
    }

    const queueLineCount = (): void => {
      if (lineRaf) return
      lineRaf = requestAnimationFrame(() => {
        lineRaf = 0
        const view = viewRef.current
        if (view) setLineCount(view.state.doc.lines)
      })
    }

    const updateListener = EditorView.updateListener.of((update) => {
      const remote = update.transactions.some(
        (tr) => tr.annotation(remoteAppend) === true
      )
      if (update.docChanged) {
        searchVersionRef.current++
        if (!remote) {
          // 记录一次真实用户编辑：Store 用它区分「读取/保存开始后是否又改过」
          useSftpStore.getState().noteEditorEdit()
          const nextDirty = !savedDocRef.current?.eq(update.state.doc)
          if (nextDirty !== dirtyRef.current) {
            dirtyRef.current = nextDirty
            setDirty(nextDirty)
            onDirtyChangeRef.current(nextDirty)
          }
        }
        queueLineCount()
        if (!remote && findOpenRef.current) scheduleSearchRef.current(160)
      }
      if (!remote && (update.selectionSet || update.docChanged)) queueCursor()
    })

    const customKeys = [
      {
        key: 'Mod-s',
        preventDefault: true,
        run: () => {
          void saveRef.current(false)
          return true
        }
      },
      {
        key: 'Mod-f',
        preventDefault: true,
        run: () => {
          openFindBarRef.current(false)
          return true
        }
      },
      {
        key: 'Mod-h',
        preventDefault: true,
        run: () => {
          openFindBarRef.current(true)
          return true
        }
      },
      {
        key: 'Mod-g',
        preventDefault: true,
        run: () => {
          openGotoBarRef.current()
          return true
        }
      },
      {
        key: 'Mod-d',
        preventDefault: true,
        run: selectNextOccurrence
      },
      {
        key: 'Alt-z',
        preventDefault: true,
        run: () => {
          toggleWordWrapRef.current()
          return true
        }
      },
      {
        key: 'F3',
        preventDefault: true,
        run: () => {
          jumpMatchRef.current('next', false)
          return true
        }
      },
      {
        key: 'Shift-F3',
        preventDefault: true,
        run: () => {
          jumpMatchRef.current('prev', false)
          return true
        }
      }
    ]

    const build = (): void => {
      if (destroyed || !host) return
      const started = performance.now()
      const state = EditorState.create({
        doc: initialContentRef.current,
        extensions: [
          ...(initialLineSeparator ? [EditorState.lineSeparator.of(initialLineSeparator)] : []),
          EditorState.allowMultipleSelections.of(true),
          EditorState.tabSize.of(2),
          lineNumbers(),
          highlightActiveLineGutter(),
          highlightActiveLine(),
          highlightSpecialChars(),
          drawSelection(),
          history(),
          keymap.of([...customKeys, ...defaultKeymap, ...historyKeymap, indentWithTab]),
          updateListener,
          editorTheme,
          horizontalExtentExtension(),
          selectionMatchExtension(),
          bracketMatchExtension(),
          EditorView.contentAttributes.of({
            spellcheck: 'false',
            autocorrect: 'off',
            autocapitalize: 'off',
            'aria-label': path
          }),
          configHighlightExtension(path, initialBytes),
          rulesCompartmentRef.current.of(logHighlightExtension(rulesRef.current)),
          searchCompartmentRef.current.of([]),
          wrapCompartmentRef.current.of([]),
          fontCompartmentRef.current.of(editorFontTheme(EDITOR_FONT_DEFAULT))
        ]
      })
      const view = new EditorView({ state, parent: host })
      savedDocRef.current = state.doc
      viewRef.current = view
      host.dataset.buildMs = String(Math.round(performance.now() - started))
      setBuildMs(Math.round(performance.now() - started))
      setLineCount(state.doc.lines)
      setReady(true)
      const head = state.selection.main.head
      const line = state.doc.lineAt(head)
      setCursor({ line: line.number, col: head - line.from + 1 })
      resizeObserver = new ResizeObserver(() => view.requestMeasure())
      resizeObserver.observe(host)
      requestAnimationFrame(() => {
        if (!destroyed) view.focus()
      })
    }

    raf = requestAnimationFrame(() => {
      timer = setTimeout(build, 0)
    })

    return () => {
      destroyed = true
      if (raf) cancelAnimationFrame(raf)
      if (timer) clearTimeout(timer)
      if (cursorRaf) cancelAnimationFrame(cursorRaf)
      if (lineRaf) cancelAnimationFrame(lineRaf)
      resizeObserver?.disconnect()
      viewRef.current?.destroy()
      viewRef.current = null
    }
    // 组件按 sessionId:path 重新挂载；文档只在挂载时交给 CodeMirror。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: rulesCompartmentRef.current.reconfigure(logHighlightExtension(rules))
    })
  }, [rules])

  const activeMatchRange =
    findOpen && activeMatch >= 0 && activeMatch < matches.length ? matches[activeMatch] : null
  const activeMatchStart = activeMatchRange?.start ?? -1
  const activeMatchEnd = activeMatchRange?.end ?? -1

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    const activeRange =
      activeMatchStart >= 0 && activeMatchEnd > activeMatchStart
        ? { start: activeMatchStart, end: activeMatchEnd }
        : null
    view.dispatch({
      effects: searchCompartmentRef.current.reconfigure(
        searchHighlightExtension(findOpen ? query : '', caseSensitive, activeRange)
      )
    })
  }, [ready, findOpen, query, caseSensitive, activeMatchStart, activeMatchEnd])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: wrapCompartmentRef.current.reconfigure(wordWrap ? EditorView.lineWrapping : [])
    })
  }, [ready, wordWrap])

  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({
      effects: fontCompartmentRef.current.reconfigure(editorFontTheme(fontSize))
    })
  }, [ready, fontSize])

  useEffect(() => {
    if (!contextMenu) return
    const close = (): void => setContextMenu(null)
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  /*
   * 后台流式拉取剩余内容。
   *
   * 串行申请下一块，主进程按需读 SFTP —— 天然形成背压，不会一次性把 20MB
   * 塞进渲染进程。第 1 块之外的所有内容都不触发脏标记/撤销历史。
   */
  useEffect(() => {
    if (!streamId || !ready) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let readMs = 0
    let appendMs = 0
    const pause = (): Promise<void> =>
      new Promise((resolve) => {
        timer = setTimeout(resolve, 40)
      })

    const pull = async (): Promise<void> => {
      while (!cancelled) {
        const readStarted = performance.now()
        const chunk = await call(window.api.sftp.readTextChunk(streamId), {
          silent: true
        })
        const readDone = performance.now()
        if (cancelled) return
        if (!chunk) {
          loadingRef.current = false
          loadErrorRef.current = true
          setLoading(false)
          setLoadError(true)
          useSftpStore.getState().finishEditorStream(streamId)
          useToastStore.getState().push({
            kind: 'error',
            title: tRef.current('editor.loadError')
          })
          return
        }
        const view = viewRef.current
        if (!view) return
        // 用户正在输入法组词时先让路，避免远端追加事务打断组合串
        while (view.composing && !cancelled) await pause()
        if (cancelled) return
        if (chunk.content) {
          savedDocRef.current = savedDocRef.current?.append(view.state.toText(chunk.content)) ?? null
          view.dispatch({
            changes: { from: view.state.doc.length, insert: chunk.content },
            annotations: remoteAppend.of(true)
          })
        }
        const appendDone = performance.now()
        readMs += readDone - readStarted
        appendMs += appendDone - readDone
        setReceived(chunk.received)
        if (chunk.done) {
          /*
           * 最后一次 dispatch 的 lineCount 原本要等 rAF 才更新，而 loading=0
           * 会立刻触发渲染 —— 测试和用户都会先看到少一行的旧值。收尾时同步算一次。
           */
          setLineCount(view.state.doc.lines)
          loadingRef.current = false
          setLoading(false)
          useSftpStore.getState().finishEditorStream(streamId)
          setReceived(initialBytes)
          setStreamPerf({ readMs: Math.round(readMs), appendMs: Math.round(appendMs) })
          return
        }
      }
    }

    void pull()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
      void call(window.api.sftp.cancelReadText(streamId), { silent: true })
    }
  }, [streamId, ready, initialBytes])

  useEffect(() => {
    if (!findOpen) {
      setMatches([])
      setTotalMatches(0)
      setSearchTruncated(false)
      setActiveMatch(-1)
      return
    }
    scheduleSearchRef.current(120)
  }, [findOpen, query, caseSensitive])

  useEffect(() => {
    // 载入完成：之前被挡住的查找现在补跑一次
    if (!loading && findOpen) scheduleSearchRef.current(0)
  }, [loading, findOpen])

  useEffect(() => {
    if (!active || !ready) return
    const raf = requestAnimationFrame(() => {
      const view = viewRef.current
      if (!view) return
      view.requestMeasure()
      // 补做后台期间被推迟的横向宽度回收（空 measure 不会通知插件）
      view.dispatch({ effects: syncHorizontalExtentEffect.of(undefined) })
      view.focus()
    })
    return () => cancelAnimationFrame(raf)
  }, [active, ready])

  useEffect(() => {
    if (closeRequest === lastCloseRequestRef.current) return
    lastCloseRequestRef.current = closeRequest
    requestCloseRef.current()
  }, [closeRequest])

  useEffect(() => {
    if (!active) return
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || isImeComposing(e) || e.keyCode === 229) return
      const mod = e.ctrlKey || e.metaKey
      if (e.key === 'F3' && !mod && !e.altKey) {
        if (findOpenRef.current || queryRef.current) {
          e.preventDefault()
          e.stopPropagation()
          if (!findOpenRef.current) setFindOpen(true)
          jumpMatchRef.current(e.shiftKey ? 'prev' : 'next', false)
        }
        return
      }
      if (e.altKey && !mod && !e.shiftKey && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.stopPropagation()
        toggleWordWrapRef.current()
        return
      }
      if (!mod || e.altKey) return
      const key = e.key.toLowerCase()
      if (key === 's') {
        e.preventDefault()
        e.stopPropagation()
        void saveRef.current(false)
      } else if (key === 'f') {
        e.preventDefault()
        e.stopPropagation()
        openFindBarRef.current(false)
      } else if (key === 'h') {
        e.preventDefault()
        e.stopPropagation()
        openFindBarRef.current(true)
      } else if (key === 'g') {
        e.preventDefault()
        e.stopPropagation()
        openGotoBarRef.current()
      } else if (key === '=' || key === '+') {
        e.preventDefault()
        e.stopPropagation()
        setFontSize((s) => clampEditorFontSize(s + 1))
      } else if (key === '-') {
        e.preventDefault()
        e.stopPropagation()
        setFontSize((s) => clampEditorFontSize(s - 1))
      } else if (key === '0') {
        e.preventDefault()
        e.stopPropagation()
        setFontSize(EDITOR_FONT_DEFAULT)
      }
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [active])

  useOverlayEscape(active && (contextMenu !== null || gotoOpen || findOpen || confirmClose), () => {
    if (contextMenu !== null) {
      setContextMenu(null)
      return
    }
    if (confirmClose) {
      setConfirmClose(false)
      return
    }
    if (gotoOpen) {
      closeGoto()
      return
    }
    if (findOpen) closeFind()
  })

  useEffect(() => {
    const nativeDocKey = nativeDocKeyRef.current
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current)
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      searchWorkerRef.current?.terminate()
      searchWorkerRef.current = null
      // 关闭编辑器立刻归还 Rust 堆上的索引，不等 V8 GC。
      void call(window.api.editor.evict(nativeDocKey), { silent: true })
    }
  }, [])

  const displayMatchIdx =
    matches.length === 0
      ? 0
      : activeMatch >= 0 && activeMatch < matches.length
        ? activeMatch + 1
        : 0

  const hasSelection = selectionSummary.chars > 0
  const hasSingleLineSelection = (() => {
    const view = viewRef.current
    if (!view || !hasSelection) return false
    const main = view.state.selection.main
    if (main.empty || main.to - main.from > 120) return false
    return !view.state.sliceDoc(main.from, main.to).includes('\n')
  })()
  const eolLabel = initialLineSeparator === '\r\n' ? 'CRLF' : 'LF'

  const handleFindInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      jumpMatch(e.shiftKey ? 'prev' : 'next', false)
    }
  }

  const handleGotoInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      submitGotoLine()
    }
  }

  const handleReplaceInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>): void => {
    if (isImeComposing(e)) return
    if (e.key === 'Enter') {
      e.preventDefault()
      handleReplaceOne()
    }
  }

  return (
    <div
      data-editor-pane=""
      data-editor-bytes={String(initialBytes)}
      data-editor-lines={String(lineCount)}
      data-editor-dirty={dirty ? '1' : '0'}
      data-editor-active={active ? '1' : '0'}
      data-editor-pending={pendingOpen ? '1' : '0'}
      data-editor-read-ms={String(readMs)}
      data-editor-read-mode={readMode ?? ''}
      data-editor-fallback-reason={fallbackReason ?? ''}
      data-editor-build-ms={String(buildMs)}
      data-editor-loading={loading ? '1' : '0'}
      data-editor-received={String(received)}
      data-editor-load-error={loadError ? '1' : '0'}
      data-editor-stream-read-ms={String(streamPerf.readMs)}
      data-editor-stream-append-ms={String(streamPerf.appendMs)}
      className="flex h-full min-h-0 flex-col bg-app"
    >
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
        <FileText size={13} className="shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink" title={path}>
          {path}
        </span>
        <button
          type="button"
          data-editor-copy-path=""
          className="btn-icon h-6 w-6 shrink-0"
          title={pathCopied ? t('editor.pathCopied') : t('editor.copyPath')}
          onClick={handleCopyPath}
        >
          {pathCopied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
        </button>
        {isLarge && (
          <span className="shrink-0 rounded border border-edge bg-app px-1.5 py-0.5 text-3xs text-ink-3">
            {t('editor.largeFile')}
          </span>
        )}
        <span
          className="shrink-0 rounded border border-edge bg-app px-1.5 py-0.5 font-mono text-3xs uppercase text-ink-3"
          title={t('editor.encoding')}
        >
          {encoding}
        </span>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            data-editor-wrap-toggle=""
            className={`btn-icon h-6 w-6 ${wordWrap ? 'bg-active text-accent' : ''}`}
            title={t('editor.wordWrap')}
            onClick={() => setWordWrap((v) => !v)}
          >
            <WrapText size={13} />
          </button>
          <button
            type="button"
            data-editor-goto-toggle=""
            className={`btn-icon h-6 w-6 ${gotoOpen ? 'bg-active text-ink' : ''}`}
            title={t('editor.gotoLineTitle')}
            onClick={() => (gotoOpen ? closeGoto() : openGotoBar())}
          >
            <CornerDownLeft size={13} />
          </button>
          <button
            type="button"
            className={`btn-icon h-6 w-6 ${findOpen ? 'bg-active text-ink' : ''}`}
            title={`${t('editor.find')} (Ctrl+F)`}
            onClick={() => (findOpen ? closeFind() : openFindBar(false))}
          >
            <Search size={13} />
          </button>
          <button
            type="button"
            className={`btn-icon h-6 w-6 ${findOpen && replaceOpen ? 'bg-active text-ink' : ''}`}
            title={`${t('editor.replaceOne')} (Ctrl+H)`}
            onClick={() => openFindBar(true)}
          >
            <Replace size={13} />
          </button>
          <button
            type="button"
            className="btn-icon h-6 w-6"
            title={t('editor.reload')}
            onClick={onReload}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className="btn-icon h-6 w-6"
            title={t('editor.close')}
            onClick={requestClose}
          >
            <X size={13} />
          </button>
        </div>
      </div>

      {conflict && (
        <div
          data-editor-conflict-bar=""
          className="flex h-8 shrink-0 items-center gap-2 border-b border-warning/50 bg-warning/10 px-3 text-2xs text-warning"
        >
          <AlertTriangle size={12} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {t('files.ui.editor.conflictConfirm', { path })}
          </span>
          <button className="btn h-6 px-2 text-2xs" onClick={() => void doSave(conflict.close, conflict.open, conflict)}>
            {t('files.ui.editor.conflictOverwrite')}
          </button>
          <button className="btn h-6 px-2 text-2xs" onClick={() => onResolveConflict('reload', conflict)}>
            {t('files.ui.editor.conflictReload')}
          </button>
          <button className="btn h-6 px-2 text-2xs" onClick={() => onResolveConflict('cancel', conflict)}>
            {t('files.ui.editor.conflictCancel')}
          </button>
        </div>
      )}

      {(loading || loadError) && (
        <div
          data-editor-load-banner=""
          className="flex h-7 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3 text-2xs text-ink-3"
        >
          {loading ? (
            <Loader2 size={12} className="shrink-0 animate-spin text-accent" />
          ) : (
            <AlertTriangle size={12} className="shrink-0 text-warning" />
          )}
          <span className="min-w-0 flex-1 truncate">
            {loading
              ? t('editor.loadingProgress', {
                  loaded: formatBytes(received),
                  total: formatBytes(initialBytes)
                })
              : t('editor.loadError')}
          </span>
          {/*
            * 无压缩直读兼容通道的轻提示：只在 sftp 模式出现，
            * 一行 h-7 内不改变工具栏高度，也不抢进度文字的主位。
            */}
          {loading && readMode === 'sftp' && (
            <span
              className="shrink-0 text-3xs text-ink-3/70"
              title={t('editor.sftpChannelTitle')}
            >
              {t('editor.sftpChannel')}
            </span>
          )}
          {loading && (
            <span className="h-1 w-28 shrink-0 overflow-hidden rounded-full bg-edge">
              <span
                className="block h-full bg-accent"
                style={{
                  width: `${initialBytes > 0 ? Math.min(100, Math.round((received / initialBytes) * 100)) : 0}%`
                }}
              />
            </span>
          )}
        </div>
      )}

      {pendingOpen && (
        <div
          data-editor-pending-bar=""
          className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
        >
          <span className="flex min-w-0 items-center gap-1.5 text-ink">
            <AlertTriangle size={13} className="shrink-0 text-warning" />
            <span className="min-w-0 truncate" title={pendingOpen.path}>
              {t('editor.pendingOpen', { path: pendingOpen.path })}
            </span>
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={onCancelPendingOpen}
            >
              {t('editor.keepEditing')}
            </button>
            <button
              type="button"
              className="btn h-6 px-2 text-2xs text-danger"
              onClick={() => onConfirmPendingOpen(pendingOpen)}
            >
              {t('editor.discardOpen')}
            </button>
            <button
              type="button"
              className="btn btn-primary h-6 px-2 text-2xs"
              disabled={saving}
              onClick={() => void doSave(false, pendingOpen)}
            >
              {t('editor.saveAndOpen')}
            </button>
          </div>
        </div>
      )}

      {gotoOpen && (
        <div
          data-editor-goto-bar=""
          className="flex shrink-0 items-center gap-1.5 border-b border-edge bg-panel px-3 py-2 text-xs"
        >
          <CornerDownLeft size={12} className="shrink-0 text-ink-3" />
          <input
            data-editor-goto-input=""
            value={gotoInput}
            onChange={(e) => setGotoInput(e.target.value)}
            onKeyDown={handleGotoInputKeyDown}
            placeholder={t('editor.gotoLinePlaceholder', { max: lineCount })}
            className="input h-6 flex-1 font-mono text-2xs"
          />
          <button
            type="button"
            className="btn btn-primary h-6 px-2 text-2xs"
            disabled={!parseGoToLine(gotoInput, lineCount)}
            onClick={submitGotoLine}
          >
            {t('editor.gotoAction')}
          </button>
          <button
            type="button"
            className="btn-icon h-6 w-6"
            title={t('editor.closeFind')}
            onClick={closeGoto}
          >
            <X size={13} />
          </button>
        </div>
      )}

      {findOpen && (
        <div className="flex shrink-0 flex-col gap-1.5 border-b border-edge bg-panel px-3 py-2 text-xs">
          <div className="flex items-center gap-1.5">
            <Search size={12} className="shrink-0 text-ink-3" />
            <input
              data-editor-find-input=""
              value={query}
              onChange={(e) => {
                setQuery(e.target.value)
                setActiveMatch(-1)
              }}
              onKeyDown={handleFindInputKeyDown}
              placeholder={t('editor.findPlaceholder')}
              className="input h-6 flex-1 font-mono text-2xs"
            />
            <button
              type="button"
              className={`btn h-6 px-1.5 font-mono text-2xs ${caseSensitive ? 'btn-primary' : ''}`}
              title={t('editor.caseSensitive')}
              onClick={() => {
                setCaseSensitive((value) => !value)
                setActiveMatch(-1)
              }}
            >
              Aa
            </button>
            <span
              data-editor-find-status=""
              className="min-w-14 text-center font-mono text-2xs text-ink-3"
            >
              {searching
                ? t('editor.searching')
                : query
                  ? matches.length > 0
                    ? displayMatchIdx > 0
                      ? t('editor.matchOf', {
                          current: displayMatchIdx,
                          total: totalMatches
                        }) + (searchTruncated ? '+' : '')
                      : t('editor.matchCount', {
                          total: `${totalMatches}${searchTruncated ? '+' : ''}`
                        })
                    : t('editor.noMatch')
                  : ''}
            </span>
            <button
              type="button"
              className="btn-icon h-6 w-6"
              data-editor-find-prev=""
              disabled={matches.length === 0}
              title={t('editor.prevMatch')}
              onClick={() => jumpMatch('prev')}
            >
              <ChevronUp size={13} />
            </button>
            <button
              type="button"
              className="btn-icon h-6 w-6"
              data-editor-find-next=""
              disabled={matches.length === 0}
              title={t('editor.nextMatch')}
              onClick={() => jumpMatch('next')}
            >
              <ChevronDown size={13} />
            </button>
            <button
              type="button"
              className="btn-icon h-6 w-6"
              title={t('editor.closeFind')}
              onClick={closeFind}
            >
              <X size={13} />
            </button>
          </div>
          {replaceOpen && (
            <div className="flex items-center gap-1.5">
              <Replace size={12} className="shrink-0 text-ink-3" />
              <input
                value={replacement}
                onChange={(e) => setReplacement(e.target.value)}
                onKeyDown={handleReplaceInputKeyDown}
                placeholder={t('editor.replacePlaceholder')}
                className="input h-6 flex-1 font-mono text-2xs"
              />
              <button
                type="button"
                className="btn h-6 px-2 text-2xs"
                disabled={matches.length === 0}
                onClick={handleReplaceOne}
              >
                {t('editor.replaceOne')}
              </button>
              <button
                type="button"
                className="btn h-6 px-2 text-2xs"
                disabled={matches.length === 0}
                onClick={handleReplaceAll}
              >
                {t('editor.replaceAll')}
              </button>
            </div>
          )}
        </div>
      )}

      {confirmClose && (
        <div
          data-editor-close-confirm=""
          className="flex shrink-0 items-center justify-between gap-2 border-b border-edge bg-warning/10 px-3 py-2 text-xs"
        >
          <span className="flex items-center gap-1.5 text-ink">
            <AlertTriangle size={13} className="shrink-0 text-warning" />
            {t('editor.dirtyPrompt')}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              className="btn h-6 px-2 text-2xs"
              onClick={() => setConfirmClose(false)}
            >
              {t('editor.keepEditing')}
            </button>
            <button
              type="button"
              data-editor-discard-close=""
              className="btn h-6 px-2 text-2xs text-danger"
              onClick={onClose}
            >
              {t('editor.discardClose')}
            </button>
            <button
              type="button"
              className="btn btn-primary h-6 px-2 text-2xs"
              disabled={saving}
              onClick={() => void doSave(true)}
            >
              {t('editor.saveAndClose')}
            </button>
          </div>
        </div>
      )}

      <div className="relative min-h-0 flex-1" onContextMenu={handleEditorContextMenu}>
        <div ref={hostRef} data-editor-host="" className="h-full w-full overflow-hidden" />
        {!ready && (
          <div className="absolute inset-0 flex items-center justify-center gap-2 bg-app text-xs text-ink-3">
            <Loader2 size={14} className="animate-spin" />
            {t('editor.loading')}
          </div>
        )}
      </div>

      {contextMenu && (
        <div
          role="menu"
          data-editor-context-menu=""
          className="fixed z-50 w-48 rounded-md border border-edge bg-panel py-1 text-xs shadow-pop"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover disabled:cursor-default disabled:opacity-40"
            disabled={!hasSelection}
            onClick={handleContextCopy}
          >
            <span>{t('editor.menu.copy')}</span>
            <span className="font-mono text-3xs text-ink-3">Ctrl+C</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover disabled:cursor-default disabled:opacity-40"
            disabled={!hasSelection}
            onClick={handleContextCut}
          >
            <span>{t('editor.menu.cut')}</span>
            <span className="font-mono text-3xs text-ink-3">Ctrl+X</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover"
            onClick={handleContextPaste}
          >
            <span>{t('editor.menu.paste')}</span>
            <span className="font-mono text-3xs text-ink-3">Ctrl+V</span>
          </button>
          <div className="my-1 border-t border-edge-soft" />
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover"
            onClick={handleContextSelectAll}
          >
            <span>{t('editor.menu.selectAll')}</span>
            <span className="font-mono text-3xs text-ink-3">Ctrl+A</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover disabled:cursor-default disabled:opacity-40"
            disabled={!hasSingleLineSelection}
            onClick={handleContextFindSelection}
          >
            <span>{t('editor.menu.findSelection')}</span>
            <span className="font-mono text-3xs text-ink-3">Ctrl+F</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full items-center justify-between gap-4 px-3 py-1.5 text-left text-ink hover:bg-hover"
            onClick={openGotoBar}
          >
            <span>{t('editor.menu.gotoLine')}</span>
            <span className="font-mono text-3xs text-ink-3">Ctrl+G</span>
          </button>
        </div>
      )}

      <div className="flex h-8 shrink-0 items-center gap-2.5 border-t border-edge-soft bg-panel px-3 text-2xs text-ink-3">
        <button
          type="button"
          className="rounded px-1 py-0.5 font-mono text-ink-3 hover:bg-hover hover:text-ink"
          title={t('editor.gotoLineTitle')}
          onClick={openGotoBar}
        >
          {t('editor.lineCol', { line: cursor.line, col: cursor.col })}
        </button>
        {selectionSummary.chars > 0 && (
          <span data-editor-selection="" className="shrink-0 font-mono text-accent">
            {selectionSummary.lines > 1
              ? t('editor.selectedCharsLines', {
                  chars: selectionSummary.chars,
                  lines: selectionSummary.lines
                })
              : t('editor.selectedChars', { chars: selectionSummary.chars })}
            {selectionSummary.cursors > 1
              ? ` · ${t('editor.cursorsCount', { count: selectionSummary.cursors })}`
              : ''}
          </span>
        )}
        <span className="font-mono">{t('editor.linesTotal', { count: lineCount })}</span>
        <span data-editor-eol="" className="font-mono text-ink-3" title={t('editor.lineEnding')}>
          {eolLabel}
        </span>
        {fontSize !== EDITOR_FONT_DEFAULT && (
          <button
            type="button"
            className="rounded px-1 py-0.5 font-mono text-ink-3 hover:bg-hover hover:text-ink"
            title={t('editor.fontSizeReset', { size: fontSize })}
            onClick={() => setFontSize(EDITOR_FONT_DEFAULT)}
          >
            {fontSize}px
          </button>
        )}
        <span className="font-mono text-ink-3">
          {loading
            ? `${formatBytes(received)} / ${formatBytes(initialBytes)}`
            : formatBytes(initialBytes)}
        </span>
        <span className="min-w-0 flex-1 truncate">
          {t('files.ui.editor.bakPrefix')}
          <span className="font-mono">.bak</span>
        </span>
        {dirty && <span className="shrink-0 text-warning">{t('files.ui.editor.unsaved')}</span>}
        {!dirty && justSaved && <span className="shrink-0 text-success">{t('editor.saved')}</span>}
        <button type="button" className="btn h-6 px-2 text-2xs" disabled={saving} onClick={requestClose}>
          {t('editor.close')}
        </button>
        <button
          type="button"
          className="btn h-6 px-2 text-2xs"
          disabled={saving || loading || loadError || !dirty}
          title={loading || loadError ? t('editor.waitLoad') : 'Ctrl+S'}
          onClick={() => void doSave(false)}
        >
          {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
          {saving ? t('editor.saving') : t('editor.save')}
        </button>
        <button
          type="button"
          className="btn btn-primary h-6 px-2 text-2xs"
          disabled={saving || loading || loadError}
          title={loading || loadError ? t('editor.waitLoad') : undefined}
          onClick={() => void doSave(true)}
        >
          <Save size={12} />
          {t('editor.saveAndClose')}
        </button>
      </div>
    </div>
  )
}
