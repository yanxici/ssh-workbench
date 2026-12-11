import type * as React from 'react'
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode
} from 'react'
import { createPortal } from 'react-dom'
import { cn } from '@/lib/utils'
import { useOverlayEscape } from '@/lib/overlayKeys'
import { useExitTransition } from '@/lib/useExitTransition'

/* ------------------------------------------------------------------ *
 *  右键菜单
 * ------------------------------------------------------------------ */

export interface MenuEntry {
  label: string
  icon?: ReactNode
  danger?: boolean
  disabled?: boolean
  separatorBefore?: boolean
  onClick: () => void
}

export function ContextMenu({
  x,
  y,
  items,
  onClose
}: {
  x: number
  y: number
  items: MenuEntry[]
  onClose: () => void
}): React.JSX.Element | null {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ x, y })

  /*
   * 关菜单要先播完退场动画：调用方几乎都是 {menu && <ContextMenu/>} 这类条件挂载，
   * 一旦 onClose 立刻清状态，组件当场被卸载，pop-out 永远来不及画一帧。
   * 所以内部先置 closing，动画跑完（mounted 变 false）再真正通知外面卸载。
   * motion-off 时 useExitTransition 不走计时器，直接卸载。
   */
  const [closing, setClosing] = useState(false)
  // 连续右键在别处重开菜单时，调用方往往复用同一个 <ContextMenu> 实例：
  // 上一次 mousedown 置上的 closing 必须随新坐标/新条目复位，避免新菜单 120ms 后被秒关。
  const [prevAnchor, setPrevAnchor] = useState({ x, y, items })
  if (prevAnchor.x !== x || prevAnchor.y !== y || prevAnchor.items !== items) {
    setPrevAnchor({ x, y, items })
    if (closing) setClosing(false)
  }
  const { mounted, exiting } = useExitTransition(!closing)
  const requestClose = useCallback(() => setClosing(true), [])
  useEffect(() => {
    if (!mounted && closing) onClose()
  }, [mounted, closing, onClose])

  // 越界修正：贴边时向内翻转
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    let nx = x
    let ny = y
    if (nx + rect.width > window.innerWidth - 8) nx = Math.max(8, window.innerWidth - rect.width - 8)
    if (ny + rect.height > window.innerHeight - 8)
      ny = Math.max(8, window.innerHeight - rect.height - 8)
    setPos({ x: nx, y: ny })
  }, [x, y])

  useEffect(() => {
    const close = (): void => requestClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('blur', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('blur', close)
    }
  }, [requestClose])
  // Esc 走统一弹层栈：菜单开着时只关菜单，不会顺手把下层弹窗也关掉；退场中立即交出栈顶
  useOverlayEscape(!closing, requestClose)

  /*
   * 必须 portal 到 body，直接原地渲染是"菜单能弹出但点了没反应"的根因。
   *
   * 这个组件的绝大多数调用点都在标题栏里（标签右键、连接右键、终端右键……），
   * 而标题栏挂着 `-webkit-app-region: drag`。Chromium 会把 drag 区内的鼠标消息
   * 交给窗口管理器做拖窗，子元素只有显式声明 `no-drag` 才收得到。`position: fixed`
   * 只改绘制位置、不改 DOM 归属 —— 菜单在视觉上飞出了标题栏，DOM 上仍是 drag 区的
   * 后代，于是每一颗按钮的 mouseup 都被吞掉：hover 有反馈，点击零效果。
   * （TabBar.tsx 顶部的历史注释记录过同一个坑：滚动条挂在 drag-region 里拖不动。）
   *
   * portal 到 body 之后，整棵菜单彻底脱离任何 drag 子树；再叠一层 `no-drag` 是给
   * 万一将来有调用点把 body 自身设成 drag 的兜底，代价为零。
   */
  return createPortal(
    <div
      ref={ref}
      className={cn('menu no-drag', exiting && 'menu-exit')}
      style={{ left: pos.x, top: pos.y }}
      onMouseDown={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.preventDefault()}
    >
      {items.map((item, i) => (
        <Fragment key={i}>
          {item.separatorBefore && <div className="menu-sep" />}
          <button
            type="button"
            className={cn('menu-item', item.danger && 'menu-item-danger')}
            disabled={item.disabled}
            onClick={() => {
              requestClose()
              item.onClick()
            }}
          >
            <span className="flex h-3.5 w-3.5 items-center justify-center text-ink-3">
              {item.icon}
            </span>
            {item.label}
          </button>
        </Fragment>
      ))}
    </div>,
    document.body
  )
}

/** 右键菜单状态管理 */
export function useContextMenu<T>(): {
  menu: { x: number; y: number; target: T } | null
  openMenu: (e: MouseEvent, target: T) => void
  closeMenu: () => void
} {
  const [menu, setMenu] = useState<{ x: number; y: number; target: T } | null>(null)
  /*
   * 回调必须定住身份：菜单状态每天都挂在 effect 的依赖里（换会话要 closeMenu），
   * 每次都新建函数会让那个 effect 每渲染一次就重跑一遍，等于把状态反复重置。
   */
  const openMenu = useCallback((e: MouseEvent, target: T) => {
    e.preventDefault()
    e.stopPropagation()
    setMenu({ x: e.clientX, y: e.clientY, target })
  }, [])
  const closeMenu = useCallback(() => setMenu(null), [])
  return { menu, openMenu, closeMenu }
}
