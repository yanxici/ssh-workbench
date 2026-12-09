import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent
} from 'react'
import type { DomRef } from '@/lib/domRef'
import { MIN_THUMB } from './constants'

export interface TabStripScroll {
  stripRef: DomRef<HTMLDivElement>
  overflow: boolean
  trackW: number
  thumbW: number
  thumbX: number
  startThumbDrag: (e: ReactMouseEvent<HTMLDivElement>) => void
  onTrackDown: (e: ReactMouseEvent<HTMLDivElement>) => void
}

/**
 * 标签条横向滚动：原生条隐藏，改为自绘滑块。
 *
 * tabCount 只用作「溢出状态可能变了」的信号 —— 标签增减与窗口缩放
 * 都会改变溢出状态，两个都要监听。
 */
export function useTabStripScroll(tabCount: number): TabStripScroll {
  const stripRef = useRef<HTMLDivElement | null>(null)
  const [scroll, setScroll] = useState({ left: 0, width: 0, view: 0 })

  const syncScroll = useCallback((): void => {
    const el = stripRef.current
    if (!el) return
    setScroll({ left: el.scrollLeft, width: el.clientWidth, view: el.scrollWidth })
  }, [])

  /* 标签增减、窗口缩放都会改变溢出状态，两个都监听 */
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    syncScroll()
    el.addEventListener('scroll', syncScroll, { passive: true })
    const ro = new ResizeObserver(syncScroll)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', syncScroll)
      ro.disconnect()
    }
  }, [syncScroll, tabCount])

  /*
   * 滚轮 → 横向滚动。
   * 必须用原生监听器：React 的 onWheel 走的是非 passive 绑定的上层委托，
   * 在部分 Chromium 版本上与滚动链路抢时序，preventDefault 会失效并连带页面抖动。
   */
  useEffect(() => {
    const el = stripRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      const max = el.scrollWidth - el.clientWidth
      if (max <= 0) return
      const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX
      if (!delta) return
      const next = Math.min(max, Math.max(0, el.scrollLeft + delta))
      if (next === el.scrollLeft) return
      e.preventDefault()
      el.scrollLeft = next
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const maxScroll = Math.max(0, scroll.view - scroll.width)
  const overflow = maxScroll > 1
  const trackW = scroll.width
  const thumbW = overflow
    ? Math.max(MIN_THUMB, Math.round((scroll.width / scroll.view) * trackW))
    : 0
  const thumbX = overflow && trackW > thumbW ? (scroll.left / maxScroll) * (trackW - thumbW) : 0

  /* 拖 thumb：按位移比例换算成 scrollLeft，同时把 thumb 的拖拽与窗口拖拽隔离 */
  const startThumbDrag = (e: ReactMouseEvent<HTMLDivElement>): void => {
    const el = stripRef.current
    if (!el || !overflow) return
    e.preventDefault()
    e.stopPropagation()
    const startX = e.clientX
    const startLeft = el.scrollLeft
    const travel = trackW - thumbW
    if (travel <= 0) return
    const onMove = (ev: MouseEvent): void => {
      const ratio = (ev.clientX - startX) / travel
      el.scrollLeft = Math.min(maxScroll, Math.max(0, startLeft + ratio * maxScroll))
    }
    const onUp = (): void => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  /* 点击轨道空白处：翻页 */
  const onTrackDown = (e: ReactMouseEvent<HTMLDivElement>): void => {
    const el = stripRef.current
    if (!el || !overflow) return
    const rect = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - rect.left
    if (x >= thumbX && x <= thumbX + thumbW) return
    el.scrollLeft = Math.min(maxScroll, Math.max(0, el.scrollLeft + (x < thumbX ? -1 : 1) * trackW * 0.8))
  }

  return { stripRef, overflow, trackW, thumbW, thumbX, startThumbDrag, onTrackDown }
}
