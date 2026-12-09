import type * as React from 'react'
import type { Command } from '@shared/types'
import { sameScope, type RankedCommand, type Scope, type ScopeEntry } from '@/lib/commandSearch'
import { isImeComposing } from '@/lib/ime'
import { WALL_COLS } from './constants'

/**
 * 命令中心容器上的键盘处理：↑↓←→ / Home / End 导航、↵ 执行、Ctrl+↵ 编辑、
 * Tab 切范围、Ctrl+D 收藏。纯函数，状态由调用方以 setter 形式注入。
 */
export function handleCenterKeyDown(
  e: React.KeyboardEvent,
  ctx: {
    wallMode: boolean
    displayList: RankedCommand[]
    active: Command | null
    scopes: ScopeEntry[]
    scope: Scope
    setCursor: (next: number | ((c: number) => number)) => void
    setScope: (next: Scope) => void
    onEditActive: (c: Command) => void
    runActive: () => void
    togglePin: (id: string) => void
  }
): void {
  const { wallMode, displayList, active, scopes, scope, setCursor, setScope } = ctx
  // 输入法组合态：Enter 是确认候选词，不是「执行」。事件从搜索框冒泡上来，必须在这里挡。
  if (isImeComposing(e)) return
  const mod = e.ctrlKey || e.metaKey

  /*
   * Esc 不在这里处理：容器上的 onKeyDown 比上层的 ContextMenu / ConfirmDialog
   * 更早执行，一旦在这里 preventDefault 就会把子层的 Esc 一起吃掉 ——
   * 变量框开着时按 Esc，关掉的是整个命令中心，子层还挂在那里。
   * 交给 overlayKeys 的栈：谁在最上层谁关，逐个退。
   */
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    // 按钮墙是 3 列网格，↓ 走一格 = 视觉上跨一行。
    // 列数写在 WALL_COLS 里，改列数时这里跟着改，否则键盘会和视觉错位。
    const step = wallMode ? WALL_COLS : 1
    setCursor((c) =>
      displayList.length === 0 ? 0 : (c + step) % displayList.length
    )
    return
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault()
    const step = wallMode ? WALL_COLS : 1
    setCursor((c) =>
      displayList.length === 0
        ? 0
        : (c - step + displayList.length * 2) % displayList.length
    )
    return
  }
  if (wallMode && (e.key === 'ArrowRight' || e.key === 'ArrowLeft')) {
    e.preventDefault()
    const step = e.key === 'ArrowRight' ? 1 : -1
    setCursor((c) =>
      displayList.length === 0
        ? 0
        : (c + step + displayList.length) % displayList.length
    )
    return
  }
  if (e.key === 'Home' && displayList.length > 0) {
    e.preventDefault()
    setCursor(0)
    return
  }
  if (e.key === 'End' && displayList.length > 0) {
    e.preventDefault()
    setCursor(displayList.length - 1)
    return
  }
  if (e.key === 'Enter') {
    e.preventDefault()
    if (!active) return
    if (mod) {
      // Ctrl+↵ = 编辑这条命令
      ctx.onEditActive(active)
    } else {
      ctx.runActive()
    }
    return
  }
  if (e.key === 'Tab') {
    // Tab 在范围索引里循环切换（不用鼠标也能换分组）
    e.preventDefault()
    const idx = scopes.findIndex((s) => sameScope(s.scope, scope))
    const dir = e.shiftKey ? -1 : 1
    const next = scopes[(idx + dir + scopes.length) % scopes.length]
    if (next) {
      setScope(next.scope)
      setCursor(0)
    }
    return
  }
  if (mod && e.key.toLowerCase() === 'd') {
    e.preventDefault()
    if (active) ctx.togglePin(active.id)
  }
}
