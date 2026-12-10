import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BASE_FLUSH_MS,
  HIGH_WATER_BYTES,
  IDLE_RESET_MS,
  IMMEDIATE_FLUSH_BYTES,
  MAX_FLUSH_MS,
  MID_FLUSH_MS,
  createAdaptiveFlushState,
  onAdaptiveFeed,
  onAdaptiveFlush
} from '../../src/main/util/adaptiveFlush'

const ROOT = join(__dirname, '..', '..')

describe('adaptiveFlush', () => {
  it('sessionManager 已接入 adaptiveFlush', () => {
    const sessionDir = join(ROOT, 'src/main/ssh/session')
    const smSrc = [
      readFileSync(join(ROOT, 'src/main/ssh/sessionManager.ts'), 'utf8'),
      ...(existsSync(sessionDir)
        ? readdirSync(sessionDir)
            .sort()
            .filter((name) => /\.ts$/.test(name))
            .map((name) => readFileSync(join(sessionDir, name), 'utf8'))
        : [])
    ].join('\n')

    expect(smSrc).toMatch(/onAdaptiveFeed/)
    expect(smSrc).toMatch(/onAdaptiveFlush/)
  })

  it('低流量交互保持 8ms 且不立即强刷', () => {
    const state = createAdaptiveFlushState()
    expect(BASE_FLUSH_MS).toBe(8)
    expect(state.delayMs).toBe(BASE_FLUSH_MS)

    const feed = onAdaptiveFeed(state, 64, 1000)
    expect(feed.delayMs).toBe(8)
    expect(feed.flushNow).toBe(false)

    onAdaptiveFlush(state, 64, 1008)
    expect(state.delayMs).toBe(8)
  })

  it('连续大块输出平滑升档 8ms -> 20ms -> 32ms，触达 256KB 硬上限立即强刷', () => {
    const state = createAdaptiveFlushState()

    const first = onAdaptiveFeed(state, HIGH_WATER_BYTES, 1016)
    expect(first.delayMs).toBe(8)
    expect(first.flushNow).toBe(false)
    onAdaptiveFlush(state, HIGH_WATER_BYTES, 1024)
    expect(state.delayMs).toBe(MID_FLUSH_MS)

    const second = onAdaptiveFeed(state, HIGH_WATER_BYTES + 4096, 1030)
    expect(second.delayMs).toBe(MID_FLUSH_MS)
    expect(second.flushNow).toBe(false)
    onAdaptiveFlush(state, HIGH_WATER_BYTES + 4096, 1050)
    expect(state.delayMs).toBe(MAX_FLUSH_MS)

    const burst = onAdaptiveFeed(state, IMMEDIATE_FLUSH_BYTES, 1060)
    expect(burst.flushNow).toBe(true)
    onAdaptiveFlush(state, IMMEDIATE_FLUSH_BYTES, 1060)
    expect(state.delayMs).toBe(MAX_FLUSH_MS)
  })

  it('空闲超过 IDLE_RESET_MS 或流量骤降后立刻回落 8ms', () => {
    const state = createAdaptiveFlushState()
    onAdaptiveFeed(state, HIGH_WATER_BYTES, 1000)
    onAdaptiveFlush(state, HIGH_WATER_BYTES, 1008)
    onAdaptiveFeed(state, HIGH_WATER_BYTES, 1010)
    onAdaptiveFlush(state, HIGH_WATER_BYTES, 1030)
    expect(state.delayMs).toBe(MAX_FLUSH_MS)

    const afterIdle = onAdaptiveFeed(state, 12, 1030 + IDLE_RESET_MS + 10)
    expect(afterIdle.delayMs).toBe(BASE_FLUSH_MS)
    expect(afterIdle.flushNow).toBe(false)
    onAdaptiveFlush(state, 12, 1030 + IDLE_RESET_MS + 18)

    onAdaptiveFeed(state, HIGH_WATER_BYTES, 2000)
    onAdaptiveFlush(state, HIGH_WATER_BYTES, 2008)
    onAdaptiveFeed(state, HIGH_WATER_BYTES, 2010)
    onAdaptiveFlush(state, HIGH_WATER_BYTES, 2030)
    expect(state.delayMs).toBe(MAX_FLUSH_MS)

    onAdaptiveFeed(state, 100, 2040)
    onAdaptiveFlush(state, 100, 2072)
    expect(state.delayMs).toBe(BASE_FLUSH_MS)
  })
})
