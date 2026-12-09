/**
 * sessionLifecycleMachine 属性/随机乱序压力测试 + 历史回归验证。
 * 依赖 .tsc-verify 编译产物：npx tsc -p tsconfig.verify.json && node scripts/verify-sm-session-lifecycle.cjs
 */
const {
  createSessionLifecycleState,
  beginConnect,
  requestResize,
  markReady,
  beginReconnect,
  enterZmodem,
  finishZmodem,
  cancelSession,
  markClosed
} = require('../.tsc-verify/shared/stateMachines/sessionLifecycleMachine.js')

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

/* ---------- 定向回归用例 ---------- */
{
  // 1. connecting 期多次 resize + 非法尺寸干扰，markReady 冲刷最新合法尺寸
  let st = beginConnect(createSessionLifecycleState()).state
  st = requestResize(st, 90, 30).state
  const bad1 = requestResize(st, 0, 24)
  const bad2 = requestResize(bad1.state, NaN, 24)
  st = requestResize(bad2.state, 120, 40).state
  const ready = markReady(st)
  check(
    '回归1: connecting 期缓存最新合法尺寸，非法尺寸不破坏 pendingResize，markReady 冲刷 flushResize',
    !bad1.accepted &&
      !bad2.accepted &&
      ready.accepted &&
      ready.state.phase === 'ready' &&
      ready.state.pendingResize === null &&
      ready.state.appliedResize?.cols === 120 &&
      ready.state.appliedResize?.rows === 40 &&
      ready.actions.some((act) => act.type === 'flushResize' && act.cols === 120 && act.rows === 40),
    JSON.stringify(ready)
  )
}

{
  // 2. ZMODEM 互斥与断线必清
  let st = markReady(beginConnect(createSessionLifecycleState()).state).state
  const enter1 = enterZmodem(st, 1)
  const enter2 = enterZmodem(enter1.state, 2)
  const reconn = beginReconnect(enter1.state)
  check(
    '回归2: ZMODEM 并发重入被拒绝，断线重连强制清空 zmodemActive 并发出 abortZmodem',
    enter1.accepted &&
      !enter2.accepted &&
      reconn.accepted &&
      reconn.state.phase === 'reconnecting' &&
      reconn.state.zmodemActive === false &&
      reconn.actions.some((act) => act.type === 'abortZmodem' && act.runId === 1),
    JSON.stringify({ enter2, reconn })
  )
  // 3. 重连期 resize 缓存并在重连就绪后冲刷
  const rResize = requestResize(reconn.state, 132, 42)
  const rReady = markReady(beginConnect(rResize.state).state)
  check(
    '回归3: reconnecting 期 resize 保留至重连 markReady 并冲刷',
    rResize.accepted &&
      rReady.state.appliedResize?.cols === 132 &&
      rReady.state.appliedResize?.rows === 42 &&
      rReady.actions.some((act) => act.type === 'flushResize' && act.cols === 132 && act.rows === 42),
    JSON.stringify(rReady)
  )
}

{
  // 4. 取消/关闭终态不复活
  let st = beginConnect(createSessionLifecycleState()).state
  st = cancelSession(st).state
  const lateReady = markReady(st)
  const lateReconn = beginReconnect(st)
  const lateZm = enterZmodem(st, 5)
  const lateResize = requestResize(st, 80, 24)
  check(
    '回归4: cancelSession 终态后迟到事件全部拒绝不复活',
    st.cancelled === true &&
      st.phase === 'closed' &&
      !lateReady.accepted &&
      !lateReconn.accepted &&
      !lateZm.accepted &&
      !lateResize.accepted &&
      lateReady.state.phase === 'closed',
    JSON.stringify({ lateReady, lateReconn, lateZm })
  )
}

/* ---------- 多固定种子随机乱序属性测试（5 seeds × 600 steps = 3000 steps） ---------- */
const SEEDS = [42, 1337, 2026, 31415, 271828]
const STEPS_PER_SEED = 600
let totalSteps = 0

for (const seed of SEEDS) {
  const rng = mulberry32(seed)
  let state = createSessionLifecycleState()
  let nextRunId = 1
  const history = []

  try {
    for (let step = 0; step < STEPS_PER_SEED; step += 1) {
      totalSteps += 1
      if ((state.cancelled || state.phase === 'closed') && rng() < 0.12) {
        state = createSessionLifecycleState()
      }
      const prev = state
      const roll = rng()
      let res
      let label

      if (roll < 0.16) {
        label = 'beginConnect'
        res = beginConnect(state)
      } else if (roll < 0.42) {
        const invalid = rng() < 0.2
        const cols = invalid ? (rng() < 0.5 ? 0 : -10) : 40 + Math.floor(rng() * 160)
        const rows = invalid ? (rng() < 0.5 ? NaN : -5) : 12 + Math.floor(rng() * 60)
        label = `resize(${cols}x${rows})`
        res = requestResize(state, cols, rows)
        if (invalid && (res.accepted || res.state.pendingResize !== prev.pendingResize)) {
          throw new Error(`非法尺寸被接受或破坏了 pendingResize: ${cols}x${rows}`)
        }
        if (!invalid && (prev.phase === 'connecting' || prev.phase === 'reconnecting')) {
          if (
            !res.accepted ||
            res.state.pendingResize?.cols !== Math.floor(cols) ||
            res.state.pendingResize?.rows !== Math.floor(rows)
          ) {
            throw new Error(`建连/重连期合法 resize 丢失: ${cols}x${rows}`)
          }
        }
      } else if (roll < 0.6) {
        label = 'markReady'
        res = markReady(state)
        if ((prev.phase === 'connecting' || prev.phase === 'reconnecting') && !prev.cancelled) {
          if (prev.pendingResize !== null) {
            const flushed = res.actions.find((act) => act.type === 'flushResize')
            if (
              !flushed ||
              flushed.cols !== prev.pendingResize.cols ||
              flushed.rows !== prev.pendingResize.rows ||
              res.state.pendingResize !== null
            ) {
              throw new Error(
                `markReady 未冲刷 pendingResize: ${JSON.stringify(prev.pendingResize)}`
              )
            }
          }
        }
      } else if (roll < 0.72) {
        label = 'beginReconnect'
        res = beginReconnect(state)
        if (prev.zmodemActive && res.accepted) {
          if (
            res.state.zmodemActive ||
            !res.actions.some((act) => act.type === 'abortZmodem' && act.runId === prev.zmodemRunId)
          ) {
            throw new Error('beginReconnect 未清理 ZMODEM 或缺少 abortZmodem 动作')
          }
        }
      } else if (roll < 0.84) {
        const runId = nextRunId++
        label = `enterZmodem(${runId})`
        res = enterZmodem(state, runId)
        if (res.accepted && (prev.phase !== 'ready' || prev.zmodemActive || prev.cancelled)) {
          throw new Error('非 ready 态或并发态违规进入 ZMODEM')
        }
      } else if (roll < 0.92) {
        const runId = rng() < 0.7 ? state.zmodemRunId : state.zmodemRunId + 99
        label = `finishZmodem(${runId})`
        res = finishZmodem(state, runId)
      } else if (roll < 0.96) {
        label = 'cancelSession'
        res = cancelSession(state)
        if (prev.zmodemActive && !res.actions.some((act) => act.type === 'abortZmodem')) {
          throw new Error('cancelSession 未发出 abortZmodem')
        }
      } else {
        label = 'markClosed'
        res = markClosed(state)
        if (prev.zmodemActive && !res.actions.some((act) => act.type === 'abortZmodem')) {
          throw new Error('markClosed 未发出 abortZmodem')
        }
      }

      if ((prev.cancelled || prev.phase === 'closed') && res.state.phase !== 'closed') {
        throw new Error(`终态违规复活: ${prev.phase} -> ${res.state.phase} via ${label}`)
      }
      if (res.state.zmodemActive && res.state.phase !== 'ready') {
        throw new Error(`非 ready 态存在活跃 ZMODEM: phase=${res.state.phase}`)
      }

      history.push(`#${step}:${label}`)
      if (history.length > 20) history.shift()
      state = res.state
    }
    check(`属性测试 seed=${seed} (${STEPS_PER_SEED} 步全不变量)`, true)
  } catch (err) {
    check(`属性测试 seed=${seed}`, false, `${err.message} | recent=${history.join(' -> ')}`)
  }
}

console.log(
  `sessionLifecycleMachine 验证完成：共 ${totalSteps} 步随机测试，通过 ${pass}，失败 ${fail}`
)
for (const item of failures) console.log(`  FAIL  ${item}`)
process.exit(fail === 0 ? 0 : 1)
