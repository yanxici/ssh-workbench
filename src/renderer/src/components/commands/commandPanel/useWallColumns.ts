import { useEffect, useRef, useState } from 'react'
import { wallColumns } from '@/lib/commandWall'
import type { DomRef } from '@/lib/domRef'

/**
 * 命令墙宽度 → 列数。
 *
 * 用 ResizeObserver 而不是监听 window resize：命令栏宽度由分隔条拖动决定，
 * 窗口尺寸不变时它照样会变。首帧宽度为 0，wallColumns 回退 4 列，
 * 不会出现「先渲染窄列再跳宽」的闪动。
 */
export function useWallColumns(): { wallRef: DomRef<HTMLDivElement>; cols: number } {
  const wallRef = useRef<HTMLDivElement>(null)
  const [wallWidth, setWallWidth] = useState(0)
  useEffect(() => {
    const el = wallRef.current
    if (!el) return
    setWallWidth(el.clientWidth)
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) setWallWidth(entry.contentRect.width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return { wallRef, cols: wallColumns(wallWidth) }
}
