import { describe, expect, it } from 'vitest'
import {
  beginConnect,
  beginReconnect,
  cancelSession,
  createSessionLifecycleState,
  enterZmodem,
  finishZmodem,
  markClosed,
  markReady,
  requestResize,
  type SessionLifecycleTransition
} from '@shared/stateMachines/sessionLifecycleMachine'

function mulberry32(seed: number): () => number {
  let acc = seed >>> 0
  return () => {
    acc = (acc + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(acc ^ (acc >>> 15), 1 | acc)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

describe('sessionLifecycleMachine', () => {
  it('connecting 期缓存最新合法尺寸，非法尺寸不破坏 pendingResize，markReady 冲刷 flushResize', () => {
    let st = beginConnect(createSessionLifecycleState()).state
    st = requestResize(st, 90, 30).state
    const bad1 = requestResize(st, 0, 24)
    const bad2 = requestResize(bad1.state, Number.NaN, 24)
    st = requestResize(bad2.state, 120, 40).state
    const ready = markReady(st)

    expect(bad1.accepted).toBe(false)
    expect(bad2.accepted).toBe(false)
    expect(ready.accepted).toBe(true)
    expect(ready.state.phase).toBe('ready')
    expect(ready.state.pendingResize).toBeNull()
    expect(ready.state.appliedResize).toEqual({ cols: 120, rows: 40 })
    expect(
      ready.actions.some((act) => act.type === 'flushResize' && act.cols === 120 && act.rows === 40)
    ).toBe(true)
  })

  it('ZMODEM 并发重入被拒绝，断线重连强制清空并保留重连期 resize 至就绪冲刷', () => {
    const st = markReady(beginConnect(createSessionLifecycleState()).state).state
    const enter1 = enterZmodem(st, 1)
    const enter2 = enterZmodem(enter1.state, 2)
    const reconn = beginReconnect(enter1.state)

    expect(enter1.accepted).toBe(true)
    expect(enter2.accepted).toBe(false)
    expect(reconn.accepted).toBe(true)
    expect(reconn.state.phase).toBe('reconnecting')
    expect(reconn.state.zmodemActive).toBe(false)
    expect(reconn.actions.some((act) => act.type === 'abortZmodem' && act.runId === 1)).toBe(true)

    const rResize = requestResize(reconn.state, 132, 42)
    const rReady = markReady(beginConnect(rResize.state).state)
    expect(rResize.accepted).toBe(true)
    expect(rReady.state.appliedResize).toEqual({ cols: 132, rows: 42 })
    expect(
      rReady.actions.some((act) => act.type === 'flushResize' && act.cols === 132 && act.rows === 42)
    ).toBe(true)
  })

  it('cancelSession 终态后迟到事件全部拒绝不复活', () => {
    let st = beginConnect(createSessionLifecycleState()).state
    st = cancelSession(st).state

    const lateReady = markReady(st)
    const lateReconn = beginReconnect(st)
    const lateZm = enterZmodem(st, 5)
    const lateResize = requestResize(st, 80, 24)

    expect(st.cancelled).toBe(true)
    expect(st.phase).toBe('closed')
    expect(lateReady.accepted).toBe(false)
    expect(lateReconn.accepted).toBe(false)
    expect(lateZm.accepted).toBe(false)
    expect(lateResize.accepted).toBe(false)
    expect(lateReady.state.phase).toBe('closed')
  })

  const SEEDS = [42, 1337, 2026, 31415, 271828]
  const STEPS_PER_SEED = 600

  for (const seed of SEEDS) {
    it(`属性测试 seed=${seed}（${STEPS_PER_SEED} 步全不变量）`, () => {
      const rng = mulberry32(seed)
      let state = createSessionLifecycleState()
      let nextRunId = 1

      for (let step = 0; step < STEPS_PER_SEED; step += 1) {
        if ((state.cancelled || state.phase === 'closed') && rng() < 0.12) {
          state = createSessionLifecycleState()
        }
        const prev = state
        const roll = rng()
        let res: SessionLifecycleTransition

        if (roll < 0.16) {
          res = beginConnect(state)
        } else if (roll < 0.42) {
          const invalid = rng() < 0.2
          const cols = invalid ? (rng() < 0.5 ? 0 : -10) : 40 + Math.floor(rng() * 160)
          const rows = invalid ? (rng() < 0.5 ? Number.NaN : -5) : 12 + Math.floor(rng() * 60)
          res = requestResize(state, cols, rows)
          if (invalid) {
            expect(res.accepted).toBe(false)
            expect(res.state.pendingResize).toBe(prev.pendingResize)
          }
          if (!invalid && (prev.phase === 'connecting' || prev.phase === 'reconnecting')) {
            expect(res.accepted).toBe(true)
            expect(res.state.pendingResize).toEqual({
              cols: Math.floor(cols),
              rows: Math.floor(rows)
            })
          }
        } else if (roll < 0.6) {
          res = markReady(state)
          if (
            (prev.phase === 'connecting' || prev.phase === 'reconnecting') &&
            !prev.cancelled &&
            prev.pendingResize !== null
          ) {
            const flushed = res.actions.find((act) => act.type === 'flushResize')
            expect(flushed).toMatchObject({
              type: 'flushResize',
              cols: prev.pendingResize.cols,
              rows: prev.pendingResize.rows
            })
            expect(res.state.pendingResize).toBeNull()
          }
        } else if (roll < 0.72) {
          res = beginReconnect(state)
          if (prev.zmodemActive && res.accepted) {
            expect(res.state.zmodemActive).toBe(false)
            expect(
              res.actions.some((act) => act.type === 'abortZmodem' && act.runId === prev.zmodemRunId)
            ).toBe(true)
          }
        } else if (roll < 0.84) {
          const runId = nextRunId++
          res = enterZmodem(state, runId)
          if (res.accepted) {
            expect(prev.phase).toBe('ready')
            expect(prev.zmodemActive).toBe(false)
            expect(prev.cancelled).toBe(false)
          }
        } else if (roll < 0.92) {
          const runId = rng() < 0.7 ? state.zmodemRunId : state.zmodemRunId + 99
          res = finishZmodem(state, runId)
        } else if (roll < 0.96) {
          res = cancelSession(state)
          if (prev.zmodemActive) {
            expect(res.actions.some((act) => act.type === 'abortZmodem')).toBe(true)
          }
        } else {
          res = markClosed(state)
          if (prev.zmodemActive) {
            expect(res.actions.some((act) => act.type === 'abortZmodem')).toBe(true)
          }
        }

        if (prev.cancelled || prev.phase === 'closed') {
          expect(res.state.phase).toBe('closed')
        }
        if (res.state.zmodemActive) {
          expect(res.state.phase).toBe('ready')
        }
        state = res.state
      }
    })
  }
})
