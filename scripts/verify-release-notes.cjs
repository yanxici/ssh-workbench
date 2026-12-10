/**
 * 发布日志回归：确认发版链路不会发出「没有更新说明」的 Release。
 *
 * 历史：CI 里曾写死 `--notes "Release $tag"`，tag 一推正文就是一行占位符。
 * 后来改成仓库里放 release-notes-<tag>.md 并加硬门禁 —— 门禁是有效的，但每版
 * 一个文件的结果是 20 个版本 20 份重复正文，和 CHANGELOG 迟早分裂（改了一处
 * 忘另一处）。现在正文只有一个出口：CHANGELOG.md 的 `## [<ver>]` 段，发版时
 * 由 scripts/extract-release-notes.cjs 现抽。
 *
 * 判据（必须能在修复未落地时红）：
 *
 *   1. 工作流不得再出现 `--notes "Release $tag"` 这类占位符写法
 *   2. 创建 Release 必须走 `--notes-file`
 *   3. Release 已存在时的补写分支也必须走 `--notes-file`
 *   4. 工作流必须调用 scripts/extract-release-notes.cjs，且非零退出即失败
 *   5. 当前 package.json 版本能从 CHANGELOG 抽到 ≥ MIN_CHARS 的正文，且含版本号
 *   6. 仓库里不得再有 release-notes-v<ver>.md（防止回退到「每版一份」）
 *
 * 用法：node scripts/verify-release-notes.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const { extract, markedBlock, MIN_CHARS, MAX_CHARS, START, END } = require('./extract-release-notes.cjs')

const ROOT = path.join(__dirname, '..')
const WORKFLOW = path.join(ROOT, '.github', 'workflows', 'release.yml')

const results = []
function check(name, fn) {
  try {
    const detail = fn()
    results.push({ ok: true, name, detail })
  } catch (e) {
    results.push({ ok: false, name, detail: e.message })
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg)
}

// 本仓库工作流是 CRLF 安全写法：按 /\r?\n/ 切、去掉行尾 \r，
// 否则 `#.*$` 里的 `.` 不匹配 \r，注释剥不掉，解释历史根因的注释会被判违规。
const lines = []

let yml = ''
check('工作流文件存在', () => {
  assert(fs.existsSync(WORKFLOW), `找不到 ${WORKFLOW}`)
  yml = fs.readFileSync(WORKFLOW, 'utf8')
  for (const raw of yml.split(/\r?\n/)) lines.push(raw.replace(/\r$/, ''))
  return `${WORKFLOW} ${lines.length} 行`
})

check('不含 --notes "Release $tag" 占位符', () => {
  const offenders = []
  lines.forEach((line, i) => {
    const code = line.replace(/#.*$/, '')
    if (/--notes\s+\S/.test(code) && !/--notes-file/.test(code)) {
      offenders.push(`release.yml:${i + 1} → ${line.trim()}`)
    }
  })
  assert(offenders.length === 0, `发布步骤仍用 --notes 直接写正文（日志会退化成一行占位符）：\n    ${offenders.join('\n    ')}`)
  return '无 --notes 占位符写法'
})

check('创建 Release 时使用 --notes-file', () => {
  const creates = lines.filter((l) => /gh release create/.test(l.replace(/#.*$/, '')))
  assert(creates.length > 0, '工作流里找不到 gh release create')
  const bad = creates.filter((l) => !/--notes-file/.test(l))
  assert(bad.length === 0, `gh release create 缺 --notes-file：\n    ${bad.join('\n    ')}`)
  return `${creates.length} 处 gh release create 全部带 --notes-file`
})

check('Release 已存在时按占位符判定补写', () => {
  assert(/gh release edit/.test(yml), '没有 gh release edit：人工先建 Release 时日志无法补写')
  assert(/--notes-file/.test(yml.split('gh release edit')[1] || ''), 'gh release edit 没有跟 --notes-file，补写时拿不到日志文件')
  return '存在 gh release edit --notes-file 分支'
})

check('正文由 extract-release-notes.cjs 从 CHANGELOG 现抽', () => {
  assert(/node scripts\/extract-release-notes\.cjs/.test(yml), '工作流没有调用 scripts/extract-release-notes.cjs')
  assert(/\$LASTEXITCODE\s*-ne\s*0/.test(yml), '抽取器非零退出时工作流没有显式失败')
  assert(/exit 1/.test(yml.split('extract-release-notes.cjs')[1] || ''), '抽取器失败后没有 exit 1，会拿空正文发版')
  return '调用抽取器 + 非零退出 exit 1'
})

check(`本版有短摘要块，长度 ${MIN_CHARS}–${MAX_CHARS} 字符`, () => {
  const ver = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version
  assert(markedBlock(ver), `CHANGELOG [${ver}] 没有 ${START} … ${END} 块 —— Release 正文只写用户看得懂的变化，根因/文件路径/验证项留在下面的详细条目里`)
  const len = extract(ver).trim().length
  assert(len >= MIN_CHARS, `短摘要只有 ${len} 字符（下限 ${MIN_CHARS}），疑似占位符`)
  assert(len <= MAX_CHARS, `短摘要 ${len} 字符，超过上限 ${MAX_CHARS} —— 只写「更新了啥」，别把实现细节搬到 Release 页面`)
  return `短摘要 ${len} 字符`
})

check('仓库里没有残留的 release-notes-v<ver>.md', () => {
  const left = fs.readdirSync(ROOT).filter((f) => /^release-notes-v[0-9.]+\.md$/.test(f))
  assert(left.length === 0, `仍存在 ${left.join(', ')} —— 正文已由 CHANGELOG 现抽，这些文件会重新制造两份正文`)
  return '无残留'
})

// ── 输出 ─────────────────────────────────────────────────────────────
const pad = (s, n) => s + ' '.repeat(Math.max(0, n - [...s].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0)))
let failed = 0
console.log('\n发布日志回归 (verify-release-notes)\n')
for (const r of results) {
  console.log(`  ${r.ok ? 'PASS' : 'FAIL'}  ${pad(r.name, 46)} ${r.detail}`)
  if (!r.ok) failed++
}
console.log(`\n${failed === 0 ? `全部通过 (${results.length}/${results.length})` : `失败 ${failed}/${results.length}`}\n`)
process.exit(failed === 0 ? 0 : 1)
