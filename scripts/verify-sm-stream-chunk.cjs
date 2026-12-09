/**
 * streamChunkMachine 属性/随机乱序压力测试 + 历史回归验证。
 * 依赖 .tsc-verify 编译产物：npx tsc -p tsconfig.verify.json && node scripts/verify-sm-stream-chunk.cjs
 */
const {
  createStreamChunkState,
  beginStream,
  acceptChunk,
  finishStream,
  cancelStream,
  failStream
} = require('../.tsc-verify/shared/stateMachines/streamChunkMachine.js')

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
  // 1. 用户连续取消 10 次绝不触发 gzip 熔断
  let st = createStreamChunkState(3)
  for (let idx = 0; idx < 10; idx += 1) {
    const sid = `cancel-${idx}`
    st = beginStream(st, sid, 'gzip', 4096).state
    st = cancelStream(st, sid).state
  }
  check(
    '回归1: 连续用户取消 10 次绝不递增 gzipConsecutiveFailures 也不触发熔断',
    st.gzipConsecutiveFailures === 0 && st.gzipBreakerTripped === false,
    JSON.stringify(st)
  )
}

{
  // 2. 真实 gzip 失败累计到阈值触发熔断，中途一次成功清零计数
  let st = createStreamChunkState(3)
  st = beginStream(st, 'g1', 'gzip', 1000).state
  st = failStream(st, 'g1', 'timeout', true).state
  st = beginStream(st, 'g2', 'gzip', 1000).state
  st = failStream(st, 'g2', 'timeout', true).state
  st = beginStream(st, 'g3', 'gzip', 1000).state
  st = finishStream(st, 'g3').state
  check(
    '回归2: 两次失败后一次成功清零 gzipConsecutiveFailures',
    st.gzipConsecutiveFailures === 0 && st.gzipBreakerTripped === false,
    JSON.stringify(st)
  )
  for (let idx = 4; idx <= 6; idx += 1) {
    st = beginStream(st, `g${idx}`, 'gzip', 1000).state
    st = failStream(st, `g${idx}`, 'timeout', true).state
  }
  check(
    '回归3: 连续 3 次真实 gzip 失败触发熔断',
    st.gzipConsecutiveFailures === 3 && st.gzipBreakerTripped === true,
    JSON.stringify(st)
  )
}

{
  // 3. 乱序到达 + 重复分片 + 非法字节长度 + 过期流隔离
  let st = beginStream(createStreamChunkState(3), 's1', 'sftp', 100).state
  const r2 = acceptChunk(st, 's1', 2, 30)
  const r1 = acceptChunk(r2.state, 's1', 1, 20)
  const rDup = acceptChunk(r1.state, 's1', 2, 30)
  const rBad = acceptChunk(rDup.state, 's1', 0, -5)
  const r0 = acceptChunk(rBad.state, 's1', 0, 10)
  const rStale = acceptChunk(r0.state, 'old-stream', 3, 40)
  check(
    '回归4: 乱序暂存后 seq=0 到达一次性冲刷 [0,1,2] 且字节和精确为 60',
    r2.drainedSeqs.length === 0 &&
      r1.drainedSeqs.length === 0 &&
      rDup.duplicate === true &&
      rBad.accepted === false &&
      JSON.stringify(r0.drainedSeqs) === '[0,1,2]' &&
      r0.state.receivedBytes === 60 &&
      r0.state.expectedSeq === 3 &&
      rStale.accepted === false &&
      rStale.state === r0.state,
    JSON.stringify({ r0, rStale })
  )
  const fin = finishStream(r0.state, 's1')
  const afterDone = acceptChunk(fin.state, 's1', 3, 40)
  check(
    '回归5: 终态后迟到分片被拒绝且零状态变化',
    fin.accepted && !afterDone.accepted && afterDone.state === fin.state,
    JSON.stringify(afterDone)
  )
}

/* ---------- 多固定种子随机乱序属性测试（5 seeds × 600 steps = 3000 steps） ---------- */
const SEEDS = [17, 512, 2026, 65537, 888888]
const STEPS_PER_SEED = 600
let totalSteps = 0

for (const seed of SEEDS) {
  const rng = mulberry32(seed)
  const threshold = 2 + (seed % 3)
  let state = createStreamChunkState(threshold)
  let streamCounter = 0
  const knownIds = []
  let deliveredLedger = new Map()
  const history = []

  try {
    for (let step = 0; step < STEPS_PER_SEED; step += 1) {
      totalSteps += 1
      const prev = state
      const roll = rng()
      let label

      if (roll < 0.14 || state.activeStreamId === null) {
        const sid = `st-${++streamCounter}`
        const mode = rng() < 0.65 ? 'gzip' : 'sftp'
        const total = Math.floor(rng() * 100000)
        label = `begin(${sid},${mode})`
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
        label = `chunk(${sid},seq=${seq},len=${byteLen})`
        const res = acceptChunk(state, sid, seq, byteLen)
        const isStale = prev.phase !== 'streaming' || prev.activeStreamId !== sid
        if (isStale && (res.accepted || res.state !== prev)) {
          throw new Error(`过期流分片未被隔离: sid=${sid}, active=${prev.activeStreamId}`)
        }
        if (byteLen < 0 && res.accepted) {
          throw new Error(`负字节长度被错误接受: byteLen=${byteLen}`)
        }
        if (res.accepted) {
          for (const drained of res.drainedSeqs) {
            if (deliveredLedger.has(drained)) {
              throw new Error(`重复冲刷分片 seq=${drained}`)
            }
            const chunkSize = drained === seq ? Math.floor(byteLen) : prev.pendingChunks[drained]
            deliveredLedger.set(drained, chunkSize)
          }
        }
        if (res.state.receivedBytes < prev.receivedBytes) {
          throw new Error(
            `receivedBytes 非单调: ${prev.receivedBytes} -> ${res.state.receivedBytes}`
          )
        }
        state = res.state
      } else if (roll < 0.78) {
        const sid = rng() < 0.75 ? state.activeStreamId : 'wrong-stream'
        label = `finish(${sid})`
        const res = finishStream(state, sid)
        if (prev.phase === 'streaming' && prev.activeStreamId === sid) {
          if (prev.mode === 'gzip' && res.state.gzipConsecutiveFailures !== 0) {
            throw new Error('gzip 成功完成后未清零 gzipConsecutiveFailures')
          }
        } else if (res.accepted || res.state !== prev) {
          throw new Error('过期 finishStream 污染了状态')
        }
        state = res.state
      } else if (roll < 0.89) {
        const sid = rng() < 0.75 ? state.activeStreamId : 'wrong-stream'
        label = `cancel(${sid})`
        const res = cancelStream(state, sid)
        if (
          res.state.gzipConsecutiveFailures !== prev.gzipConsecutiveFailures ||
          res.state.gzipBreakerTripped !== prev.gzipBreakerTripped
        ) {
          throw new Error(
            `cancelStream 误修改了 gzip 熔断计数/状态: failures ${prev.gzipConsecutiveFailures}->${res.state.gzipConsecutiveFailures}, tripped ${prev.gzipBreakerTripped}->${res.state.gzipBreakerTripped}`
          )
        }
        state = res.state
      } else {
        const sid = rng() < 0.75 ? state.activeStreamId : 'wrong-stream'
        const countsAsGzip = rng() < 0.6
        label = `fail(${sid},gzipFail=${countsAsGzip})`
        const res = failStream(state, sid, 'err', countsAsGzip)
        if (prev.phase === 'streaming' && prev.activeStreamId === sid) {
          const expectedInc = countsAsGzip && prev.mode === 'gzip' ? 1 : 0
          if (res.state.gzipConsecutiveFailures !== prev.gzipConsecutiveFailures + expectedInc) {
            throw new Error('failStream 计数异常')
          }
        } else if (res.accepted || res.state !== prev) {
          throw new Error('过期 failStream 污染了状态')
        }
        state = res.state
      }

      let exactBytes = 0
      for (const val of deliveredLedger.values()) exactBytes += val
      if (state.receivedBytes !== exactBytes) {
        throw new Error(`字节账本不一致: state=${state.receivedBytes}, exact=${exactBytes}`)
      }
      if (state.expectedSeq !== deliveredLedger.size) {
        throw new Error(
          `连续交付序数不一致: expectedSeq=${state.expectedSeq}, ledger=${deliveredLedger.size}`
        )
      }
      history.push(`#${step}:${label}`)
      if (history.length > 20) history.shift()
    }
    check(`属性测试 seed=${seed} (${STEPS_PER_SEED} 步全不变量)`, true)
  } catch (err) {
    check(`属性测试 seed=${seed}`, false, `${err.message} | recent=${history.join(' -> ')}`)
  }
}

console.log(`streamChunkMachine 验证完成：共 ${totalSteps} 步随机测试，通过 ${pass}，失败 ${fail}`)
for (const item of failures) console.log(`  FAIL  ${item}`)
process.exit(fail === 0 ? 0 : 1)
