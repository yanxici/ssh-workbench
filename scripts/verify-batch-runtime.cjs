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
