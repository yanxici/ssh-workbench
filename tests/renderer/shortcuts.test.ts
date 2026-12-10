import { describe, test, expect } from 'vitest'
import {
  parseShortcut,
  matchShortcut,
  matchShortcutIgnoringShift,
  resolveShortcuts,
  SHORTCUT_ACTIONS
} from '@/lib/shortcuts'

/** 最小 KeyboardEvent 替身：纯函数只读这 5 个字段 */
function ev(key: string, { ctrl = false, shift = false, alt = false, meta = false } = {}) {
  return { key, ctrlKey: ctrl, shiftKey: shift, altKey: alt, metaKey: meta } as unknown as Parameters<
    typeof matchShortcut
  >[0]
}

describe('shortcuts: parseShortcut', () => {
  test('解析 Ctrl+Shift+W', () => {
    const p = parseShortcut('Ctrl+Shift+W')
    expect(p).toBeTruthy()
    expect(p?.ctrl).toBe(true)
    expect(p?.shift).toBe(true)
    expect(p?.alt).toBe(false)
    expect(p?.key).toBe('w')
  })

  test('解析 Ctrl+, 单键', () => {
    const p = parseShortcut('Ctrl+,')
    expect(p?.key).toBe(',')
  })

  test('容错空格与 control 别名', () => {
    const p = parseShortcut('control + alt + b')
    expect(p).toBeTruthy()
    expect(p?.ctrl).toBe(true)
    expect(p?.alt).toBe(true)
    expect(p?.key).toBe('b')
  })

  test('空串返回 null', () => {
    expect(parseShortcut('')).toBeNull()
  })

  test('只有修饰键返回 null', () => {
    expect(parseShortcut('Ctrl+Shift')).toBeNull()
  })
})

describe('shortcuts: matchShortcut', () => {
  test('Ctrl+F 命中 Ctrl+F', () => {
    expect(matchShortcut(ev('f', { ctrl: true }), 'Ctrl+F')).toBeTruthy()
  })

  test('Ctrl+Shift+F 不命中 Ctrl+F (shift 精确比对)', () => {
    expect(matchShortcut(ev('f', { ctrl: true, shift: true }), 'Ctrl+F')).toBeNull()
  })

  test('Ctrl+F 不命中 Ctrl+Shift+F', () => {
    expect(matchShortcut(ev('f', { ctrl: true }), 'Ctrl+Shift+F')).toBeNull()
  })

  test('meta 视作 ctrl (mac)', () => {
    expect(matchShortcut(ev('f', { meta: true }), 'Ctrl+F')).toBeTruthy()
  })

  test('alt 不同不命中', () => {
    expect(matchShortcut(ev('f', { ctrl: true, alt: true }), 'Ctrl+F')).toBeNull()
  })
})

describe('shortcuts: matchShortcutIgnoringShift', () => {
  const nextTabCombo = 'Ctrl+Tab'

  test('Ctrl+Tab 命中 nextTab', () => {
    expect(matchShortcut(ev('Tab', { ctrl: true }), nextTabCombo)).toBeTruthy()
  })

  test('Ctrl+Shift+Tab 不命中精确匹配', () => {
    expect(matchShortcut(ev('Tab', { ctrl: true, shift: true }), nextTabCombo)).toBeNull()
  })

  test('Ctrl+Shift+Tab 命中「忽略 Shift」版', () => {
    expect(matchShortcutIgnoringShift(ev('Tab', { ctrl: true, shift: true }), nextTabCombo)).toBeTruthy()
  })

  test('Ctrl+Tab 也命中「忽略 Shift」版', () => {
    expect(matchShortcutIgnoringShift(ev('Tab', { ctrl: true }), nextTabCombo)).toBeTruthy()
  })

  test('Ctrl+Alt+Tab 不被「忽略 Shift」误命中', () => {
    expect(matchShortcutIgnoringShift(ev('Tab', { ctrl: true, alt: true }), nextTabCombo)).toBeNull()
  })

  test('无修饰的 Tab 不被命中', () => {
    expect(matchShortcutIgnoringShift(ev('Tab'), nextTabCombo)).toBeNull()
  })

  test('Ctrl+Shift+Q 不命中 Ctrl+Tab', () => {
    expect(matchShortcutIgnoringShift(ev('q', { ctrl: true, shift: true }), nextTabCombo)).toBeNull()
  })
})

describe('shortcuts: resolveShortcuts', () => {
  test('未配置时全部回退默认值', () => {
    const map = resolveShortcuts(undefined)
    for (const action of SHORTCUT_ACTIONS) {
      expect(map[action.id]).toBe(action.default)
    }
  })

  test('自定义 terminalSearch 生效', () => {
    const map = resolveShortcuts({ terminalSearch: 'Ctrl+G' })
    expect(map.terminalSearch).toBe('Ctrl+G')
  })

  test('其余项仍回退默认', () => {
    const map = resolveShortcuts({ terminalSearch: 'Ctrl+G' })
    expect(map.closeTab).toBe('Ctrl+Shift+W')
  })

  test('newTerminal 默认 Ctrl+Shift+T', () => {
    const map = resolveShortcuts(undefined)
    expect(map.newTerminal).toBe('Ctrl+Shift+T')
    expect(matchShortcut(ev('T', { ctrl: true, shift: true }), map.newTerminal!)).toBeTruthy()
  })

  test('动作表包含终端三项', () => {
    for (const id of ['terminalSearch', 'terminalCopy', 'terminalPaste'] as const) {
      expect(SHORTCUT_ACTIONS.some((a) => a.id === id)).toBe(true)
    }
  })
})
