import { describe, it, expect } from 'vitest'
import { detectShortcutConflicts, checkSingleConflict } from '@/lib/shortcutConflict'
import type { ShortcutMap } from '@shared/types'

describe('detectShortcutConflicts', () => {
  it('detects no conflicts when all shortcuts are unique', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'Ctrl+K',
      newConnection: 'Ctrl+N',
      settings: 'Ctrl+,'
    }
    expect(detectShortcutConflicts(shortcuts)).toEqual([])
  })

  it('detects conflicts in same scope (global)', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'Ctrl+K',
      newConnection: 'Ctrl+K'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts.length).toBe(1)
    expect(conflicts[0].combo).toBe('Ctrl+K')
    expect(conflicts[0].scope).toBe('global')
    expect(conflicts[0].actions.map((a) => a.id)).toContain('commandCenter')
    expect(conflicts[0].actions.map((a) => a.id)).toContain('newConnection')
  })

  it('detects conflicts in same scope (terminal)', () => {
    const shortcuts: ShortcutMap = {
      terminalSearch: 'Ctrl+F',
      terminalCopy: 'Ctrl+F'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts.length).toBe(1)
    expect(conflicts[0].combo).toBe('Ctrl+F')
    expect(conflicts[0].scope).toBe('terminal')
  })

  it('allows duplicate keys across different scopes (not a conflict)', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'Ctrl+F',
      terminalSearch: 'Ctrl+F'
    }
    expect(detectShortcutConflicts(shortcuts)).toEqual([])
  })

  it('normalizes case and modifier order', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'ctrl+shift+k',
      newConnection: 'Shift+Ctrl+K'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts.length).toBe(1)
    expect(conflicts[0].combo).toBe('Ctrl+Shift+K')
  })

  it('handles Cmd/Meta as Ctrl equivalent', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'Ctrl+K',
      newConnection: 'Cmd+K'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts.length).toBe(1)
  })

  it('handles Alt/Option equivalence', () => {
    const shortcuts: ShortcutMap = {
      toggleCommandRail: 'Ctrl+Alt+B',
      togglePanel: 'Ctrl+Option+B'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts.length).toBe(1)
  })

  it('handles multiple conflicts', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'Ctrl+K',
      newConnection: 'Ctrl+K',
      settings: 'Ctrl+K',
      terminalSearch: 'Ctrl+F',
      terminalCopy: 'Ctrl+F'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts.length).toBe(2)
    const globalConflict = conflicts.find((c) => c.scope === 'global')
    const terminalConflict = conflicts.find((c) => c.scope === 'terminal')
    expect(globalConflict?.actions.length).toBe(3)
    expect(terminalConflict?.actions.length).toBe(2)
  })

  it('uses defaults when shortcuts map is undefined', () => {
    const conflicts = detectShortcutConflicts(undefined)
    expect(conflicts).toEqual([])
  })

  it('ignores invalid shortcuts (unparseable)', () => {
    const shortcuts: ShortcutMap = {
      commandCenter: 'invalid',
      newConnection: 'Ctrl+N'
    }
    const conflicts = detectShortcutConflicts(shortcuts)
    expect(conflicts).toEqual([])
  })
})

describe('checkSingleConflict', () => {
  const shortcuts: ShortcutMap = {
    commandCenter: 'Ctrl+K',
    newConnection: 'Ctrl+N',
    terminalSearch: 'Ctrl+F',
    terminalCopy: 'Ctrl+C'
  }

  it('detects conflict with existing global shortcut', () => {
    const conflict = checkSingleConflict('Ctrl+K', 'settings', shortcuts, 'global')
    expect(conflict).not.toBe(null)
    expect(conflict?.id).toBe('commandCenter')
    expect(conflict?.scope).toBe('global')
  })

  it('detects conflict with existing terminal shortcut', () => {
    const conflict = checkSingleConflict('Ctrl+F', 'terminalPaste', shortcuts, 'terminal')
    expect(conflict).not.toBe(null)
    expect(conflict?.id).toBe('terminalSearch')
    expect(conflict?.scope).toBe('terminal')
  })

  it('excludes the action being edited', () => {
    const conflict = checkSingleConflict('Ctrl+K', 'commandCenter', shortcuts, 'global')
    expect(conflict).toBe(null)
  })

  it('allows duplicate key in different scope', () => {
    const conflict = checkSingleConflict('Ctrl+F', 'settings', shortcuts, 'global')
    expect(conflict).toBe(null)
  })

  it('defaults to global scope when not specified', () => {
    const conflict = checkSingleConflict('Ctrl+K', 'terminalSearch', shortcuts)
    expect(conflict).not.toBe(null)
    expect(conflict?.id).toBe('commandCenter')
  })

  it('normalizes input before checking', () => {
    const conflict = checkSingleConflict('ctrl+k', 'settings', shortcuts, 'global')
    expect(conflict?.id).toBe('commandCenter')
  })

  it('handles Cmd as Ctrl', () => {
    const conflict = checkSingleConflict('Cmd+K', 'settings', shortcuts, 'global')
    expect(conflict?.id).toBe('commandCenter')
  })

  it('handles modifier order variations', () => {
    const shortcutsWithAlt: ShortcutMap = {
      toggleCommandRail: 'Ctrl+Alt+B'
    }
    const conflict = checkSingleConflict('Alt+Ctrl+B', 'togglePanel', shortcutsWithAlt, 'global')
    expect(conflict?.id).toBe('toggleCommandRail')
  })

  it('returns null for invalid combo', () => {
    const conflict = checkSingleConflict('invalid', 'settings', shortcuts, 'global')
    expect(conflict).toBe(null)
  })

  it('returns null when no conflict found', () => {
    const conflict = checkSingleConflict('Ctrl+Z', 'settings', shortcuts, 'global')
    expect(conflict).toBe(null)
  })

  it('handles undefined shortcuts map (falls back to defaults)', () => {
    const conflict = checkSingleConflict('Ctrl+K', 'settings', undefined, 'global')
    expect(conflict).not.toBe(null)
    expect(conflict?.id).toBe('commandCenter')
    expect(conflict?.scope).toBe('global')
  })

  it('returns null for non-conflicting key when shortcuts undefined', () => {
    const conflict = checkSingleConflict('Ctrl+Alt+Shift+Z', 'settings', undefined, 'global')
    expect(conflict).toBe(null)
  })

  it('handles special keys (ArrowLeft, Tab, comma)', () => {
    const shortcutsSpecial: ShortcutMap = {
      paneLeft: 'Ctrl+Alt+ArrowLeft',
      nextTab: 'Ctrl+Tab',
      settings: 'Ctrl+,'
    }
    expect(checkSingleConflict('Ctrl+Alt+ArrowLeft', 'paneRight', shortcutsSpecial, 'global')?.id).toBe('paneLeft')
    expect(checkSingleConflict('Ctrl+Tab', 'closeTab', shortcutsSpecial, 'global')?.id).toBe('nextTab')
    expect(checkSingleConflict('Ctrl+,', 'commandCenter', shortcutsSpecial, 'global')?.id).toBe('settings')
  })
})
