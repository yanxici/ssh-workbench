import { describe, it, expect } from 'vitest'
import { sortGroupNames, moveItem, placeRelative } from '@/lib/groupOrder'

describe('sortGroupNames', () => {
  it('sorts by custom order then name', () => {
    expect(sortGroupNames(['b', 'a', 'c'], [])).toEqual(['a', 'b', 'c'])
    expect(sortGroupNames(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual(['c', 'a', 'b'])
    expect(sortGroupNames(['新B', 'x', '新A', 'y'], ['y', 'x'])).toEqual(['y', 'x', '新A', '新B'])
    expect(sortGroupNames(['a', 'b'], ['gone', 'b', 'a'])).toEqual(['b', 'a'])
    expect(sortGroupNames(['网络', '基础'], [])).toEqual(['基础', '网络'])
  })
})

describe('moveItem', () => {
  it('moves and clamps', () => {
    expect(moveItem(['a', 'b', 'c'], 1, 0)).toEqual(['b', 'a', 'c'])
    expect(moveItem(['a', 'b', 'c'], 1, 2)).toEqual(['a', 'c', 'b'])
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a'])
    expect(moveItem(['a', 'b', 'c'], 0, 99)).toEqual(['b', 'c', 'a'])
    expect(moveItem(['a', 'b'], 5, 0)).toEqual(['a', 'b'])
  })
})

describe('placeRelative', () => {
  it('drops before / after target', () => {
    expect(placeRelative(['a', 'b', 'c', 'd'], 'd', 'b', false)).toEqual(['a', 'd', 'b', 'c'])
    expect(placeRelative(['a', 'b', 'c', 'd'], 'a', 'c', true)).toEqual(['b', 'c', 'a', 'd'])
    expect(placeRelative(['a', 'b', 'c'], 'a', 'c', true)).toEqual(['b', 'c', 'a'])
    expect(placeRelative(['a', 'b', 'c'], 'c', 'a', false)).toEqual(['c', 'a', 'b'])
    expect(placeRelative(['a', 'b'], 'a', 'a', true)).toEqual(['a', 'b'])
    expect(placeRelative(['a', 'b'], 'z', 'a', false)).toEqual(['a', 'b'])
  })
})

describe('random stress', () => {
  it('10000 random moves never lose or duplicate groups; reload keeps order', () => {
    let names = Array.from({ length: 12 }, (_, i) => `G${i}`)
    const set0 = [...names].sort().join()
    let broken = 0
    for (let i = 0; i < 10000; i++) {
      const n = names.length
      if (Math.random() < 0.5) {
        names = moveItem(names, Math.floor(Math.random() * n), Math.floor(Math.random() * (n + 3)) - 1)
      } else {
        names = placeRelative(
          names,
          names[Math.floor(Math.random() * n)],
          names[Math.floor(Math.random() * n)],
          Math.random() < 0.5
        )
      }
      if ([...names].sort().join() !== set0) broken++
    }
    expect(broken).toBe(0)
    expect(sortGroupNames([...names].reverse(), names)).toEqual(names)
  })
})
