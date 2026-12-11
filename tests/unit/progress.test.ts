import { describe, expect, it } from 'vitest'
import { clampPercent, percentOf, withMinVisible } from '../../src/renderer/src/lib/progress'

describe('clampPercent', () => {
  it('保留区间内的原值（不取整）', () => {
    expect(clampPercent(37.4)).toBe(37.4)
    expect(clampPercent(0.5)).toBe(0.5)
  })

  it('上下越界各压到边界', () => {
    expect(clampPercent(-5)).toBe(0)
    expect(clampPercent(0)).toBe(0)
    expect(clampPercent(100)).toBe(100)
    expect(clampPercent(143.2)).toBe(100)
  })

  it('NaN 与 Infinity 归 0，不能把 NaN 漏进 style', () => {
    expect(clampPercent(Number.NaN)).toBe(0)
    expect(clampPercent(Number.POSITIVE_INFINITY)).toBe(0)
    expect(clampPercent(Number.NEGATIVE_INFINITY)).toBe(0)
  })
})

describe('percentOf', () => {
  it('正常换算并四舍五入', () => {
    expect(percentOf(1, 4)).toBe(25)
    expect(percentOf(0.4, 100)).toBe(0)
    expect(percentOf(0.5, 100)).toBe(1)
    expect(percentOf(2, 3)).toBe(67)
  })

  it('total 为 0 / 负数 / NaN 时没有分母，返回 0', () => {
    expect(percentOf(10, 0)).toBe(0)
    expect(percentOf(10, -1)).toBe(0)
    expect(percentOf(10, Number.NaN)).toBe(0)
  })

  it('done 超过 total 时封顶 100', () => {
    expect(percentOf(200, 100)).toBe(100)
  })

  it('done 为负数或 NaN 时不能返回负百分比', () => {
    expect(percentOf(-5, 100)).toBe(0)
    expect(percentOf(Number.NaN, 100)).toBe(0)
  })
})

describe('withMinVisible', () => {
  it('刚开始的进度抬到最小可见度', () => {
    expect(withMinVisible(0.3)).toBe(1)
    expect(withMinVisible(0.3, 2)).toBe(2)
  })

  it('已经超出最小值的保持原样', () => {
    expect(withMinVisible(12)).toBe(12)
    expect(withMinVisible(100)).toBe(100)
  })

  it('0 仍是 0：还没开始就不该有填充', () => {
    expect(withMinVisible(0)).toBe(0)
    expect(withMinVisible(-3)).toBe(0)
  })
})
