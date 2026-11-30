/**
 * 会话输出总线回归：验证「终端未就绪时缓冲、就绪后按序排空」这条数据通路。
 *
 * 覆盖：
 *   1) 未就绪时入队，sink 不会被提前调用；
 *   2) registry + ensureZmodem 完成后（markSessionReady）按 FIFO 排空；
 *   3) raw 原样保留，ZMODEM 路由能在排空时看到完整 base64；
 *   4) 单会话 256KB 上限，超限从头部淘汰最旧分片；
 *   5) forget 清理后不重放旧帧；
 *   6) sink 晚于 ready 注册（StrictMode / effect 顺序）也能补排空。
 *
 * 用法：node scripts/verify-session-databus.cjs
 */
const fs = require('fs')
const path = require('path')
const os = require('os')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'session-databus-'))
const bundle = path.join(OUT_DIR, 'session-data-bus.cjs')

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    fails.push(`${name}${detail ? ' -> ' + detail : ''}`)
  }
}

esbuild.buildSync({
  entryPoints: [path.join(ROOT, 'src/renderer/src/lib/sessionDataBus.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  logLevel: 'error'
})

const bus = require(bundle)

/* 1) 未就绪缓冲 + 就绪后有序排空 */
{
  bus.resetSessionDataBus()
  const got = []
  bus.pushSessionData('s1', { data: 'a', raw: 'QQ==' })
  bus.pushSessionData('s1', { data: 'b', raw: 'Qg==' })
  bus.setSessionDataSink((id, frame) => got.push([id, frame.data, frame.raw]))
  check('未就绪时 sink 不被提前调用', got.length === 0, `got=${got.length}`)
  check('未就绪时字节计入积压', bus.sessionDataPendingBytes('s1') > 0)
  bus.markSessionReady('s1')
  check(
    '就绪后按 FIFO 排空且 raw 原样保留',
    got.length === 2 &&
      got[0][0] === 's1' &&
      got[0][1] === 'a' &&
      got[0][2] === 'QQ==' &&
      got[1][1] === 'b' &&
      got[1][2] === 'Qg==',
    JSON.stringify(got)
  )
  check('排空后积压清零', bus.sessionDataPendingBytes('s1') === 0)
}

/* 2) 已就绪直通 + ZMODEM 帧的 raw 不被改写 */
{
  bus.resetSessionDataBus()
  const got = []
  bus.setSessionDataSink((id, frame) => got.push(frame))
  bus.markSessionReady('s2')
  bus.pushSessionData('s2', { data: 'plain', raw: '' })
  bus.pushSessionData('s2', { data: '�', raw: 'AAECAwQ=' })
  check('就绪后立即直通，不排队', got.length === 2 && bus.sessionDataPendingBytes('s2') === 0)
  check(
    '二进制 ZMODEM 帧的 raw 完整到达 sink',
    got[1].raw === 'AAECAwQ=' && got[1].data === '�',
    JSON.stringify(got[1])
  )
}

/* 3) 256KB 上限：超限从头部淘汰，保留最新帧 */
{
  bus.resetSessionDataBus()
  const chunk = 'x'.repeat(64 * 1024)
  for (let i = 0; i < 5; i++) {
    bus.pushSessionData('s3', { data: chunk, raw: '' })
  }
  const pending = bus.sessionDataPendingBytes('s3')
  check(
    '单会话积压不超过 256KB',
    pending <= bus.SESSION_DATA_MAX_BYTES,
    `pending=${pending} max=${bus.SESSION_DATA_MAX_BYTES}`
  )
  const got = []
  bus.setSessionDataSink((id, frame) => got.push(frame.data))
  bus.markSessionReady('s3')
  check('淘汰后仍保留最新分片', got.length >= 1, `frames=${got.length}`)
  check(
    '淘汰从头部开始：排空帧数符合 256KB / 128KB(=64K 字符×2B) 预算',
    got.length === 2,
    `frames=${got.length}`
  )
}

/* 4) forget 清理：id 复用不重放 */
{
  bus.resetSessionDataBus()
  const got = []
  bus.setSessionDataSink((id, frame) => got.push(frame.data))
  bus.pushSessionData('s4', { data: 'stale', raw: '' })
  bus.forgetSessionData('s4')
  check('forget 后积压清零', bus.sessionDataPendingBytes('s4') === 0)
  check('forget 后 ready 状态一并清除', bus.isSessionDataReady('s4') === false)
  bus.markSessionReady('s4')
  check('forget 后旧帧不会被重放', got.length === 0, JSON.stringify(got))
}

/* 5) sink 晚于 ready：注册时补排空 */
{
  bus.resetSessionDataBus()
  const got = []
  bus.pushSessionData('s5', { data: 'early', raw: '' })
  bus.markSessionReady('s5')
  check('sink 未注册时排空被推迟', bus.sessionDataPendingBytes('s5') > 0)
  bus.setSessionDataSink((id, frame) => got.push(frame.data))
  check('sink 注册后补排空已就绪会话', got.length === 1 && got[0] === 'early', JSON.stringify(got))
}

/* 6) reset 后不串会话 */
{
  bus.resetSessionDataBus()
  bus.pushSessionData('s6', { data: 'x', raw: '' })
  bus.resetSessionDataBus()
  check('reset 清空所有会话', bus.sessionDataPendingBytes('s6') === 0)
}

console.log('')
if (fails.length) {
  console.log('失败项：')
  for (const f of fails) console.log('  FAIL  ' + f)
  console.log('')
}
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
