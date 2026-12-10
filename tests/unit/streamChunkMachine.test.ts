import { describe, expect, it } from 'vitest'
import {
  acceptChunk,
  beginStream,
  cancelStream,
  createStreamChunkState,
  failStream,
  finishStream
} from '@shared/stateMachines/streamChunkMachine'

function mulberry32(seed: number): () => number {
  let acc = seed >>> 0
  return () => {
    acc = (acc + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(acc ^ (acc >>> 15), 1 | acc)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

describe('streamChunkMachine', () => {
  it('连续用户取消 10 次绝不递增 gzipConsecutiveFailures 也不触发熔断', () => {
    let st = createStreamChunkState(3)
    for (let idx = 0; idx < 10; idx += 1) {
      const sid = `cancel-${idx}`
      st = beginStream(st, sid, 'gzip', 4096).state
      st = cancelStream(st, sid).state
    }
    expect(st.gzipConsecutiveFailures).toBe(0)
    expect(st.gzipBreakerTripped).toBe(false)
  })

  it('两次失败后一次成功清零计数，连续 3 次真实 gzip 失败触发熔断', () => {
    let st = createStreamChunkState(3)
    st = beginStream(st, 'g1', 'gzip', 1000).state
    st = failStream(st, 'g1', 'timeout', true).state
    st = beginStream(st, 'g2', 'gzip', 1000).state
    st = failStream(st, 'g2', 'timeout', true).state
    st = beginStream(st, 'g3', 'gzip', 1000).state
    st = finishStream(st, 'g3').state
    expect(st.gzipConsecutiveFailures).toBe(0)
    expect(st.gzipBreakerTripped).toBe(false)

    for (let idx = 4; idx <= 6; idx += 1) {
      st = beginStream(st, `g${idx}`, 'gzip', 1000).state
      st = failStream(st, `g${idx}`, 'timeout', true).state
    }
    expect(st.gzipConsecutiveFailures).toBe(3)
    expect(st.gzipBreakerTripped).toBe(true)
  })

  it('乱序暂存、重复分片、非法字节长度、过期流与终态后迟到分片隔离', () => {
    const st = beginStream(createStreamChunkState(3), 's1', 'sftp', 100).state
    const r2 = acceptChunk(st, 's1', 2, 30)
    const r1 = acceptChunk(r2.state, 's1', 1, 20)
    const rDup = acceptChunk(r1.state, 's1', 2, 30)
    const rBad = acceptChunk(rDup.state, 's1', 0, -5)
    const r0 = acceptChunk(rBad.state, 's1', 0, 10)
    const rStale = acceptChunk(r0.state, 'old-stream', 3, 40)

    expect(r2.drainedSeqs).toEqual([])
    expect(r1.drainedSeqs).toEqual([])
    expect(rDup.duplicate).toBe(true)
    expect(rBad.accepted).toBe(false)
    expect(r0.drainedSeqs).toEqual([0, 1, 2])
    expect(r0.state.receivedBytes).toBe(60)
    expect(r0.state.expectedSeq).toBe(3)
    expect(rStale.accepted).toBe(false)
    expect(rStale.state).toBe(r0.state)

    const fin = finishStream(r0.state, 's1')
    const afterDone = acceptChunk(fin.state, 's1', 3, 40)
    expect(fin.accepted).toBe(true)
    expect(afterDone.accepted).toBe(false)
    expect(afterDone.state).toBe(fin.state)
  })

  const SEEDS = [17, 512, 2026, 65537, 888888]
  const STEPS_PER_SEED = 600

  for (const seed of SEEDS) {
    it(`属性测试 seed=${seed}（${STEPS_PER_SEED} 步全不变量）`, () => {
      const rng = mulberry32(seed)
      const threshold = 2 + (seed % 3)
      let state = createStreamChunkState(threshold)
      let streamCounter = 0
      const knownIds: string[] = []
      let deliveredLedger = new Map<number, number>()

      for (let step = 0; step < STEPS_PER_SEED; step += 1) {
        const prev = state
        const roll = rng()

        if (roll < 0.14 || state.activeStreamId === null) {
          const sid = `st-${++streamCounter}`
          const mode = rng() < 0.65 ? 'gzip' : 'sftp'
          const total = Math.floor(rng() * 100000)
          const res = beginStream(state, sid, mode, total)
          knownIds.push(sid)
          if (knownIds.length > 6) knownIds.shift()
          deliveredLedger = new Map()
          state = res.state
        } else if (roll < 0.68) {
          const useActive = rng() < 0.78
          const sid = useActive
            ? state.activeStreamId
            : knownIds[Math.floor(rng() * knownIds.length)] || 'stale-x'
          const seq =
            rng() < 0.35
              ? state.expectedSeq
              : Math.max(0, state.expectedSeq + Math.floor(rng() * 6) - 1)
          const byteLen = rng() < 0.08 ? -10 : Math.floor(rng() * 4096)
          const res = acceptChunk(state, sid, seq, byteLen)
          const isStale = prev.phase !== 'streaming' || prev.activeStreamId !== sid
          if (isStale) {
            expect(res.accepted).toBe(false)
            expect(res.state).toBe(prev)
          }
          if (byteLen < 0) {
            expect(res.accepted).toBe(false)
          }
          if (res.accepted) {
            for (const drained of res.drainedSeqs) {
              expect(deliveredLedger.has(drained)).toBe(false)
              const chunkSize =
                drained === seq ? Math.floor(byteLen) : prev.pendingChunks[drained]
              deliveredLedger.set(drained, chunkSize)
            }
          }
          expect(res.state.receivedBytes).toBeGreaterThanOrEqual(prev.receivedBytes)
          state = res.state
        } else if (roll < 0.78) {
          const sid = rng() < 0.75 ? state.activeStreamId : 'wrong-stream'
          const res = finishStream(state, sid)
          if (prev.phase === 'streaming' && prev.activeStreamId === sid) {
            if (prev.mode === 'gzip') {
              expect(res.state.gzipConsecutiveFailures).toBe(0)
            }
          } else {
            expect(res.accepted).toBe(false)
            expect(res.state).toBe(prev)
          }
          state = res.state
        } else if (roll < 0.89) {
          const sid = rng() < 0.75 ? state.activeStreamId : 'wrong-stream'
          const res = cancelStream(state, sid)
          expect(res.state.gzipConsecutiveFailures).toBe(prev.gzipConsecutiveFailures)
          expect(res.state.gzipBreakerTripped).toBe(prev.gzipBreakerTripped)
          state = res.state
        } else {
          const sid = rng() < 0.75 ? state.activeStreamId : 'wrong-stream'
          const countsAsGzip = rng() < 0.6
          const res = failStream(state, sid, 'err', countsAsGzip)
          if (prev.phase === 'streaming' && prev.activeStreamId === sid) {
            const expectedInc = countsAsGzip && prev.mode === 'gzip' ? 1 : 0
            expect(res.state.gzipConsecutiveFailures).toBe(
              prev.gzipConsecutiveFailures + expectedInc
            )
          } else {
            expect(res.accepted).toBe(false)
            expect(res.state).toBe(prev)
          }
          state = res.state
        }

        let exactBytes = 0
        for (const val of deliveredLedger.values()) exactBytes += val
        expect(state.receivedBytes).toBe(exactBytes)
        expect(state.expectedSeq).toBe(deliveredLedger.size)
      }
    })
  }
})
