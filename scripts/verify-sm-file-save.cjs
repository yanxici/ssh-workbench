/**
 * fileSaveMachine 属性/随机乱序压力测试 + 历史回归验证。
 * 依赖 .tsc-verify 编译产物：npx tsc -p tsconfig.verify.json && node scripts/verify-sm-file-save.cjs
 */
const {
  createFileSaveState,
  isFileDirty,
  applyLocalEdit,
  requestSave,
  resolveSaveOk,
  resolveSaveConflict,
  resolveSaveError,
  clearConflict,
  markReloaded,
  cancelPendingClose
} = require('../.tsc-verify/shared/stateMachines/fileSaveMachine.js')

function mulberry32(seed) {
  let acc = seed >>> 0
  return () => {
    acc = (acc + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(acc ^ (acc >>> 15), 1 | acc)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

let pass = 0
let fail = 0
const failures = []

function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
  } else {
    fail += 1
    failures.push(`${name}${detail ? ` -> ${detail}` : ''}`)
  }
}

function assertInvariants(state, prevState, effects, ctx) {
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

/* ---------- 定向回归用例 ---------- */
{
  // 1. 保存期间继续编辑，落盘返回绝不丢改且不放行关闭
  let cur = createFileSaveState()
  cur = applyLocalEdit(cur).state
  const req = requestSave(cur, 1, { closeAfter: true, openTargetAfter: '/etc/hosts' })
  cur = req.state
  cur = applyLocalEdit(cur).state
  const okRes = resolveSaveOk(cur, 1)
  check(
    '回归1: 保存期间编辑后 resolveSaveOk 不丢改、保持脏态、不放行关闭',
    okRes.state.savedVersion === 1 &&
      okRes.state.version === 2 &&
      isFileDirty(okRes.state) === true &&
      okRes.effects.some((eff) => eff.type === 'needsFollowupSave') &&
      !okRes.effects.some((eff) => eff.type === 'allowClose' || eff.type === 'allowOpenTarget'),
    JSON.stringify(okRes)
  )
  // 补发二次保存后才允许关闭/切换
  const req2 = requestSave(okRes.state, 2)
  const okRes2 = resolveSaveOk(req2.state, 2)
  check(
    '回归2: 补发二次保存成功后推进 savedVersion 并放行挂起切换/关闭',
    okRes2.state.savedVersion === 2 &&
      !isFileDirty(okRes2.state) &&
      okRes2.effects.some((eff) => eff.type === 'allowOpenTarget' && eff.target === '/etc/hosts') &&
      okRes2.effects.some((eff) => eff.type === 'allowClose'),
    JSON.stringify(okRes2)
  )
}

{
  // 3. 单飞互斥与过期响应隔离
  let cur = applyLocalEdit(createFileSaveState()).state
  cur = requestSave(cur, 10).state
  const dup = requestSave(cur, 11, { closeAfter: true })
  check(
    '回归3: saving=true 时重复 requestSave 被拒绝且不覆写 inFlightId',
    dup.effects.length === 0 && dup.state.inFlightId === 10 && dup.state.pendingClose === false,
    JSON.stringify(dup)
  )
  const staleOk = resolveSaveOk(cur, 9)
  const staleErr = resolveSaveError(cur, 11, 'stale')
  const staleConflict = resolveSaveConflict(cur, 12)
  check(
    '回归4: 迟到/过期 saveId 的 ok/error/conflict 一律零污染忽略',
    staleOk.state === cur &&
      staleErr.state === cur &&
      staleConflict.state === cur &&
      staleOk.effects[0]?.type === 'ignoredStale',
    JSON.stringify({ staleOk, staleErr, staleConflict })
  )
}

{
  // 5. 失败/冲突不推进 savedVersion；markReloaded 归零脏态
  let cur = applyLocalEdit(createFileSaveState()).state
  cur = requestSave(cur, 20, { closeAfter: true }).state
  const conf = resolveSaveConflict(cur, 20)
  check(
    '回归5: resolveSaveConflict 释放 saving、置冲突且不推进 savedVersion',
    conf.state.saving === false &&
      conf.state.savedVersion === 0 &&
      conf.state.conflict === 'remote-changed' &&
      isFileDirty(conf.state),
    JSON.stringify(conf.state)
  )
  const cleared = clearConflict(conf.state).state
  const reqErr = requestSave(cleared, 21).state
  const errRes = resolveSaveError(reqErr, 21, 'EIO')
  check(
    '回归6: resolveSaveError 不推进 savedVersion 且记录 lastError',
    errRes.state.saving === false &&
      errRes.state.savedVersion === 0 &&
      errRes.state.lastError === 'EIO',
    JSON.stringify(errRes.state)
  )
  const reloaded = markReloaded(errRes.state).state
  check(
    '回归7: markReloaded 归零脏态并清除冲突与错误',
    !isFileDirty(reloaded) &&
      reloaded.savedVersion === reloaded.version &&
      reloaded.conflict === 'none' &&
      reloaded.lastError === null,
    JSON.stringify(reloaded)
  )
}

/* ---------- 多固定种子随机乱序属性测试（5 seeds × 600 steps = 3000 steps） ---------- */
const SEEDS = [101, 2026, 4096, 77777, 999983]
const STEPS_PER_SEED = 600
let totalSteps = 0

for (const seed of SEEDS) {
  const rng = mulberry32(seed)
  let state = createFileSaveState()
  let nextSaveId = 1
  const issuedIds = []
  const history = []

  try {
    for (let step = 0; step < STEPS_PER_SEED; step += 1) {
      totalSteps += 1
      const prev = state
      const roll = rng()
      let res
      let label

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
          throw new Error(`单飞互斥被破坏: prev=${prev.inFlightId} next=${res.state.inFlightId}`)
        }
      } else if (roll < 0.64) {
        const useCurrent = state.inFlightId !== null && rng() < 0.65
        const pickedId = useCurrent
          ? state.inFlightId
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
          if (res.state.savedVersion !== expectedSaved) {
            throw new Error(
              `绝不丢改不变量被破坏: expected savedVersion=${expectedSaved}, got ${res.state.savedVersion} (version=${prev.version})`
            )
          }
          if (prev.version > expectedSaved && !isFileDirty(res.state)) {
            throw new Error(
              `保存期间发生编辑但脏态丢失: version=${prev.version}, saved=${res.state.savedVersion}`
            )
          }
        }
      } else if (roll < 0.76) {
        const pickedId =
          state.inFlightId !== null && rng() < 0.6 ? state.inFlightId : Math.floor(rng() * nextSaveId)
        label = `resolveConflict(${pickedId})`
        res = resolveSaveConflict(state, pickedId)
        if (res.state.savedVersion !== prev.savedVersion) {
          throw new Error(
            `冲突分支违规推进了 savedVersion: ${prev.savedVersion} -> ${res.state.savedVersion}`
          )
        }
      } else if (roll < 0.88) {
        const pickedId =
          state.inFlightId !== null && rng() < 0.6 ? state.inFlightId : Math.floor(rng() * nextSaveId)
        label = `resolveError(${pickedId})`
        res = resolveSaveError(state, pickedId, 'net-err')
        if (res.state.savedVersion !== prev.savedVersion) {
          throw new Error(
            `错误分支违规推进了 savedVersion: ${prev.savedVersion} -> ${res.state.savedVersion}`
          )
        }
      } else if (roll < 0.93) {
        label = 'clearConflict'
        res = clearConflict(state)
      } else if (roll < 0.97) {
        label = 'cancelPendingClose'
        res = cancelPendingClose(state)
      } else {
        label = 'markReloaded'
        res = markReloaded(state)
        if (isFileDirty(res.state)) {
          throw new Error('markReloaded 后仍为脏态')
        }
      }

      history.push(`#${step}:${label}`)
      if (history.length > 20) history.shift()
      assertInvariants(res.state, prev, res.effects, `seed=${seed} step=${step} op=${label}`)
      state = res.state
    }
    check(`属性测试 seed=${seed} (${STEPS_PER_SEED} 步全不变量)`, true)
  } catch (err) {
    check(`属性测试 seed=${seed}`, false, `${err.message} | recent=${history.join(' -> ')}`)
  }
}

console.log(`fileSaveMachine 验证完成：共 ${totalSteps} 步随机测试，通过 ${pass}，失败 ${fail}`)
for (const item of failures) console.log(`  FAIL  ${item}`)
process.exit(fail === 0 ? 0 : 1)
