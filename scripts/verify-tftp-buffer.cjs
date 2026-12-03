/**
 * TFTP buffered I/O 专项回归。
 *
 * 真起 UDP 服务端，覆盖：
 *   - 512 KB 预读窗口边界（多 MB 文件必然跨窗）；
 *   - 文件长度刚好整除 blockSize 时补发 0 字节尾包；
 *   - 丢包后超时重传，最终内容仍逐字节一致；
 *   - legacy / buffered 两种模式产物 SHA-256 一致；
 *   - 模式开关与默认值。
 *
 * 用法：node scripts/verify-tftp-buffer.cjs
 */
const crypto = require('node:crypto')
const dgram = require('node:dgram')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
const BUNDLE = path.join(OUT, 'tftp-buffer-verify-bundle.cjs')
const PORT = 16970

fs.mkdirSync(OUT, { recursive: true })
esbuild.buildSync({
  stdin: {
    contents: `
      export { TftpServer, resolveTftpIoMode } from './src/main/tftp/server'
    `,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: BUNDLE,
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared') }
})
const { TftpServer, resolveTftpIoMode } = require(BUNDLE)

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
    .find((line) => line.includes('verify-tftp-buffer.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  fails.push(`${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-tftp-buffer.cjs:${line}` : ''}`)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex')

function rrqPacket(filename, blockSize) {
  const body =
    filename +
    '\0octet\0blksize\0' +
    blockSize +
    '\0tsize\0' +
    0 +
    '\0timeout\0' +
    2 +
    '\0'
  const head = Buffer.alloc(2)
  head.writeUInt16BE(1, 0)
  return Buffer.concat([head, Buffer.from(body, 'latin1')])
}

function ackPacket(block) {
  const buf = Buffer.alloc(4)
  buf.writeUInt16BE(4, 0)
  buf.writeUInt16BE(block & 0xffff, 2)
  return buf
}

function tftpGet(filename, blockSize, options = {}) {
  return new Promise((resolve) => {
    const sock = dgram.createSocket('udp4')
    const chunks = []
    const blocks = []
    let expected = 1
    let serverPort = PORT
    let settled = false
    let droppedFirst = false
    let retransmits = 0
    let timer = null
    let lastAck = null
    const timeoutMs = options.timeoutMs ?? 8000

    const finish = (error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        sock.close()
      } catch {
        /* ignore */
      }
      resolve({ error, data: Buffer.concat(chunks), blocks, retransmits })
    }
    const arm = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => finish(new Error('客户端超时')), timeoutMs)
    }

    sock.on('message', (msg, rinfo) => {
      serverPort = rinfo.port
      if (msg.length < 4) return
      const op = msg.readUInt16BE(0)
      if (op === 5) {
        const text = msg.subarray(4).toString('latin1').replace(/\0+$/, '')
        finish(new Error(`TFTP ERROR: ${text}`))
        return
      }
      if (op === 6) {
        lastAck = ackPacket(0)
        sock.send(lastAck, serverPort, '127.0.0.1')
        arm()
        return
      }
      if (op !== 3) return
      const block = msg.readUInt16BE(2)
      const payload = msg.subarray(4)
      if (block !== expected) {
        retransmits += 1
        sock.send(ackPacket(block), serverPort, '127.0.0.1')
        arm()
        return
      }
      if (options.dropFirstDataOnce && !droppedFirst) {
        droppedFirst = true
        arm()
        return
      }
      chunks.push(Buffer.from(payload))
      blocks.push(payload.length)
      expected += 1
      lastAck = ackPacket(block)
      sock.send(lastAck, serverPort, '127.0.0.1')
      arm()
      if (payload.length < blockSize) finish(null)
    })
    sock.on('error', (err) => finish(err))

    sock.bind(0, '127.0.0.1', () => {
      sock.send(rrqPacket(filename, blockSize), PORT, '127.0.0.1')
      arm()
    })
  })
}

async function withServer(mode, fixture, run) {
  process.env.PORTIX_TFTP_IO_MODE = mode
  const server = new TftpServer()
  const logs = []
  server.setLogHandler((event) => logs.push(event))
  await server.start(fixture, PORT)
  try {
    return await run(server, logs)
  } finally {
    server.stop()
    await sleep(40)
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-tftp-buffer-'))
  try {
    check('默认 TFTP I/O 模式为 buffered', resolveTftpIoMode(undefined) === 'buffered')
    check('PORTIX_TFTP_IO_MODE=legacy 可回退', resolveTftpIoMode('legacy') === 'legacy')
    check('非法环境变量按 buffered 处理', resolveTftpIoMode('nonsense') === 'buffered')

    /* ---- 1. 大文件跨 512 KB 窗口，legacy / buffered 一致 ---- */
    const payload = crypto.randomBytes(1024 * 1024 + 12345)
    const firmware = path.join(dir, 'cross-window.bin')
    fs.writeFileSync(firmware, payload)
    const wantHash = sha(payload)

    const buffered = await withServer('buffered', firmware, async (server) => {
      const result = await tftpGet(path.basename(firmware), 1468)
      await sleep(60)
      return { result, stats: server.ioStats() }
    })
    check('buffered 跨窗传输无错误', buffered.result.error === null, String(buffered.result.error))
    check('buffered 跨窗内容一致', sha(buffered.result.data) === wantHash)
    check('buffered 使用预读窗口', buffered.stats?.mode === 'buffered')
    check(
      'buffered 读次数远小于块数',
      buffered.stats.readCalls < Math.ceil(payload.length / 1468) / 100,
      `${buffered.stats.readCalls}`
    )
    check('buffered 窗口至少重填一次', buffered.stats.windowRefills >= 1, String(buffered.stats.windowRefills))

    const legacy = await withServer('legacy', firmware, async (server) => {
      const result = await tftpGet(path.basename(firmware), 1468)
      await sleep(60)
      return { result, stats: server.ioStats() }
    })
    check('legacy 跨窗内容一致', sha(legacy.result.data) === wantHash)
    check(
      'legacy 每块一次读',
      legacy.stats.readCalls === Math.ceil(payload.length / 1468),
      `${legacy.stats.readCalls}`
    )
    check(
      'legacy / buffered 产物 SHA-256 一致',
      sha(legacy.result.data) === sha(buffered.result.data)
    )

    /* ---- 2. 刚好整除 blockSize：必须补 0 字节尾包 ---- */
    const exact = Buffer.alloc(512 * 9, 0x5a)
    const exactFile = path.join(dir, 'exact.bin')
    fs.writeFileSync(exactFile, exact)
    const exactRun = await withServer('buffered', exactFile, async (server) => {
      const result = await tftpGet(path.basename(exactFile), 512)
      await sleep(60)
      return { result, stats: server.ioStats() }
    })
    check('整除文件传输无错误', exactRun.result.error === null, String(exactRun.result.error))
    check('整除文件内容一致', sha(exactRun.result.data) === sha(exact))
    check('整除文件收到 0 字节尾包', exactRun.result.blocks.at(-1) === 0, JSON.stringify(exactRun.result.blocks.slice(-3)))
    check('整除文件块数 = 数据块 + 1', exactRun.result.blocks.length === 10, String(exactRun.result.blocks.length))

    /* ---- 3. 故意丢一个 DATA：2 秒后重传，内容仍完整 ---- */
    const lossRun = await withServer('buffered', firmware, async (server, serverLogs) => {
      const started = Date.now()
      const result = await tftpGet(path.basename(firmware), 1468, { dropFirstDataOnce: true })
      const elapsed = Date.now() - started
      await sleep(60)
      return { result, stats: server.ioStats(), logs: serverLogs, elapsed }
    })
    check('丢包重传后内容一致', sha(lossRun.result.data) === wantHash)
    check('丢包触发服务端重传', lossRun.logs.some((entry) => /重传第 1 次/.test(entry.message)))
    check('重传耗时覆盖 2 秒定时器', lossRun.elapsed >= 1800, `${lossRun.elapsed}ms`)
    check('重传后没有额外超时中止', lossRun.result.error === null, String(lossRun.result.error))
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }

  console.log('')
  if (fails.length > 0) {
    console.log('失败项：')
    for (const item of fails) console.log('  FAIL  ' + item)
    console.log('')
  }
  console.log(`TFTP buffered 回归：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('测试中断：', err)
  process.exit(2)
})
