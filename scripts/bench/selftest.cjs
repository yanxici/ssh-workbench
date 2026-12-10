/**
 * 夹具自身可信度自检（章程第 11 节）：
 *   1. 人为注入 100ms 延迟 → 停顿检测必须变红
 *   2. PORTIX_NATIVE=0 → 原生路由断言必须变红（由 verify-log-replay --expect-native 验证）
 *   3. 篡改事件数 / 校验和 → 正确性门禁必须判 No-go
 *
 * 用法：node scripts/bench/selftest.cjs
 */
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { NodeSampler } = require('./lib/nodeSampler.cjs')
const { decide } = require('./lib/aggregate.cjs')

const ROOT = path.join(__dirname, '..', '..')

function busyWait(ms) {
  const end = performance.now() + ms
  while (performance.now() < end) {
    /* 故意卡住事件循环 */
  }
}

async function delayDetection() {
  const sampler = new NodeSampler({ intervalMs: 50 }).start()
  await new Promise((resolve) => setTimeout(resolve, 120))
  busyWait(100)
  await new Promise((resolve) => setTimeout(resolve, 120))
  const result = sampler.stop()
  const detected = result.maxStallMs >= 80
  return {
    name: '注入 100ms 延迟',
    pass: detected,
    observed: { maxStallMs: result.maxStallMs, maxEventLoopDelayMs: result.maxEventLoopDelayMs }
  }
}

function gateTamper() {
  const baseline = {
    events: 1000,
    sha256: 'aaa',
    firstT: 0,
    lastT: 600,
    sample: 'hello'
  }
  const check = (candidate) =>
    candidate.events === baseline.events &&
    candidate.sha256 === baseline.sha256 &&
    candidate.firstT === baseline.firstT &&
    candidate.lastT === baseline.lastT &&
    candidate.sample === baseline.sample
  const results = []
  results.push({
    name: '未篡改 → 正确性通过',
    pass: check({ ...baseline })
  })
  results.push({
    name: '事件数 +1 → No-go',
    pass: !check({ ...baseline, events: baseline.events + 1 })
  })
  results.push({
    name: 'SHA-256 篡改 → No-go',
    pass: !check({ ...baseline, sha256: 'bbb' })
  })
  results.push({
    name: '抽样内容篡改 → No-go',
    pass: !check({ ...baseline, sample: 'HELLO' })
  })
  const baselineStats = { playableMs: { median: 1000 } }
  const candidateStats = { playableMs: { median: 200 } }
  results.push({
    name: '正确性失败时判定函数必须返回 No-go',
    pass:
      decide({
        correct: false,
        baseline: baselineStats,
        candidate: candidateStats,
        primary: 'playableMs',
        threshold: { direction: -1, percent: 30 },
        tail: []
      }).verdict === 'No-go'
  })
  return results
}

function nativeFallback() {
  const result = spawnSync(
    process.execPath,
    [path.join(ROOT, 'scripts', 'run-vitest.cjs'), 'run', 'tests/unit/logReplay.test.ts'],
    {
      cwd: ROOT,
      env: { ...process.env, PORTIX_NATIVE: '0', PORTIX_EXPECT_NATIVE: '1' },
      encoding: 'utf8',
      timeout: 120000
    }
  )
  const output = `${result.stdout || ''}\n${result.stderr || ''}`
  return {
    name: 'PORTIX_NATIVE=0 → 原生路由断言变红',
    pass: result.status !== 0 && /原生路由断言必须变红/.test(output),
    exitCode: result.status,
    output: output.slice(-400)
  }
}

async function main() {
  const results = []
  results.push(await delayDetection())
  results.push(...gateTamper())
  results.push(nativeFallback())

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outDir = path.join(ROOT, 'stress-test-results', 'rust-perf', `${stamp}-mutation-selftest`)
  fs.mkdirSync(outDir, { recursive: true })
  const summary = {
    date: new Date().toISOString(),
    pass: results.every((item) => item.pass),
    results
  }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
  for (const item of results) console.log(`${item.pass ? 'PASS' : 'FAIL'}  ${item.name}`)
  console.log(`原始数据：${outDir}`)
  process.exit(summary.pass ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
