/** 真实运行时单测：加载纯 TS 辅助模块并验证边界行为。 */
const fs = require('node:fs')
const path = require('node:path')
const { transformSync } = require('esbuild')

const ROOT = path.join(__dirname, '..')
let failed = 0

function loadTs(rel) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
  const code = transformSync(src, { loader: 'ts', format: 'cjs', target: 'node22' }).code
  const mod = { exports: {} }
  new Function('exports', 'module', 'require', code)(mod.exports, mod, require)
  return mod.exports
}

function check(name, cond, detail) {
  if (cond) console.log(`  ok  ${name}`)
  else {
    failed++
    console.error(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const { normalizeQuickConnect } = loadTs('src/shared/quickConnect.ts')
check('Quick Connect host:port', normalizeQuickConnect('192.168.1.2:2222') === 'ssh -p 2222 192.168.1.2')
check('Quick Connect user@host', normalizeQuickConnect('root@10.0.0.1') === 'ssh root@10.0.0.1')
check('Quick Connect IPv6', normalizeQuickConnect('[::1]:2222') === 'ssh -p 2222 ::1')
check('Quick Connect 完整 ssh 命令不重复加前缀', normalizeQuickConnect('ssh -p 22 a@b') === 'ssh -p 22 a@b')

const { selectionAsRemotePath } = loadTs('src/shared/remotePathSelection.ts')
check('路径识别绝对路径', selectionAsRemotePath('/var/log/app.log') === '/var/log/app.log')
check('路径识别拒绝空白', selectionAsRemotePath('/var/log/a b.log') === null)
check('路径识别拒绝相对路径', selectionAsRemotePath('var/log/app.log') === null)

const { stampSerialChunk } = loadTs('src/shared/serialTimestamp.ts')
const stamped = stampSerialChunk('runtime-s1', 'a\nb')
check('串口时间戳按行首注入', /^\[\d{2}:\d{2}:\d{2}\.\d{3}\] a\n\[\d{2}:\d{2}:\d{2}\.\d{3}\] b$/.test(stamped), stamped)
const noPrefix = stampSerialChunk('runtime-s1', 'c')
check('串口时间戳续行不重复前缀', noPrefix === 'c', noPrefix)

/*
 * 差分测试：按 \n 切片的新实现必须与逐字符参考实现完全一致。
 * 只测「有没有前缀」看不出边界问题（空串、连续换行、CRLF、跨 chunk 断行），
 * 而这些恰好是改写最容易改坏的地方。
 */
function refStamp(sessionId, data) {
  let atLineStart = refState.get(sessionId) ?? true
  const parts = []
  for (const ch of data) {
    if (atLineStart) {
      parts.push(STAMP)
      atLineStart = false
    }
    parts.push(ch)
    if (ch === '\n') atLineStart = true
  }
  refState.set(sessionId, atLineStart)
  return parts.join('')
}
const refState = new Map()
// 参考实现里的时间戳取实际值时也要吃掉真实时间，这里把 [..] 前缀统一成正则比对
const STAMP = '\u0000'
function normalize(s) {
  return s.replace(/\[\d{2}:\d{2}:\d{2}\.\d{3}\] /g, STAMP)
}
const cases = [
  ['empty', ''],
  ['single-nl', '\n'],
  ['double-nl', 'a\n\nb'],
  ['crlf', 'x\r\ny\r\n'],
  ['no-trailing-nl', 'line1\nline2'],
  ['long', Array.from({ length: 50 }, (_, i) => `row${i}`).join('\n')]
]
let diffOk = true
let diffDetail = ''
for (const [name, text] of cases) {
  // 逐字符切片喂给两边：顺带验证跨 chunk 断行的行首状态
  const got = []
  const want = []
  const sid = `diff-${name}`
  for (const ch of text) {
    got.push(stampSerialChunk(sid, ch))
    want.push(refStamp(sid, ch))
  }
  const a = normalize(got.join(''))
  const c = normalize(want.join(''))
  if (a !== c) {
    diffOk = false
    diffDetail = `${name}: got=${JSON.stringify(a)} want=${JSON.stringify(c)}`
    break
  }
}
check('串口时间戳切片实现与逐字符参考实现一致', diffOk, diffDetail)
check('串口时间戳空 chunk 返回空串', stampSerialChunk('diff-empty', '') === '', stampSerialChunk('diff-empty', ''))
/*
 * 空 chunk 不能重置行首状态：先喂 'a' 把 atLineStart 打成 false，再喂 '' + 'z'，
 * 若空串路径上顺手把状态写回 true（很容易写成先 set 再 early-return），'z' 就会多出戳。
 * 新 sessionId 的初值本来就是行首，拿它测这件事没有区分度。
 */
stampSerialChunk('diff-empty2', 'a')
stampSerialChunk('diff-empty2', '')
const afterEmpty = stampSerialChunk('diff-empty2', 'z')
check('串口时间戳空 chunk 不重置行首状态', afterEmpty === 'z', JSON.stringify(afterEmpty))

const { scanKeywordChunk } = loadTs('src/shared/serialKeywordScan.ts')
const keywords = ['Kernel panic', 'Out of memory', 'Call Trace']
const first = scanKeywordChunk('', 'Kernel pa', keywords)
const second = scanKeywordChunk(first.tail, 'nic', keywords)
check('关键字跨分片命中', second.hits['Kernel panic'] === 1, JSON.stringify(second.hits))
const complete = scanKeywordChunk('', 'Call Trace\n', keywords)
const afterComplete = scanKeywordChunk(complete.tail, 'x', keywords)
check(
  '已命中关键字不因后续单字节分片重复计数',
  complete.hits['Call Trace'] === 1 && !afterComplete.hits['Call Trace'],
  JSON.stringify({ complete: complete.hits, after: afterComplete.hits })
)

if (failed > 0) {
  console.error(`\nBatch runtime 守卫失败：${failed} 项`)
  process.exit(1)
}
console.log('\nBatch runtime 守卫通过')
