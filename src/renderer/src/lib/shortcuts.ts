import type { ShortcutAction, ShortcutMap } from '@shared/types'
import { tNow } from '../i18n/core'

/**
 * 快捷键解析与匹配（纯工具，渲染层用）。
 * 约定格式："Ctrl+N" / "Ctrl+Shift+W" / "Ctrl+Alt+B" 等（修饰键 + 单键）。
 */

export const SHORTCUT_ACTIONS: Array<{ id: ShortcutAction; label: string; default: string }> = [
  {
    id: 'commandCenter',
    get label() {
      return tNow('common.shortcut.commandCenter')
    },
    default: 'Ctrl+K'
  },
  {
    id: 'newConnection',
    get label() {
      return tNow('common.shortcut.newConnection')
    },
    default: 'Ctrl+N'
  },
  {
    id: 'settings',
    get label() {
      return tNow('common.shortcut.settings')
    },
    default: 'Ctrl+,'
  },
  {
    id: 'togglePanel',
    get label() {
      return tNow('common.shortcut.togglePanel')
    },
    default: 'Ctrl+B'
  },
  // 命令栏在窗口右侧，和侧边栏是两个独立的开合目标，
  // 快捷键也要分开 —— 共用一个键会让人分不清「收起的是哪一块」。
  {
    id: 'toggleCommandRail',
    get label() {
      return tNow('common.shortcut.toggleCommandRail')
    },
    default: 'Ctrl+Alt+B'
  },
  // 专注模式：把左右两栏一起收掉，只留工作区。
  {
    id: 'toggleZen',
    get label() {
      return tNow('common.shortcut.toggleZen')
    },
    default: 'Ctrl+Shift+Z'
  },
  {
    id: 'nextTab',
    get label() {
      return tNow('common.shortcut.nextTab')
    },
    default: 'Ctrl+Tab'
  },
  {
    id: 'closeTab',
    get label() {
      return tNow('common.shortcut.closeTab')
    },
    default: 'Ctrl+Shift+W'
  },
  {
    id: 'newTerminal',
    get label() {
      return tNow('common.shortcut.newTerminal')
    },
    default: 'Ctrl+Shift+T'
  },
  {
    id: 'terminalSearch',
    get label() {
      return tNow('common.shortcut.terminalSearch')
    },
    default: 'Ctrl+F'
  },
  {
    id: 'terminalCopy',
    get label() {
      return tNow('common.shortcut.terminalCopy')
    },
    default: 'Ctrl+C'
  },
  {
    id: 'terminalPaste',
    get label() {
      return tNow('common.shortcut.terminalPaste')
    },
    default: 'Ctrl+V'
  },
  /*
   * 分屏之间移动焦点。用 Ctrl+Alt+方向键而不是 Ctrl+方向键：
   * 后者在终端里是「按词移动光标」，bash/readline 重度使用者离不开它。
   */
  {
    id: 'paneLeft',
    get label() {
      return tNow('common.shortcut.paneLeft')
    },
    default: 'Ctrl+Alt+ArrowLeft'
  },
  {
    id: 'paneRight',
    get label() {
      return tNow('common.shortcut.paneRight')
    },
    default: 'Ctrl+Alt+ArrowRight'
  },
  {
    id: 'paneUp',
    get label() {
      return tNow('common.shortcut.paneUp')
    },
    default: 'Ctrl+Alt+ArrowUp'
  },
  {
    id: 'paneDown',
    get label() {
      return tNow('common.shortcut.paneDown')
    },
    default: 'Ctrl+Alt+ArrowDown'
  }
]

/** 归一化：把用户输入/存储的字符串解析为可比较的结构 */
export function parseShortcut(combo: string): {
  ctrl: boolean
  shift: boolean
  alt: boolean
  key: string
} | null {
  const raw = combo.trim().toLowerCase()
  /*
   * "Ctrl++" 的最后一个 + 是键本身而不是分隔符。
   * 直接按 + 切会把键切成空串，于是整条快捷键解析失败、永远匹配不上。
   */
  const plusKey = raw.endsWith('++')
  const parts = (plusKey ? raw.slice(0, -1) : raw).split(/[+_\s]+/).filter(Boolean)
  /*
   * Cmd / Meta 与 Ctrl 等价。
   * 匹配侧用的是 e.ctrlKey || e.metaKey（macOS 上用户按的是 ⌘），
   * 解析侧若不认，'Cmd+K' 会退化成「裸 k」—— 一按 k 就触发命令中心。
   */
  const ctrl =
    parts.includes('ctrl') ||
    parts.includes('control') ||
    parts.includes('cmd') ||
    parts.includes('meta') ||
    parts.includes('command')
  const shift = parts.includes('shift')
  const alt = parts.includes('alt') || parts.includes('option')
  const keyPart = plusKey
    ? '+'
    : parts.find(
        (p) => !['ctrl', 'control', 'shift', 'alt', 'option', 'meta', 'cmd', 'command'].includes(p)
      )
  if (!keyPart) return null
  return { ctrl, shift, alt, key: keyPart }
}

/** 判断一个键盘事件是否命中某快捷键 */
export function matchShortcut(
  e: KeyboardEvent,
  combo: string
): { ctrl: boolean; shift: boolean; alt: boolean; key: string } | null {
  const parsed = parseShortcut(combo)
  if (!parsed) return null
  const key = e.key.toLowerCase()
  const ctrl = e.ctrlKey || e.metaKey
  if (ctrl !== parsed.ctrl || e.shiftKey !== parsed.shift || e.altKey !== parsed.alt) return null
  if (key !== parsed.key) return null
  return parsed
}

/**
 * 判断是否命中某快捷键，但**忽略 Shift**。
 * 用于「正向/反向成对」的动作：nextTab 配的是 Ctrl+Tab，用户按 Ctrl+Shift+Tab
 * 是同一动作的反向。精确比对会因为 shift 不匹配直接返回 null，
 * 导致反向分支永远走不到。
 */
export function matchShortcutIgnoringShift(
  e: KeyboardEvent,
  combo: string
): { ctrl: boolean; shift: boolean; alt: boolean; key: string } | null {
  const parsed = parseShortcut(combo)
  if (!parsed) return null
  const key = e.key.toLowerCase()
  const ctrl = e.ctrlKey || e.metaKey
  if (ctrl !== parsed.ctrl || e.altKey !== parsed.alt) return null
  if (key !== parsed.key) return null
  return parsed
}

/** 解析设置里的快捷键映射，缺失项回退默认值 */
export function resolveShortcuts(map: ShortcutMap | undefined): Record<ShortcutAction, string> {
  const out = {} as Record<ShortcutAction, string>
  for (const action of SHORTCUT_ACTIONS) {
    out[action.id] = map?.[action.id] || action.default
  }
  return out
}
/* ------------------------------------------------------------------ *
 *  动作作用域（阶段 4）
 * ------------------------------------------------------------------ */

/**
 * 每个动作属于哪个作用域。
 *
 * 作用域决定了「重复是否算冲突」：同作用域重复是真冲突，
 * 跨作用域重复不算（终端聚焦时以终端为准）。详见 shortcutConflict.ts。
 */
export type ShortcutScope = 'global' | 'terminal'

export const SHORTCUT_SCOPE: Record<ShortcutAction, ShortcutScope> = {
  commandCenter: 'global',
  newConnection: 'global',
  settings: 'global',
  togglePanel: 'global',
  toggleCommandRail: 'global',
  toggleZen: 'global',
  nextTab: 'global',
  closeTab: 'global',
  newTerminal: 'global',
  terminalSearch: 'terminal',
  terminalCopy: 'terminal',
  terminalPaste: 'terminal',
  paneLeft: 'global',
  paneRight: 'global',
  paneUp: 'global',
  paneDown: 'global'
}
