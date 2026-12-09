/**
 * 变更粒度预算脚本（check-diff-budget.cjs）纯 Node 单测。
 */
const assert = require('node:assert/strict')
const {
  isSourceFile,
  parseNumstat,
  evaluateDiffBudget
} = require('./check-diff-budget.cjs')

const cases = []
function test(name, fn) {
  try {
    fn()
    cases.push({ ok: true, name })
  } catch (err) {
    cases.push({ ok: false, name, error: err.message })
  }
}

test('小改动在预算内通过（含纯删除重构不罚分）', () => {
  const res = evaluateDiffBudget({
    files: [
      { path: 'src/main/ipc/sftp.ts', insertions: 80, deletions: 420 },
      { path: 'src/renderer/src/App.tsx', insertions: 40, deletions: 180 },
      { path: 'native/crates/portix-core/src/lib.rs', insertions: 30, deletions: 50 }
    ]
  })
  assert.equal(res.ok, true)
  assert.equal(res.exitCode, 0)
  assert.equal(res.filesChanged, 3)
  assert.equal(res.insertions, 150)
  assert.equal(res.deletions, 650)
  assert.equal(res.violations.length, 0)
})

test('超过 500 新增源码行拦截', () => {
  const res = evaluateDiffBudget({
    files: [
      { path: 'src/main/session.ts', insertions: 301, deletions: 10 },
      { path: 'src/renderer/src/Terminal.tsx', insertions: 200, deletions: 5 }
    ]
  })
  assert.equal(res.ok, false)
  assert.equal(res.exitCode, 1)
  assert.equal(res.warned, false)
  assert.equal(res.insertions, 501)
  assert.equal(res.violations.length, 1)
})

test('超过 10 个源码文件拦截', () => {
  const files = Array.from({ length: 11 }, (_, i) => ({
    path: `src/shared/mod-${i}.ts`,
    insertions: 10,
    deletions: 0
  }))
  const res = evaluateDiffBudget({ files })
  assert.equal(res.ok, false)
  assert.equal(res.exitCode, 1)
  assert.equal(res.filesChanged, 11)
  assert.equal(res.violations.length, 1)
})

test('忽略非源码文件（docs/scripts/lockfile/.d.ts/构建产物）', () => {
  const files = [
    { path: 'docs/agents/gates-and-review.md', insertions: 900, deletions: 0 },
    { path: 'scripts/verify-file-size.cjs', insertions: 600, deletions: 0 },
    { path: 'package-lock.json', insertions: 5000, deletions: 1200 },
    { path: 'src/shared/env.d.ts', insertions: 800, deletions: 0 },
    { path: 'out/main/index.js', insertions: 2000, deletions: 0 },
    { path: 'src/shared/ipc.ts', insertions: 20, deletions: 5 }
  ]
  const res = evaluateDiffBudget({ files })
  assert.equal(res.ok, true)
  assert.equal(res.exitCode, 0)
  assert.equal(res.filesChanged, 1)
  assert.equal(res.insertions, 20)
  assert.equal(res.ignoredCount, 5)
  assert.equal(isSourceFile('src/shared/env.d.ts'), false)
  assert.equal(isSourceFile('native/crates/portix-core/src/zmodem.rs'), true)
})

test('--warn-only 超标时输出告警但返回 0', () => {
  const res = evaluateDiffBudget(
    {
      files: [{ path: 'src/main/big.ts', insertions: 650, deletions: 0 }]
    },
    { warnOnly: true }
  )
  assert.equal(res.ok, false)
  assert.equal(res.warned, true)
  assert.equal(res.exitCode, 0)
  assert.equal(res.violations.length, 1)
})

test('parseNumstat 正确解析普通路径与重命名路径', () => {
  const raw = [
    '12\t3\tsrc/shared/ipc.ts',
    '5\t0\tsrc/main/{old => new}/helper.ts',
    '-\t-\tresources/icon.png'
  ].join('\n')
  const parsed = parseNumstat(raw)
  assert.equal(parsed.length, 3)
  assert.deepEqual(parsed[0], { path: 'src/shared/ipc.ts', insertions: 12, deletions: 3 })
  assert.deepEqual(parsed[1], { path: 'src/main/new/helper.ts', insertions: 5, deletions: 0 })
  assert.deepEqual(parsed[2], { path: 'resources/icon.png', insertions: 0, deletions: 0 })
})

let failed = 0
console.log('\n变更粒度预算工具单测 (verify-diff-budget-tool)\n')
for (const c of cases) {
  console.log(`  ${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.error ? ' — ' + c.error : ''}`)
  if (!c.ok) failed++
}
console.log(`\n${failed === 0 ? `全部通过 (${cases.length}/${cases.length})` : `失败 ${failed}/${cases.length}`}\n`)
process.exit(failed === 0 ? 0 : 1)
