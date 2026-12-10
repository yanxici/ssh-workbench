import type * as React from 'react'
import { useCallback, useMemo, useRef } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Virtualizer } from '@tanstack/react-virtual'
import type { RemoteFile } from '@shared/types'
import { remoteDirname } from '@/lib/utils'
import { keepFocused, LIST_PAD, ROW_EST, rowKey, type FlatRow } from './treeHelpers'

export interface TreeNavigationState {
  scrollRef: React.RefObject<HTMLDivElement | null>
  virtualizer: Virtualizer<HTMLDivElement, Element>
  navigate: (idx: number, key: string) => void
  onFocusRow: (f: RemoteFile) => void
}

/** 虚拟滚动 + 键盘导航：焦点行常驻渲染集合，方向键跳过非文件行 */
export function useTreeNavigation({
  rows,
  openDirs,
  toggleDir,
  focusPath,
  setFocusPath,
  setSelected
}: {
  rows: FlatRow[]
  openDirs: Set<string>
  toggleDir: (p: string) => void
  focusPath: string | null
  setFocusPath: (p: string | null) => void
  setSelected: (f: RemoteFile | null) => void
}): TreeNavigationState {
  const scrollRef = useRef<HTMLDivElement>(null)

  const focusIdx = useMemo(
    () =>
      focusPath === null
        ? -1
        : rows.findIndex((r) => r.kind === 'file' && r.file.path === focusPath),
    [rows, focusPath]
  )
  const focusIdxRef = useRef(focusIdx)
  focusIdxRef.current = focusIdx

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_EST,
    getItemKey: (i) => rowKey(rows[i]),
    overscan: 12,
    paddingStart: LIST_PAD,
    paddingEnd: LIST_PAD,
    rangeExtractor: (range) => keepFocused(defaultRangeExtractor(range), focusIdxRef.current)
  })

  /**
   * 键盘移焦：先让焦点行进入渲染集合（keepFocused 兜底），滚到可见，
   * 再在下一帧把 DOM 焦点交给该行。按 path 二次校验，防止这一帧里行数组变了焦点落错行。
   */
  const focusRow = useCallback(
    (idx: number): void => {
      const row = rows[idx]
      if (!row || row.kind !== 'file') return
      const path = row.file.path
      setFocusPath(path)
      setSelected(row.file)
      virtualizer.scrollToIndex(idx, { align: 'auto' })
      requestAnimationFrame(() => {
        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-row-index="${idx}"]`)
        if (el && el.dataset.path === path) el.focus({ preventScroll: true })
      })
    },
    [rows, virtualizer, setFocusPath, setSelected]
  )

  const navigate = useCallback(
    (idx: number, key: string): void => {
      const row = rows[idx]
      if (!row || row.kind !== 'file') return
      const step = (dir: 1 | -1): void => {
        for (let i = idx + dir; i >= 0 && i < rows.length; i += dir) {
          if (rows[i].kind === 'file') {
            focusRow(i)
            return
          }
        }
      }
      const isDir = row.file.type === 'directory'
      const open = isDir && openDirs.has(row.file.path)
      if (key === 'ArrowDown') step(1)
      else if (key === 'ArrowUp') step(-1)
      else if (key === 'ArrowRight') {
        if (isDir && !open) toggleDir(row.file.path)
        else if (open) step(1)
      } else if (key === 'ArrowLeft') {
        if (open) toggleDir(row.file.path)
        else {
          const parent = remoteDirname(row.file.path)
          const pIdx = rows.findIndex((r) => r.kind === 'file' && r.file.path === parent)
          if (pIdx >= 0) focusRow(pIdx)
        }
      }
    },
    [rows, openDirs, toggleDir, focusRow]
  )

  const onFocusRow = useCallback(
    (f: RemoteFile): void => {
      setFocusPath(f.path)
    },
    [setFocusPath]
  )

  return { scrollRef, virtualizer, navigate, onFocusRow }
}
