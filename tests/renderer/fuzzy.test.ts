import { describe, it, expect } from 'vitest'
import { fuzzyMatch } from '@/lib/fuzzy'

function mustMatch(text: string, query: string) {
  const res = fuzzyMatch(text, query)
  expect(res).not.toBeNull()
  if (!res) throw new Error(`expected match for "${query}" in "${text}"`)
  return res
}

describe('fuzzyMatch', () => {
  it('treats empty query as match with score 0', () => {
    const result = fuzzyMatch('some text', '')
    expect(result).toEqual({ score: 0, indices: [], direct: false })
    expect(fuzzyMatch('anything', '   ')).toEqual({ score: 0, indices: [], direct: false })
  })

  it('returns null when no subsequence match found', () => {
    expect(fuzzyMatch('hello world', 'xyz')).toBe(null)
    expect(fuzzyMatch('disk usage', 'zy')).toBe(null)
  })

  describe('direct substring match', () => {
    it('gives 1000+ base score for exact substring', () => {
      const result = mustMatch('查看磁盘空间', '磁盘')
      expect(result.direct).toBe(true)
      expect(result.score).toBe(994)
      expect(result.indices).toEqual([2, 3])
    })

    it('boosts score when match is at start', () => {
      const atStart = mustMatch('disk usage', 'disk')
      const middle = mustMatch('check disk usage', 'disk')
      expect(atStart.score).toBeGreaterThan(middle.score)
      expect(atStart.indices).toEqual([0, 1, 2, 3])
    })

    it('boosts score when match is at word boundary', () => {
      const boundary = mustMatch('check-disk-usage', 'disk')
      const nonBoundary = mustMatch('checadiskausage', 'disk')
      expect(boundary.score).toBeGreaterThan(nonBoundary.score)
    })

    it('penalizes match by distance from start', () => {
      const near = mustMatch('ab disk', 'disk')
      const far = mustMatch('abcdefghijklmnopqrstuvwxyz disk', 'disk')
      expect(near.score).toBeGreaterThan(far.score)
    })

    it('penalizes match when text is much longer than query', () => {
      const tight = mustMatch('disk', 'disk')
      const diluted = mustMatch('disk with lots of extra content here', 'disk')
      expect(tight.score).toBeGreaterThan(diluted.score)
    })
  })

  describe('subsequence match', () => {
    it('matches scattered characters in order', () => {
      const result = mustMatch('disk usage', 'dsk')
      expect(result.direct).toBe(false)
      expect(result.score).toBeGreaterThan(0)
      expect(result.indices).toEqual([0, 2, 3])
    })

    it('boosts score for word boundary hits', () => {
      const withBoundary = mustMatch('check-disk-usage', 'cdu')
      const scattered = mustMatch('abcde fgh ijk', 'cdi')
      expect(withBoundary.score).toBeGreaterThan(scattered.score)
    })

    it('boosts score for consecutive characters', () => {
      const consecutive = mustMatch('disk', 'di')
      const scattered = mustMatch('dxixsk', 'di')
      expect(consecutive.score).toBeGreaterThan(scattered.score)
    })

    it('boosts score for positions near start', () => {
      const nearStart = mustMatch('disk usage', 'd')
      const farAway = mustMatch('check usage disk', 'd')
      expect(nearStart.score).toBeGreaterThan(farAway.score)
    })

    it('penalizes by span (distance between first and last match)', () => {
      const tight = mustMatch('disk', 'dk')
      const wide = mustMatch('d abcde k', 'dk')
      expect(tight.score).toBeGreaterThan(wide.score)
    })

    it('returns null when score falls below SUBSEQUENCE_FLOOR', () => {
      const result = fuzzyMatch('this is a very long text with scattered letters', 'xyz')
      expect(result).toBe(null)
    })
  })

  describe('case insensitivity', () => {
    it('matches regardless of case', () => {
      expect(fuzzyMatch('DiskUsage', 'disk')?.direct).toBe(true)
      expect(fuzzyMatch('disk usage', 'DISK')?.direct).toBe(true)
      expect(fuzzyMatch('DiSk UsAgE', 'DiSk')?.direct).toBe(true)
    })
  })

  describe('Chinese and multibyte characters', () => {
    it('matches Chinese substring', () => {
      const result = fuzzyMatch('查看磁盘空间', '磁盘')
      expect(result?.direct).toBe(true)
      expect(result?.score).toBe(994)
    })

    it('matches Chinese subsequence ("盘空" hits "查看磁盘空间")', () => {
      const result = fuzzyMatch('查看磁盘空间', '盘空')
      expect(result?.direct).toBe(true)
      expect(result?.indices).toEqual([3, 4])
    })

    it('matches Emoji and special Unicode', () => {
      const result = fuzzyMatch('🚀 deploy script', 'deploy')
      expect(result?.direct).toBe(true)
      expect(result?.indices.length).toBe(6)
    })
  })

  describe('word boundary detection', () => {
    it('recognizes separators as boundaries', () => {
      const separators = ['-', '_', '/', '\\', '.', ':', ' ', '>', '|', ',', ';', '(', ')', '[', ']', '{', '}', '"', "'", '`']
      for (const sep of separators) {
        const result = fuzzyMatch(`prefix${sep}word`, 'w')
        expect(result?.score).toBeGreaterThan(100)
      }
    })

    it('recognizes camelCase boundaries', () => {
      const result = fuzzyMatch('getUserName', 'UN')
      expect(result?.indices).toEqual([3, 7])
      expect(result?.score).toBeGreaterThan(100)
    })

    it('recognizes Chinese punctuation boundaries', () => {
      const result = fuzzyMatch('功能·说明（详细）', '说')
      expect(result?.score).toBeGreaterThan(1000)
    })
  })

  describe('edge cases', () => {
    it('handles single character query', () => {
      expect(fuzzyMatch('disk', 'd')?.indices).toEqual([0])
      expect(fuzzyMatch('disk', 'k')?.indices).toEqual([3])
    })

    it('handles single character text', () => {
      expect(fuzzyMatch('d', 'd')?.direct).toBe(true)
      expect(fuzzyMatch('d', 'x')).toBe(null)
    })

    it('handles query longer than text', () => {
      expect(fuzzyMatch('short', 'very long query')).toBe(null)
    })

    it('trims whitespace from query', () => {
      const result = fuzzyMatch('disk usage', '  disk  ')
      expect(result?.direct).toBe(true)
      expect(result?.indices).toEqual([0, 1, 2, 3])
    })
  })
})
