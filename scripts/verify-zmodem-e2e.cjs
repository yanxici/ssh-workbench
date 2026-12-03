/**
 * Rust ZMODEM 与真实 zmodem.js 对端的双向互操作回归。
 *
 * 覆盖：
 *   - sz（远端 → 本机）：单文件、多文件、中文名、全 256 字节/ZDLE 二进制；
 *   - rz（本机 → 远端）：单文件、多文件，对端逐字节校验；
 *   - 会话事件顺序、完成与 OO 收尾；
 *   - 发送方向对「不回 ZCRCW ACK」的实现走超时兜底。
 *
 * 用法：node scripts/verify-zmodem-e2e.cjs（需先 npm run build:native）
 */
const { receiveFromPeer, sendToPeer } = require('./lib/zmodem-native-harness.cjs')

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    return
  }
  fail += 1
  const frame = (new Error().stack || '')
    .split('\n')
    .slice(2)
    .find((line) => line.includes('verify-zmodem-e2e.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  fails.push(
    `${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-e2e.cjs:${line}` : ''}`
  )
}

function allBytes() {
  const bytes = Buffer.alloc(4096)
  for (let index = 0; index < bytes.length; index++) bytes[index] = index & 0xff
  return bytes
}

async function main() {
  /* ---------- sz：单文件（含 ZDLE/0x00/0xff） ---------- */
  {
    const files = [{ name: '全字节.bin', data: allBytes() }]
    const result = await receiveFromPeer({ files })
    check('sz 单文件完成', result.done && result.peerEnded, result.error ?? '')
    check('sz 单文件字节一致', files[0].data.equals(result.received[0]))
    check(
      'sz 单文件事件顺序',
      result.events.map((event) => event.kind).join(',') ===
        'offer,file_completed,session_completed'
    )
    check('offer 保留中文名', result.offers[0]?.name === '全字节.bin', result.offers[0]?.name)
  }

  /* ---------- sz：多文件 ---------- */
  {
    const files = [
      { name: '报告.txt', data: Buffer.from('登录成功：温度 23.5℃\r\n'.repeat(80)) },
      { name: 'empty.bin', data: Buffer.alloc(0) },
      { name: 'binary.bin', data: allBytes() }
    ]
    const result = await receiveFromPeer({ files })
    check('sz 多文件完成', result.done && result.peerEnded, result.error ?? '')
    check(
      'sz 多文件全部字节一致',
      files.every((file, index) => file.data.equals(result.received[index]))
    )
    check(
      'sz 多文件逐个 offer',
      result.offers.map((offer) => offer.name).join(',') === '报告.txt,empty.bin,binary.bin',
      result.offers.map((offer) => offer.name).join(',')
    )
    check(
      '每个文件都发出 file_completed',
      result.events.filter((event) => event.kind === 'file_completed').length === files.length
    )
  }

  /* ---------- rz：单文件 ---------- */
  {
    const files = [{ name: 'upload.bin', data: allBytes() }]
    const result = await sendToPeer({ files })
    check('rz 单文件完成', result.done && result.peerEnded, result.error ?? '')
    check('rz 单文件字节一致', files[0].data.equals(result.received[0]))
  }

  /* ---------- rz：多文件 ---------- */
  {
    const files = [
      { name: 'a.txt', data: Buffer.from('alpha\n'.repeat(500)) },
      { name: 'b.bin', data: allBytes() },
      { name: 'c.txt', data: Buffer.from('中文内容\r\n'.repeat(300)) }
    ]
    const result = await sendToPeer({ files })
    check('rz 多文件完成', result.done && result.peerEnded, result.error ?? '')
    check(
      'rz 多文件全部字节一致',
      files.every((file, index) => file.data.equals(result.received[index]))
    )
    check('rz 使用超时兜底推进 ZEOF', (result.timeouts ?? 0) >= 1, `timeouts=${result.timeouts}`)
  }

  console.log('')
  if (fails.length > 0) {
    console.log('失败项：')
    for (const item of fails) console.log('  FAIL  ' + item)
    console.log('')
  }
  console.log(`结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('验证脚本异常：', err)
  process.exit(1)
})
