import { describe, it, expect } from 'vitest'
import {
  stepMatchIndex,
  parseGoToLine,
  summarizeSelection,
  clampEditorFontSize,
  translucentLineBg,
  EDITOR_FONT_MIN,
  EDITOR_FONT_MAX,
  EDITOR_FONT_DEFAULT
} from '@/lib/editorText'
import type { TextRange } from '@/lib/editorText'

describe('stepMatchIndex', () => {
  const matches: TextRange[] = [
    { start: 10, end: 15 },
    { start: 30, end: 35 },
    { start: 50, end: 55 }
  ]

  it('returns -1 for empty matches', () => {
    expect(stepMatchIndex([], 0, 'next')).toBe(-1)
    expect(stepMatchIndex([], 100, 'prev')).toBe(-1)
  })

  describe('next direction', () => {
    it('finds first match at or after cursor', () => {
      expect(stepMatchIndex(matches, 10, 'next')).toBe(0)
      expect(stepMatchIndex(matches, 25, 'next')).toBe(1)
      expect(stepMatchIndex(matches, 30, 'next')).toBe(1)
    })

    it('wraps to first match when cursor is past all matches', () => {
      expect(stepMatchIndex(matches, 60, 'next')).toBe(0)
      expect(stepMatchIndex(matches, 999, 'next')).toBe(0)
    })

    it('wraps to first match when cursor is before all matches', () => {
      expect(stepMatchIndex(matches, 0, 'next')).toBe(0)
    })
  })

  describe('prev direction', () => {
    it('finds last match before cursor', () => {
      expect(stepMatchIndex(matches, 60, 'prev')).toBe(2)
      expect(stepMatchIndex(matches, 40, 'prev')).toBe(1)
      expect(stepMatchIndex(matches, 11, 'prev')).toBe(0)
    })

    it('wraps to last match when cursor is at or before first match', () => {
      expect(stepMatchIndex(matches, 10, 'prev')).toBe(2)
      expect(stepMatchIndex(matches, 5, 'prev')).toBe(2)
      expect(stepMatchIndex(matches, 0, 'prev')).toBe(2)
    })
  })
})

describe('parseGoToLine', () => {
  it('parses plain line number', () => {
    expect(parseGoToLine('120', 500)).toEqual({ line: 120, col: 1 })
    expect(parseGoToLine('1', 500)).toEqual({ line: 1, col: 1 })
  })

  it('parses line:col format', () => {
    expect(parseGoToLine('120:15', 500)).toEqual({ line: 120, col: 15 })
    expect(parseGoToLine('50:1', 100)).toEqual({ line: 50, col: 1 })
  })

  it('parses line,col format', () => {
    expect(parseGoToLine('120,15', 500)).toEqual({ line: 120, col: 15 })
  })

  it('parses line col format (space separator)', () => {
    expect(parseGoToLine('120 15', 500)).toEqual({ line: 120, col: 15 })
    expect(parseGoToLine('120  15', 500)).toEqual({ line: 120, col: 15 })
  })

  it('clamps line to [1, maxLines]', () => {
    expect(parseGoToLine('200', 100)).toEqual({ line: 100, col: 1 })
    expect(parseGoToLine('999', 50)).toEqual({ line: 50, col: 1 })
  })

  it('rejects line 0 or negative line numbers', () => {
    expect(parseGoToLine('0', 100)).toBe(null)
    expect(parseGoToLine('-5', 100)).toBe(null)
  })

  it('clamps col to minimum 1', () => {
    expect(parseGoToLine('50:0', 100)).toEqual({ line: 50, col: 1 })
  })

  it('rejects negative col numbers', () => {
    expect(parseGoToLine('50:-5', 100)).toBe(null)
  })

  it('defaults col to 1 when not specified', () => {
    expect(parseGoToLine('50', 100)).toEqual({ line: 50, col: 1 })
  })

  it('returns null for invalid input', () => {
    expect(parseGoToLine('', 100)).toBe(null)
    expect(parseGoToLine('  ', 100)).toBe(null)
    expect(parseGoToLine('abc', 100)).toBe(null)
    expect(parseGoToLine('12abc', 100)).toBe(null)
    expect(parseGoToLine('12:abc', 100)).toBe(null)
  })

  it('returns null when maxLines < 1', () => {
    expect(parseGoToLine('50', 0)).toBe(null)
    expect(parseGoToLine('50', -10)).toBe(null)
  })

  it('handles whitespace gracefully', () => {
    expect(parseGoToLine('  120  ', 500)).toEqual({ line: 120, col: 1 })
    expect(parseGoToLine(' 120 : 15 ', 500)).toEqual({ line: 120, col: 15 })
  })
})

describe('summarizeSelection', () => {
  const mockLineAt = (pos: number): number => Math.floor(pos / 10)

  it('returns zeros for empty ranges', () => {
    expect(summarizeSelection([], mockLineAt)).toEqual({ chars: 0, lines: 0, cursors: 0 })
  })

  it('counts single selection', () => {
    const ranges = [{ from: 10, to: 25 }]
    const result = summarizeSelection(ranges, mockLineAt)
    expect(result.chars).toBe(15)
    expect(result.lines).toBe(2)
    expect(result.cursors).toBe(1)
  })

  it('counts multiple selections', () => {
    const ranges = [
      { from: 10, to: 15 },
      { from: 30, to: 40 }
    ]
    const result = summarizeSelection(ranges, mockLineAt)
    expect(result.chars).toBe(15)
    expect(result.cursors).toBe(2)
  })

  it('ignores empty selections (from >= to)', () => {
    const ranges = [
      { from: 10, to: 10 },
      { from: 20, to: 15 },
      { from: 30, to: 40 }
    ]
    const result = summarizeSelection(ranges, mockLineAt)
    expect(result.chars).toBe(10)
  })

  it('handles overlapping line ranges without double-counting', () => {
    const ranges = [
      { from: 10, to: 15 },
      { from: 12, to: 18 }
    ]
    const result = summarizeSelection(ranges, mockLineAt)
    expect(result.lines).toBe(1)
  })

  it('switches to estimation for very large selections', () => {
    const mockLineAtLarge = (pos: number): number => pos
    const ranges = [{ from: 0, to: 1000 }]
    const result = summarizeSelection(ranges, mockLineAtLarge)
    expect(result.chars).toBe(1000)
    expect(result.lines).toBe(1001)
    expect(result.cursors).toBe(1)
  })
})

describe('clampEditorFontSize', () => {
  it('clamps to min', () => {
    expect(clampEditorFontSize(5)).toBe(EDITOR_FONT_MIN)
    expect(clampEditorFontSize(0)).toBe(EDITOR_FONT_MIN)
    expect(clampEditorFontSize(-10)).toBe(EDITOR_FONT_MIN)
  })

  it('clamps to max', () => {
    expect(clampEditorFontSize(30)).toBe(EDITOR_FONT_MAX)
    expect(clampEditorFontSize(100)).toBe(EDITOR_FONT_MAX)
  })

  it('allows values within range', () => {
    expect(clampEditorFontSize(12)).toBe(12)
    expect(clampEditorFontSize(16)).toBe(16)
  })

  it('rounds to nearest integer', () => {
    expect(clampEditorFontSize(14.3)).toBe(14)
    expect(clampEditorFontSize(14.7)).toBe(15)
  })

  it('returns default for non-finite values', () => {
    expect(clampEditorFontSize(NaN)).toBe(EDITOR_FONT_DEFAULT)
    expect(clampEditorFontSize(Infinity)).toBe(EDITOR_FONT_DEFAULT)
    expect(clampEditorFontSize(-Infinity)).toBe(EDITOR_FONT_DEFAULT)
  })
})

describe('translucentLineBg', () => {
  it('converts hex to rgba with default alpha', () => {
    expect(translucentLineBg('#ff0000')).toBe('rgba(255, 0, 0, 0.28)')
    expect(translucentLineBg('#00ff00')).toBe('rgba(0, 255, 0, 0.28)')
    expect(translucentLineBg('#0000ff')).toBe('rgba(0, 0, 255, 0.28)')
  })

  it('converts hex to rgba with custom alpha', () => {
    expect(translucentLineBg('#ffffff', 0.5)).toBe('rgba(255, 255, 255, 0.5)')
    expect(translucentLineBg('#000000', 0.1)).toBe('rgba(0, 0, 0, 0.1)')
  })

  it('handles lowercase hex', () => {
    expect(translucentLineBg('#abc123')).toBe('rgba(171, 193, 35, 0.28)')
  })

  it('handles uppercase hex', () => {
    expect(translucentLineBg('#ABC123')).toBe('rgba(171, 193, 35, 0.28)')
  })

  it('returns original color for invalid format', () => {
    expect(translucentLineBg('rgb(255, 0, 0)')).toBe('rgb(255, 0, 0)')
    expect(translucentLineBg('#fff')).toBe('#fff')
    expect(translucentLineBg('#1234567')).toBe('#1234567')
    expect(translucentLineBg('invalid')).toBe('invalid')
  })

  it('handles whitespace', () => {
    expect(translucentLineBg('  #ff0000  ')).toBe('rgba(255, 0, 0, 0.28)')
  })
})
