import { useSessionStore } from '@/stores/sessionStore'
import { useSplitStore } from '@/stores/splitStore'
import { layoutPaneTree, leafIds, neighbor } from '@/lib/paneTree'

/**
 * 把焦点移到当前分屏格的相邻格。
 *
 * 完全没有分屏时返回 false —— 调用方据此决定**不吃掉**这次按键：
 * Ctrl+Alt+←/→ 在没有分屏的终端里本来就是「按词移动光标」的常见绑定，
 * 单格时拦下来会莫名其妙没反应。
 * 相邻格的计算放在 paneTree 里按矩形算，不读 DOM rect ——
 * 隐藏标签 display:none 时量不到尺寸，读 DOM 会立刻退化。
 */
export function focusSiblingPane(dir: 'left' | 'right' | 'up' | 'down'): boolean {
  const { activeId, setActive } = useSessionStore.getState()
  if (!activeId) return false
  const { trees } = useSplitStore.getState()
  for (const node of Object.values(trees)) {
    if (!leafIds(node).includes(activeId)) continue
    const target = neighbor(layoutPaneTree(node).rects, activeId, dir)
    if (!target) return false
    setActive(target)
    return true
  }
  return false
}
