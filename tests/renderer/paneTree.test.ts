import { describe, it, expect } from 'vitest'
import * as P from '@/lib/paneTree'
import type { PaneDir, PaneNode, PaneRect, PaneSplit } from '@/lib/paneTree'

const leaf = (id: string): PaneNode => ({ type: 'leaf', sessionId: id })
const split = (id: string, dir: PaneDir, ratio: number, a: PaneNode, b: PaneNode): PaneSplit => ({
  type: 'split',
  id,
  dir,
  ratio,
  children: [a, b]
})

function rectOf(rects: Map<string, PaneRect>, id: string): PaneRect {
  const r = rects.get(id)
  expect(r).toBeDefined()
  if (!r) throw new Error(`rect ${id} missing`)
  return r
}

function asSplit(node: PaneNode | null): PaneSplit {
  expect(node).not.toBeNull()
  if (!node || node.type !== 'split') throw new Error('expected split node')
  return node
}

function nonNull(node: PaneNode | null): PaneNode {
  expect(node).not.toBeNull()
  if (!node) throw new Error('expected node')
  return node
}

const near = (actual: number, expected: number) => expect(actual).toBeCloseTo(expected, 6)

describe('A. normalizeRatio', () => {
  it('exposes limits', () => {
    expect(P.MIN_RATIO).toBe(0.15)
    expect(P.MAX_RATIO).toBe(0.85)
    expect(P.MAX_PANES).toBe(4)
  })

  it('clamps and falls back', () => {
    near(P.normalizeRatio(0.5), 0.5)
    near(P.normalizeRatio(0), P.MIN_RATIO)
    near(P.normalizeRatio(-3), P.MIN_RATIO)
    near(P.normalizeRatio(1), P.MAX_RATIO)
    near(P.normalizeRatio(9), P.MAX_RATIO)
    near(P.normalizeRatio(NaN), 0.5)
    near(P.normalizeRatio(Infinity), 0.5)
  })
})

describe('B. layoutPaneTree', () => {
  it('single leaf', () => {
    const one = P.layoutPaneTree(leaf('a'))
    expect([...one.rects.keys()]).toEqual(['a'])
    expect(one.dividers.length).toBe(0)
    const r1 = rectOf(one.rects, 'a')
    near(r1.x, 0)
    near(r1.w, 100)
  })

  it('row split halves', () => {
    const two = P.layoutPaneTree(split('s1', 'row', 0.5, leaf('a'), leaf('b')))
    near(rectOf(two.rects, 'a').w, 50)
    near(rectOf(two.rects, 'b').x, 50)
    near(rectOf(two.rects, 'a').w + rectOf(two.rects, 'b').w, 100)
    expect(two.dividers.length).toBe(1)
    expect(two.dividers[0].dir).toBe('row')
    near(two.dividers[0].rect.x, 50)
    near(two.dividers[0].splitRect.w, 100)
  })

  it('col split by ratio', () => {
    const col = P.layoutPaneTree(split('s2', 'col', 0.25, leaf('a'), leaf('b')))
    near(rectOf(col.rects, 'a').h, 25)
    near(rectOf(col.rects, 'b').y, 25)
  })

  it('nested split', () => {
    const nested = P.layoutPaneTree(
      split('s3', 'row', 0.5, leaf('a'), split('s4', 'col', 0.5, leaf('b'), leaf('c')))
    )
    const c = rectOf(nested.rects, 'c')
    near(c.x, 50)
    near(c.w, 50)
    near(c.y, 50)
    near(c.h, 50)
    expect(nested.dividers.length).toBe(2)
  })

  it('nested coords follow skewed outer ratio', () => {
    const skew = P.layoutPaneTree(
      split('s5', 'row', 0.75, leaf('a'), split('s6', 'col', 0.5, leaf('b'), leaf('c')))
    )
    near(rectOf(skew.rects, 'a').w, 75)
    near(rectOf(skew.rects, 'c').x, 75)
    near(rectOf(skew.rects, 'c').w, 25)
  })
})

describe('C. removeLeaf', () => {
  it('collapses single-child splits', () => {
    expect(P.removeLeaf(leaf('a'), 'a')).toBeNull()
    expect(P.removeLeaf(leaf('a'), 'zzz')).toEqual(leaf('a'))
    const two = split('s1', 'row', 0.5, leaf('a'), leaf('b'))
    expect(P.removeLeaf(two, 'b')).toEqual(leaf('a'))
    expect(P.removeLeaf(two, 'a')).toEqual(leaf('b'))
  })

  it('handles 2x2', () => {
    const four = split(
      's1',
      'row',
      0.5,
      split('s2', 'col', 0.5, leaf('a'), leaf('b')),
      split('s3', 'col', 0.5, leaf('c'), leaf('d'))
    )
    const afterC = asSplit(P.removeLeaf(four, 'c'))
    expect(P.leafIds(afterC).sort()).toEqual(['a', 'b', 'd'])
    expect(afterC.dir).toBe('row')
    expect(afterC.children[1]).toEqual(leaf('d'))
    const afterAll = P.removeLeaf(nonNull(P.removeLeaf(nonNull(P.removeLeaf(four, 'c')), 'd')), 'b')
    expect(afterAll).toEqual(leaf('a'))
  })
})

describe('D. replaceLeaf', () => {
  it('replaces recursively and preserves untouched subtrees', () => {
    const two = split('s1', 'row', 0.5, leaf('a'), leaf('b'))
    const grown = asSplit(P.replaceLeaf(two, 'b', split('s2', 'col', 0.5, leaf('b'), leaf('c'))))
    expect(P.leafIds(grown)).toEqual(['a', 'b', 'c'])
    expect(P.leafIds(grown)[0]).toBe('a')
    expect(grown.children[0]).toEqual(leaf('a'))

    const same = P.replaceLeaf(two, 'nope', leaf('z'))
    expect(P.leafIds(same)).toEqual(['a', 'b'])
    expect(P.countLeaves(same)).toBe(2)
  })
})

describe('E. setRatio', () => {
  it('only changes the target split', () => {
    const t = split('s1', 'row', 0.5, leaf('a'), split('s2', 'col', 0.5, leaf('b'), leaf('c')))
    const r = asSplit(P.setRatio(t, 's2', 0.3))
    near(r.ratio, 0.5)
    near(asSplit(r.children[1]).ratio, 0.3)
    expect(r).not.toBe(t)
    expect(P.setRatio(t, 'nope', 0.3)).toEqual(t)
    near(asSplit(P.setRatio(t, 's1', 0)).ratio, P.MIN_RATIO)
    expect(asSplit(P.setRatio(t, 's1', 0.5)).children[1]).toBe(t.children[1])
  })
})

describe('F. leafIds / countLeaves / containsSession / isLeaf', () => {
  it('traverses depth-first', () => {
    expect(P.leafIds(leaf('a'))).toEqual(['a'])
    const t = split('s1', 'row', 0.5, leaf('a'), split('s2', 'col', 0.5, leaf('b'), leaf('c')))
    expect(P.leafIds(t)).toEqual(['a', 'b', 'c'])
    expect(P.countLeaves(t)).toBe(3)
    expect(P.containsSession(t, 'c')).toBe(true)
    expect(P.containsSession(t, 'zz')).toBe(false)
    expect(P.isLeaf(leaf('a'))).toBe(true)
    expect(P.isLeaf(t)).toBe(false)
  })
})

describe('G. extreme ratios in layout', () => {
  it('clamps ratio when laying out', () => {
    const lay = P.layoutPaneTree(split('s1', 'row', 0, leaf('a'), leaf('b')))
    near(rectOf(lay.rects, 'a').w, 15)
    near(rectOf(lay.rects, 'b').x, 15)
    const t2 = P.layoutPaneTree(split('s2', 'col', 5, leaf('a'), leaf('b')))
    near(rectOf(t2.rects, 'a').h, 85)
    near(rectOf(t2.rects, 'b').h, 15)
  })
})

describe('H. neighbor', () => {
  it('side by side', () => {
    const two = P.layoutPaneTree(split('s1', 'row', 0.5, leaf('a'), leaf('b')))
    expect(P.neighbor(two.rects, 'a', 'right')).toBe('b')
    expect(P.neighbor(two.rects, 'b', 'left')).toBe('a')
    expect(P.neighbor(two.rects, 'a', 'left')).toBeNull()
    expect(P.neighbor(two.rects, 'b', 'up')).toBeNull()
  })

  it('2x2 prefers orthogonally overlapping panes', () => {
    const four = P.layoutPaneTree(
      split(
        's1',
        'row',
        0.5,
        split('s2', 'col', 0.5, leaf('a'), leaf('b')),
        split('s3', 'col', 0.5, leaf('c'), leaf('d'))
      )
    )
    expect(P.neighbor(four.rects, 'a', 'right')).toBe('c')
    expect(P.neighbor(four.rects, 'a', 'down')).toBe('b')
    expect(P.neighbor(four.rects, 'd', 'up')).toBe('c')
    expect(P.neighbor(four.rects, 'd', 'left')).toBe('b')
    expect(P.neighbor(four.rects, 'b', 'right')).toBe('d')
  })

  it('three panes: full column to the right lands on right half', () => {
    const three = P.layoutPaneTree(
      split('s1', 'row', 0.5, leaf('a'), split('s2', 'col', 0.5, leaf('c'), leaf('d')))
    )
    // c / d 真平局，约定「保持先到者」，不把遍历顺序钉进测试
    expect(['c', 'd']).toContain(P.neighbor(three.rects, 'a', 'right'))
    expect(P.neighbor(three.rects, 'c', 'down')).toBe('d')
  })
})

describe('I. MAX_PANES', () => {
  it('repeated splits reach the limit', () => {
    let t: PaneNode = leaf('a')
    for (let i = 0; i < P.MAX_PANES - 1; i++) {
      t = P.replaceLeaf(t, 'a', split('s' + i, 'row', 0.5, leaf('a'), leaf('p' + i)))
    }
    expect(P.countLeaves(t)).toBe(P.MAX_PANES)
    expect(P.countLeaves(t)).toBeGreaterThanOrEqual(P.MAX_PANES)
  })
})
