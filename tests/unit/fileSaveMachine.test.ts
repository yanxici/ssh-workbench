import { describe, expect, it } from 'vitest'
import {
  applyLocalEdit,
  cancelPendingClose,
  clearConflict,
  createFileSaveState,
  isFileDirty,
  markReloaded,
  requestSave,
  resolveSaveConflict,
  resolveSaveError,
  resolveSaveOk,
  type FileSaveEffect,
  type FileSaveState,
  type FileSaveTransition
} from '@shared/stateMachines/fileSaveMachine'

function mulberry32(seed: number): () => number {
  let acc = seed >>> 0
  return () => {
    acc = (acc + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(acc ^ (acc >>> 15), 1 | acc)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

function assertInvariants(
  state: FileSaveState,
  prevState: FileSaveState,
  effects: readonly FileSaveEffect[],
  ctx: string
): void {
  if (state.version < prevState.version) {
    throw new Error(`version 回退: ${prevState.version} -> ${state.version} (${ctx})`)
  }
  if (state.savedVersion < 0 || state.savedVersion > state.version) {
    throw new Error(`savedVersion 越界: saved=${state.savedVersion}, ver=${state.version} (${ctx})`)
  }
  if (state.saving) {
    if (state.inFlightId === null || state.inFlightVersion === null) {
      throw new Error(`saving=true 但缺少 inFlight 元数据 (${ctx})`)
    }
    if (state.inFlightVersion > state.version || state.inFlightVersion < state.savedVersion) {
      throw new Error(`inFlightVersion 越界: ${state.inFlightVersion} (${ctx})`)
    }
  } else if (state.inFlightId !== null || state.inFlightVersion !== null) {
    throw new Error(`saving=false 但残留 inFlight 元数据 (${ctx})`)
  }
  if (isFileDirty(state) !== (state.version > state.savedVersion)) {
    throw new Error(`isFileDirty 与 version/savedVersion 不一致 (${ctx})`)
  }
  const hasCloseOrOpen = effects.some(
    (eff) => eff.type === 'allowClose' || eff.type === 'allowOpenTarget'
  )
  if (hasCloseOrOpen && isFileDirty(state)) {
    throw new Error(`脏态下违规发出关闭/切换许可: ${JSON.stringify(effects)} (${ctx})`)
  }
}

describe('fileSaveMachine', () => {
  it('保存期间继续编辑后落盘不丢改，补发二次保存后才放行关闭与切换', () => {
    let cur = createFileSaveState()
    cur = applyLocalEdit(cur).state
    cur = requestSave(cur, 1, { closeAfter: true, openTargetAfter: '/etc/hosts' }).state
    cur = applyLocalEdit(cur).state

    const okRes = resolveSaveOk(cur, 1)
    expect(okRes.state.savedVersion).toBe(1)
    expect(okRes.state.version).toBe(2)
    expect(isFileDirty(okRes.state)).toBe(true)
    expect(okRes.effects.some((eff) => eff.type === 'needsFollowupSave')).toBe(true)
    expect(
      okRes.effects.some((eff) => eff.type === 'allowClose' || eff.type === 'allowOpenTarget')
    ).toBe(false)

    const req2 = requestSave(okRes.state, 2)
    const okRes2 = resolveSaveOk(req2.state, 2)
    expect(okRes2.state.savedVersion).toBe(2)
    expect(isFileDirty(okRes2.state)).toBe(false)
    expect(
      okRes2.effects.some((eff) => eff.type === 'allowOpenTarget' && eff.target === '/etc/hosts')
    ).toBe(true)
    expect(okRes2.effects.some((eff) => eff.type === 'allowClose')).toBe(true)
  })

  it('单飞互斥与过期 saveId 响应零污染隔离', () => {
    let cur = applyLocalEdit(createFileSaveState()).state
    cur = requestSave(cur, 10).state

    const dup = requestSave(cur, 11, { closeAfter: true })
    expect(dup.effects).toHaveLength(0)
    expect(dup.state.inFlightId).toBe(10)
    expect(dup.state.pendingClose).toBe(false)

    const staleOk = resolveSaveOk(cur, 9)
    const staleErr = resolveSaveError(cur, 11, 'stale')
    const staleConflict = resolveSaveConflict(cur, 12)
    expect(staleOk.state).toBe(cur)
    expect(staleErr.state).toBe(cur)
    expect(staleConflict.state).toBe(cur)
    expect(staleOk.effects[0]?.type).toBe('ignoredStale')
  })

  it('冲突与失败不推进 savedVersion，markReloaded 归零脏态并清错误', () => {
    let cur = applyLocalEdit(createFileSaveState()).state
    cur = requestSave(cur, 20, { closeAfter: true }).state

    const conf = resolveSaveConflict(cur, 20)
    expect(conf.state.saving).toBe(false)
    expect(conf.state.savedVersion).toBe(0)
    expect(conf.state.conflict).toBe('remote-changed')
    expect(isFileDirty(conf.state)).toBe(true)

    const cleared = clearConflict(conf.state).state
    const reqErr = requestSave(cleared, 21).state
    const errRes = resolveSaveError(reqErr, 21, 'EIO')
    expect(errRes.state.saving).toBe(false)
    expect(errRes.state.savedVersion).toBe(0)
    expect(errRes.state.lastError).toBe('EIO')

    const reloaded = markReloaded(errRes.state).state
    expect(isFileDirty(reloaded)).toBe(false)
    expect(reloaded.savedVersion).toBe(reloaded.version)
    expect(reloaded.conflict).toBe('none')
    expect(reloaded.lastError).toBeNull()
  })

  it('cancelPendingClose 清除挂起的关闭与目标切换意图', () => {
    let cur = applyLocalEdit(createFileSaveState()).state
    cur = requestSave(cur, 30, { closeAfter: true, openTargetAfter: '/etc/fstab' }).state
    const canceled = cancelPendingClose(cur)
    expect(canceled.state.pendingClose).toBe(false)
    expect(canceled.state.pendingOpenTarget).toBeNull()
  })

  const SEEDS = [101, 2026, 4096, 77777, 999983]
  const STEPS_PER_SEED = 600

  for (const seed of SEEDS) {
    it(`属性测试 seed=${seed}（${STEPS_PER_SEED} 步全不变量）`, () => {
      const rng = mulberry32(seed)
      let state = createFileSaveState()
      let nextSaveId = 1
      const issuedIds: number[] = []
      const history: string[] = []

      for (let step = 0; step < STEPS_PER_SEED; step += 1) {
        const prev = state
        const roll = rng()
        let res: FileSaveTransition
        let label: string

        if (roll < 0.24) {
          label = 'edit'
          res = applyLocalEdit(state)
        } else if (roll < 0.44) {
          const saveId = nextSaveId++
          const closeAfter = rng() < 0.3
          const openTargetAfter = rng() < 0.25 ? `/tmp/file-${step}.txt` : undefined
          label = `reqSave(${saveId},close=${closeAfter})`
          res = requestSave(state, saveId, { closeAfter, openTargetAfter })
          if (res.effects.some((eff) => eff.type === 'startSave')) {
            issuedIds.push(saveId)
          }
          if (prev.saving && (res.state.inFlightId !== prev.inFlightId || res.effects.length > 0)) {
            throw new Error(
              `单飞互斥被破坏: prev=${prev.inFlightId} next=${res.state.inFlightId} | recent=${history.join(' -> ')}`
            )
          }
        } else if (roll < 0.64) {
          const useCurrent = state.inFlightId !== null && rng() < 0.65
          const pickedId = useCurrent
            ? (state.inFlightId as number)
            : issuedIds.length > 0
              ? issuedIds[Math.floor(rng() * issuedIds.length)]
              : 999999
          label = `resolveOk(${pickedId})`
          res = resolveSaveOk(state, pickedId)
          const wasActive = prev.saving && prev.inFlightId === pickedId
          if (!wasActive && res.state !== prev) {
            throw new Error(`过期 resolveSaveOk 污染了状态: picked=${pickedId}`)
          }
          if (wasActive && prev.inFlightVersion !== null) {
            const expectedSaved = Math.max(prev.savedVersion, prev.inFlightVersion)
            expect(res.state.savedVersion).toBe(expectedSaved)
            if (prev.version > expectedSaved) {
              expect(isFileDirty(res.state)).toBe(true)
            }
          }
        } else if (roll < 0.76) {
          const pickedId =
            state.inFlightId !== null && rng() < 0.6
              ? state.inFlightId
              : Math.floor(rng() * nextSaveId)
          label = `resolveConflict(${pickedId})`
          res = resolveSaveConflict(state, pickedId)
          expect(res.state.savedVersion).toBe(prev.savedVersion)
        } else if (roll < 0.88) {
          const pickedId =
            state.inFlightId !== null && rng() < 0.6
              ? state.inFlightId
              : Math.floor(rng() * nextSaveId)
          label = `resolveError(${pickedId})`
          res = resolveSaveError(state, pickedId, 'net-err')
          expect(res.state.savedVersion).toBe(prev.savedVersion)
        } else if (roll < 0.93) {
          label = 'clearConflict'
          res = clearConflict(state)
        } else if (roll < 0.97) {
          label = 'cancelPendingClose'
          res = cancelPendingClose(state)
        } else {
          label = 'markReloaded'
          res = markReloaded(state)
          expect(isFileDirty(res.state)).toBe(false)
        }

        history.push(`#${step}:${label}`)
        if (history.length > 20) history.shift()
        assertInvariants(res.state, prev, res.effects, `seed=${seed} step=${step} op=${label}`)
        state = res.state
      }
    })
  }
})
