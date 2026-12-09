import { RangeSetBuilder, StateEffect, type Extension } from '@codemirror/state'
import {
  Decoration,
  ViewPlugin,
  type DecorationSet,
  type EditorView,
  type ViewUpdate
} from '@codemirror/view'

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

export const syncHorizontalExtentEffect = StateEffect.define<void>()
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

export function horizontalExtentExtension(): Extension {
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
