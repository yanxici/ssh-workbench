/**
 * ZMODEM 接入后的终端解码回归。
 *
 * 协议下沉主进程后，终端文本仍由各 Transport 的流式解码器产出；
 * ZMODEM 只吃原始字节，不再把二进制送进文本解码。这里验证：
 *   1) 主进程 StringDecoder 与 UTF-8 TextDecoder 在任意切分下一致；
 *   2) SSH/串口传输都使用有状态解码，不会逐帧 decode 切坏中文；
 *   3) sessionManager 只负责合帧并保留原始字节，不再自行解码或 base64。
 *
 * 用法：node scripts/verify-zmodem-decode.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const { StringDecoder } = require('node:string_decoder')
const { TextDecoder } = require('node:util')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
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
    .find((line) => line.includes('verify-zmodem-decode.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  fails.push(
    `${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-decode.cjs:${line}` : ''}`
  )
}

function mainText(chunks) {
  const decoder = new StringDecoder('utf8')
  let out = ''
  for (const chunk of chunks) out += decoder.write(chunk)
  return out
}

function rendererText(chunks) {
  const decoder = new TextDecoder('utf-8')
  let out = ''
  for (const chunk of chunks) out += decoder.decode(chunk, { stream: true })
  out += decoder.decode()
  return out
}

const SAMPLE = '登录成功：设备型号 GW-200，温度 23.5℃\r\nroot@host:~# ls -l\r\n'

;(function identicalDecoding() {
  const full = Buffer.from(SAMPLE, 'utf8')
  check('整块解码一致', mainText([full]) === rendererText([full]))
  check('整块无乱码', mainText([full]) === SAMPLE)

  const bytes = Array.from(full, (byte) => Buffer.from([byte]))
  check('逐字节切分：两条链路一致', mainText(bytes) === rendererText(bytes))
  check('逐字节切分：结果仍等于原文', mainText(bytes) === SAMPLE)

  let mismatch = 0
  for (let round = 0; round < 200; round++) {
    const chunks = []
    let index = 0
    while (index < full.length) {
      const size = 1 + Math.floor(Math.random() * 5)
      chunks.push(full.subarray(index, Math.min(index + size, full.length)))
      index += size
    }
    if (mainText(chunks) !== rendererText(chunks)) mismatch++
  }
  check('随机切分 200 次全部一致', mismatch === 0, `不一致 ${mismatch} 次`)

  const roundTrip = Buffer.from(mainText([full]), 'utf8')
  check('解码后重编码可还原原始字节', Buffer.compare(roundTrip, full) === 0)
})()

;(function sourcesVerify() {
  const sm = readModuleSource(ROOT, 'src/main/ssh/sessionManager.ts', ['src/main/ssh/session'])
  check('主进程不自行解码原始输出', !/record\.decoder\.write/.test(sm))
  check('主进程按原始字节合帧', /pendingRaw/.test(sm))
  check('主进程不再生成 base64 raw', !/toString\('base64'\)/.test(sm))
  check('ZMODEM 只喂原始字节', /zmodemManager\.feed\(record\.id, raw/.test(sm))
  check(
    '普通 SSH 输出先走 JS 快筛（0x18 / 跨帧星号才建原生会话）',
    /raw\.includes\(0x18\)/.test(
      readModuleSource(ROOT, 'src/main/ssh/zmodemBridge.ts', ['src/main/ssh/zmodem'])
    )
  )
  check(
    'SFTP 预热排在 connected 广播之后并延迟 300ms',
    sm.indexOf("emitStatus(record, 'connected')") >= 0 &&
      sm.indexOf("emitStatus(record, 'connected')") < sm.indexOf('prewarmSftp(record.id)') &&
      /prewarmTimer[\s\S]*?\},\s*300\)/.test(sm)
  )

  const sshTransport = readModuleSource(ROOT, 'src/main/transport/sshTransport.ts')
  check('SSH 传输用 StringDecoder 流式解码', /new StringDecoder\('utf-8'\)/.test(sshTransport))
  check('SSH 传输把 stderr 并入同一路数据', /stderr\.on\('data'/.test(sshTransport))

  const serialTransport = readModuleSource(ROOT, 'src/main/transport/serialTransport.ts', [
    'src/main/transport/serial'
  ])
  check(
    '串口传输用流式解码器',
    /stream: true|getDecoder\(charset\)/.test(serialTransport)
  )
  check(
    '串口同时交出原始字节与文本',
    /onData\(\s*chunk\s*,\s*[A-Za-z_$][\w$]*\.text\s*\)/.test(serialTransport),
    serialTransport.match(/onData\([^)]*\)/)?.[0]
  )

  check(
    '渲染层不再持有 ZMODEM 解码器',
    !fs.existsSync(path.join(ROOT, 'src/renderer/src/lib/zmodem.ts'))
  )
})()

console.log('')
if (fails.length) {
  console.log('失败项：')
  for (const item of fails) console.log('  FAIL  ' + item)
  console.log('')
}
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
