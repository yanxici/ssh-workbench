import type * as React from 'react'
import { useMemo, useRef } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual'
import { keepFocused, LIST_PAD, ROW_EST, rowKey, type MutRef, type TreeNode } from './explorerHelpers'

export interface ExplorerVirtual {
  scrollRef: React.RefObject<HTMLDivElement | null>
  rowEls: MutRef<Map<string, HTMLElement>>
  focusKeyRef: MutRef<string | null>
  pendingFocusRef: MutRef<string | null>
  listRows: TreeNode[]
  vrow: Virtualizer<HTMLDivElement, Element>
  focusRowAt: (idx: number) => void
  moveFocus: (fromIdx: number, delta: 1 | -1) => void
}

/*
 * 虚拟滚动。原来截断到 300 行再给「展开更多」按钮：几千项的目录要么看不全，
 * 要么点了之后一次性铺满卡主线程。窗口化后 DOM 里只有视口附近几十行。
 *
 * 行高用 measureElement 实测而不是写死：标准密度会把 file-row-cv 拉到 28px，
 * 写死 24 会让行互相压住。必须放在「未连接」的早退之前（hooks 顺序）。
 */
export function useExplorerVirtual(
  filteredRows: TreeNode[] | null,
  setSelected: (path: string | null) => void
): ExplorerVirtual {
  const scrollRef = useRef<HTMLDivElement>(null)
  /** 已挂载的可聚焦行：键盘导航时按 key 找 DOM，避免对任意路径做 CSS 转义 */
  const rowEls = useRef(new Map<string, HTMLElement>())
  /** 当前持有键盘焦点的行 key（见 keepFocused） */
  const focusKeyRef = useRef<string | null>(null)
  /** 键盘导航的目标行尚未挂载时记在这里，挂载那一刻再 focus */
  const pendingFocusRef = useRef<string | null>(null)
  const listRows = useMemo(() => filteredRows ?? [], [filteredRows])
  const rowIndex = useMemo(() => {
    const m = new Map<string, number>()
    listRows.forEach((r, i) => m.set(rowKey(r), i))
    return m
  }, [listRows])
  const vrow = useVirtualizer({
    count: listRows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_EST,
    getItemKey: (i) => (listRows[i] ? rowKey(listRows[i]) : i),
    paddingStart: LIST_PAD,
    paddingEnd: LIST_PAD,
    overscan: 8,
    rangeExtractor: (range) =>
      keepFocused(defaultRangeExtractor(range), rowIndex.get(focusKeyRef.current ?? ''))
  })

  /** 键盘移焦：虚拟列表可能未挂载目标行，先 scrollToIndex 并记 pendingFocusRef，挂载后立即补焦 */
  const focusRowAt = (idx: number): void => {
    const target = listRows[idx]
    if (!target || target.error) return
    const targetKey = rowKey(target)
    focusKeyRef.current = targetKey
    setSelected(target.file.path)
    vrow.scrollToIndex(idx, { align: 'auto' })
    const el = rowEls.current.get(targetKey)
    if (el) {
      pendingFocusRef.current = null
      el.focus({ preventScroll: true })
    } else {
      pendingFocusRef.current = targetKey
    }
  }

  const moveFocus = (fromIdx: number, delta: 1 | -1): void => {
    for (let i = fromIdx + delta; i >= 0 && i < listRows.length; i += delta) {
      if (!listRows[i].error) {
        focusRowAt(i)
        return
      }
    }
  }

  return { scrollRef, rowEls, focusKeyRef, pendingFocusRef, listRows, vrow, focusRowAt, moveFocus }
}
