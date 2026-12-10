import { describe, it, expect } from 'vitest'
import type { AccentTone } from '@/lib/commandWall'
import {
  wallColumns,
  wallCardWidth,
  wallStep,
  wrapIndex,
  accentTone,
  accentClass,
  WALL_COLS_FALLBACK
} from '@/lib/commandWall'

describe('wallColumns', () => {
  it('derives columns from width', () => {
    expect(wallColumns(0)).toBe(4)
    expect(wallColumns(NaN)).toBe(4)
    expect(wallColumns(340)).toBe(3)
    expect(wallColumns(359)).toBe(3)
    expect(wallColumns(360)).toBe(4)
    expect(wallColumns(400)).toBe(4)
    expect(wallColumns(479)).toBe(4)
    expect(wallColumns(480)).toBe(5)
    expect(wallColumns(600)).toBe(5)
  })

  it('is monotonic non-decreasing', () => {
    let prev = wallColumns(340)
    for (let w = 340; w <= 600; w += 10) {
      const cur = wallColumns(w)
      expect(cur).toBeGreaterThanOrEqual(prev)
      prev = cur
    }
  })
})

describe('wallCardWidth', () => {
  it('computes card width', () => {
    const w400 = wallCardWidth(400, wallColumns(400))
    expect(Math.round(w400)).toBe(94)
    expect(Math.round(w400)).not.toBe(125)
    expect(Math.round(wallCardWidth(340, wallColumns(340)))).toBe(107)
    expect(Math.round(wallCardWidth(400, 0))).toBe(Math.round(wallCardWidth(400, WALL_COLS_FALLBACK)))
    expect(wallCardWidth(10, 5)).toBeGreaterThanOrEqual(0)
  })
})

describe('wallStep', () => {
  it('steps by column count', () => {
    expect(wallStep('ArrowDown', 4)).toBe(4)
    expect(wallStep('ArrowUp', 4)).toBe(-4)
    expect(wallStep('ArrowDown', 3)).toBe(3)
    expect(wallStep('ArrowDown', 5)).toBe(5)
    expect(wallStep('ArrowDown', 4)).not.toBe(3)
    expect(wallStep('ArrowRight', 4)).toBe(1)
    expect(wallStep('ArrowLeft', 4)).toBe(-1)
    expect(wallStep('Enter', 4)).toBe(0)
  })
})

describe('wrapIndex', () => {
  it('wraps around', () => {
    expect(wrapIndex(3, 4, 5)).toBe(2)
    expect(wrapIndex(1, -4, 5)).toBe(2)
    expect(wrapIndex(3, 1, 0)).toBe(0)
    expect(wrapIndex(0, 5, 1)).toBe(0)
    for (let i = -20; i < 20; i++) {
      const v = wrapIndex(i, i * 3, 7)
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThan(7)
    }
  })
})

describe('accentTone / accentClass', () => {
  it('follows priority confirm > pinned > vars > none', () => {
    const base = { confirmRequired: false, variables: [] }
    const ip = [{ name: 'ip', type: 'text' as const }]
    expect(accentTone(base, false)).toBe('none')
    expect(accentTone(base, true)).toBe('pinned')
    expect(accentTone({ confirmRequired: false, variables: ip }, false)).toBe('vars')
    expect(accentTone({ confirmRequired: true, variables: [] }, true)).toBe('confirm')
    expect(accentTone({ confirmRequired: true, variables: ip }, false)).toBe('confirm')
    expect(accentTone({ confirmRequired: false, variables: ip }, true)).toBe('pinned')
    // 旧数据可能缺 variables 字段
    const missing = { confirmRequired: false } as unknown as Parameters<typeof accentTone>[0]
    expect(accentTone(missing, false)).toBe('none')
  })

  it('maps four distinct classes with fallback', () => {
    const tones: AccentTone[] = ['none', 'vars', 'pinned', 'confirm']
    const classes = tones.map((t) => accentClass(t))
    expect(new Set(classes).size).toBe(4)
    expect(accentClass('???' as AccentTone)).toBe(accentClass('none'))
  })
})
