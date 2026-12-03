/**
 * TFTP 文件 I/O A/B：生产 TftpServer，legacy vs buffered。
 *
 * 主负载 8 MB / blksize=1468，另跑 512 B 块对照。两者都在本机 UDP
 * 回环上由最小 RFC 1350 客户端拉取；服务端通过
 * PORTIX_TFTP_IO_MODE 切到同一份构建里的不同 I/O 路径。
 *
 * 用法：
 *   node scripts/bench/run-tftp.cjs --fixture <bin> --label tftp-8mb
 */
const crypto = require('node:crypto')
const dgram = require('node:dgram')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const { NodeSampler } = require('./lib/nodeSampler.cjs')
const { summarize } = require('./lib/aggregate.cjs')

const ROOT = path.join(__dirname, '..', '..')
const OUT = path.join(ROOT, '.tsc-verify')
const BUNDLE = path.join(OUT, 'tftp-bench-bundle.cjs')
const MODES = ['legacy', 'buffered']
const BLOCK_SIZES = [1468, 512]

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function machine() {
  const cpus = os.cpus()
  return {
    cpu: cpus[0]?.model || 'unknown',
    cores: cpus.length,
    ram_gb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    disk: 'unknown',
    os: `${os.type()} ${os.release()}`
  }
}

function hr() {
  return process.hrtime.bigint()
}

function msSince(start) {
  return Number(hr() - start) / 1e6
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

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

async function runClient(port, filename, blockSize, timeoutMs = 2000) {
  const socket = dgram.createSocket('udp4')
  const chunks = []
  let expected = 1
  let serverPort = port
  let retransmits = 0
  let timeouts = 0
  let oack = null
  let bytes = 0
  let lastPacket = null
  let timer = null
  let settled = false

  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve))
  const started = hr()
  const finish = (err) => {
    if (settled) return
    settled = true
    if (timer) clearTimeout(timer)
    try {
      socket.close()
    } catch {
      /* ignore */
    }
    resolveResult(err)
  }
  let resolveResult
  const done = new Promise((resolve) => {
    resolveResult = resolve
  })
  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      if (settled) return
      timeouts += 1
      if (timeouts > 5) return finish(new Error('客户端超时'))
      if (lastPacket) socket.send(lastPacket, serverPort, '127.0.0.1')
      arm()
    }, timeoutMs)
  }

  socket.on('message', (msg, rinfo) => {
    if (msg.length < 4) return
    const opcode = msg.readUInt16BE(0)
    if (opcode === 5) {
      const code = msg.readUInt16BE(2)
      const text = msg.subarray(4).toString('latin1').replace(/\0+$/, '')
      return finish(new Error(`TFTP ERROR ${code}: ${text}`))
    }
    if (opcode === 6) {
      serverPort = rinfo.port
      const parts = msg.subarray(2).toString('latin1').split('\0')
      oack = {}
      for (let i = 0; i + 1 < parts.length; i += 2) {
        if (parts[i]) oack[parts[i].toLowerCase()] = parts[i + 1]
      }
      lastPacket = ackPacket(0)
      socket.send(lastPacket, serverPort, '127.0.0.1')
      arm()
      return
    }
    if (opcode !== 3) return
    const block = msg.readUInt16BE(2)
    const payload = msg.subarray(4)
    if (block !== expected) {
      // 重复块：重发 ACK，计入重传
      retransmits += 1
      socket.send(ackPacket(block), serverPort, '127.0.0.1')
      arm()
      return
    }
    chunks.push(Buffer.from(payload))
    bytes += payload.length
    expected += 1
    lastPacket = ackPacket(block)
    socket.send(lastPacket, serverPort, '127.0.0.1')
    arm()
    if (payload.length < blockSize) finish(null)
  })
  socket.on('error', (err) => finish(err))

  const request = rrqPacket(filename, blockSize)
  lastPacket = request
  socket.send(request, port, '127.0.0.1')
  arm()
  const error = await done
  return {
    error,
    bytes,
    data: Buffer.concat(chunks),
    totalMs: msSince(started),
    retransmits,
    timeouts,
    oack
  }
}

async function wrqProbe(port, filename) {
  const body = `${filename}\0octet\0`
  const head = Buffer.alloc(2)
  head.writeUInt16BE(2, 0)
  const packet = Buffer.concat([head, Buffer.from(body, 'latin1')])
  const socket = dgram.createSocket('udp4')
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve))
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.close()
      resolve({ rejected: false, error: 'no response' })
    }, 2000)
    socket.on('message', (msg) => {
      clearTimeout(timer)
      socket.close()
      resolve({
        rejected: msg.length >= 2 && msg.readUInt16BE(0) === 5,
        code: msg.length >= 4 ? msg.readUInt16BE(2) : null
      })
    })
    socket.send(packet, port, '127.0.0.1')
  })
}

async function measureReadPattern(file, blockSize) {
  const handle = await fs.promises.open(file, 'r')
  try {
    const size = (await handle.stat()).size
    const blocks = Math.ceil(size / blockSize)
    let started = hr()
    for (let offset = 0; offset < size; offset += blockSize) {
      const want = Math.min(blockSize, size - offset)
      const buf = Buffer.alloc(want)
      await handle.read(buf, 0, want, offset)
    }
    const allocMs = msSince(started)

    const reuse = Buffer.allocUnsafe(blockSize)
    started = hr()
    for (let offset = 0; offset < size; offset += blockSize) {
      const want = Math.min(blockSize, size - offset)
      await handle.read(reuse, 0, want, offset)
    }
    const reuseMs = msSince(started)

    const whole = Buffer.allocUnsafe(size)
    started = hr()
    await handle.read(whole, 0, size, 0)
    const singleMs = msSince(started)
    return { blocks, blockSize, allocMs, reuseMs, singleMs }
  } finally {
    await handle.close()
  }
}

function loadServer() {
  fs.mkdirSync(OUT, { recursive: true })
  esbuild.buildSync({
    stdin: {
      contents: `export { TftpServer } from './src/main/tftp/server'`,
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
  return require(BUNDLE)
}

async function startServer(TftpServer, fixture, mode) {
  process.env.PORTIX_TFTP_IO_MODE = mode
  const server = new TftpServer()
  const logs = []
  server.setLogHandler((event) => logs.push(event))
  let lastError = null
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = 20000 + Math.floor(Math.random() * 20000)
    try {
      await server.start(fixture, port)
      return { server, logs, port }
    } catch (err) {
      lastError = err
    }
  }
  throw lastError || new Error('无法启动 TFTP 服务端')
}

async function runOnce(TftpServer, fixture, round, mode, blockSize, analysis) {
  const { server, logs, port } = await startServer(TftpServer, fixture, mode)
  try {
    const sampler = new NodeSampler().start()
    const started = hr()
    const result = await runClient(port, path.basename(fixture), blockSize)
    const totalMs = msSince(started)
    const sampled = sampler.stop()
    const ioStats = server.ioStats()
    const source = fs.readFileSync(fixture)
    const [sourceSha, destSha] = await Promise.all([
      sha256File(fixture),
      (async () => {
        const tmp = path.join(
          os.tmpdir(),
          `portix-tftp-rx-${process.pid}-${mode}-${blockSize}-${round}.bin`
        )
        fs.writeFileSync(tmp, result.data)
        const sha = await sha256File(tmp)
        fs.rmSync(tmp, { force: true })
        return sha
      })()
    ])
    const wrq = await wrqProbe(port, 'firmware.bin')
    return {
      scenario: 'tftp',
      mode,
      blockSize,
      round,
      date: new Date().toISOString(),
      metrics: {
        totalMs,
        mbps: source.length / 1024 / 1024 / (totalMs / 1000),
        cpuAvgPercent: sampled.cpuAvgPercent,
        cpuMaxPercent: sampled.cpuMaxPercent,
        peakRssMb: sampled.peakRssMb,
        maxEventLoopDelayMs: sampled.maxEventLoopDelayMs,
        maxTimerDriftMs: sampled.maxTimerDriftMs,
        maxStallMs: sampled.maxStallMs,
        retransmits: result.retransmits,
        timeouts: result.timeouts,
        blocks: Math.ceil(source.length / blockSize) + (source.length % blockSize === 0 ? 1 : 0),
        serverReadCalls: ioStats?.readCalls ?? null,
        serverReadBytes: ioStats?.readBytes ?? null,
        windowRefills: ioStats?.windowRefills ?? null,
        sendCalls: ioStats?.sendCalls ?? null,
        blockReadMs: analysis.allocMs,
        blockReadPercent: (analysis.allocMs / totalMs) * 100,
        singleReadMs: analysis.singleMs,
        reuseBufferMs: analysis.reuseMs
      },
      protocol: {
        oack: result.oack,
        blksize: result.oack && result.oack.blksize,
        tsize: result.oack && result.oack.tsize,
        wrqRejected: wrq.rejected,
        wrqCode: wrq.code,
        serverMode: ioStats?.mode ?? null
      },
      correctness: {
        bytes: result.bytes,
        expected: source.length,
        sha256Match: sourceSha === destSha && result.bytes === source.length,
        error: result.error ? String(result.error.message || result.error) : null
      },
      serverLogCount: logs.length
    }
  } finally {
    server.stop()
  }
}

const KEYS = [
  'totalMs',
  'mbps',
  'cpuAvgPercent',
  'cpuMaxPercent',
  'peakRssMb',
  'maxEventLoopDelayMs',
  'maxTimerDriftMs',
  'maxStallMs',
  'retransmits',
  'timeouts',
  'serverReadCalls',
  'serverReadBytes',
  'windowRefills',
  'sendCalls',
  'blockReadMs',
  'blockReadPercent',
  'singleReadMs',
  'reuseBufferMs'
]

function comparison(legacy, buffered) {
  return {
    totalMsDeltaPercent:
      ((buffered.stats.totalMs.median - legacy.stats.totalMs.median) /
        legacy.stats.totalMs.median) *
      100,
    mbpsDeltaPercent:
      ((buffered.stats.mbps.median - legacy.stats.mbps.median) / legacy.stats.mbps.median) * 100,
    readCallsDeltaPercent:
      ((buffered.stats.serverReadCalls.median - legacy.stats.serverReadCalls.median) /
        legacy.stats.serverReadCalls.median) *
      100
  }
}

async function main() {
  const fixture = path.resolve(arg('--fixture', ''))
  const label = arg('--label', 'tftp-8mb')
  const rounds = Number(arg('--rounds', '5'))
  const outRoot = path.resolve(arg('--out-root', path.join(ROOT, 'stress-test-results', 'rust-perf')))
  if (!fs.existsSync(fixture)) throw new Error(`夹具不存在：${fixture}`)
  const { TftpServer } = loadServer()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outDir = path.join(outRoot, `${stamp}-${label}-ab`)
  fs.mkdirSync(outDir, { recursive: true })

  const analysis = {}
  for (const blockSize of BLOCK_SIZES) {
    analysis[blockSize] = await measureReadPattern(fixture, blockSize)
  }
  const meta = {
    date: new Date().toISOString(),
    commit: gitHead(),
    mode: 'ab',
    modes: MODES,
    build: 'production',
    scenario: 'tftp',
    machine: machine(),
    workload: { fixture, bytes: fs.statSync(fixture).size, blockSizes: BLOCK_SIZES, rounds },
    environment: {
      loopback: '127.0.0.1 UDP',
      candidate: 'src/main/tftp/server.ts bundled directly by esbuild',
      readPattern: analysis
    }
  }
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2))

  for (const blockSize of BLOCK_SIZES) {
    for (const mode of MODES) {
      const warmup = await runOnce(TftpServer, fixture, -1, mode, blockSize, analysis[blockSize])
      fs.appendFileSync(path.join(outDir, 'warmup.jsonl'), JSON.stringify(warmup) + '\n')
    }
  }

  const runs = []
  for (const blockSize of BLOCK_SIZES) {
    for (let round = 0; round < rounds; round += 1) {
      const order = round % 2 === 0 ? MODES : [...MODES].reverse()
      for (const mode of order) {
        const run = await runOnce(TftpServer, fixture, round, mode, blockSize, analysis[blockSize])
        runs.push(run)
        fs.appendFileSync(path.join(outDir, 'runs.jsonl'), JSON.stringify(run) + '\n')
        console.log(
          `[${label} ${blockSize}B ${round} ${mode}] ${run.metrics.totalMs.toFixed(0)} ms ${run.metrics.mbps.toFixed(1)} MB/s ` +
            `reads=${run.metrics.serverReadCalls} retx=${run.metrics.retransmits} to=${run.metrics.timeouts} ` +
            `cpu=${fmt(run.metrics.cpuAvgPercent)}% ok=${run.correctness.sha256Match}`
        )
      }
    }
  }

  const groups = {}
  for (const blockSize of BLOCK_SIZES) {
    for (const mode of MODES) {
      const modeRuns = runs.filter((run) => run.blockSize === blockSize && run.mode === mode)
      groups[`${blockSize}:${mode}`] = {
        stats: summarize(modeRuns, KEYS),
        correctness: modeRuns.every(
          (run) =>
            run.correctness.sha256Match &&
            run.protocol.wrqRejected &&
            run.metrics.timeouts === 0 &&
            run.metrics.retransmits === 0
        )
      }
    }
  }
  const comparisons = {}
  for (const blockSize of BLOCK_SIZES) {
    comparisons[blockSize] = comparison(
      groups[`${blockSize}:legacy`],
      groups[`${blockSize}:buffered`]
    )
  }
  const summary = {
    scenario: 'tftp',
    mode: 'ab',
    correctness: Object.values(groups).every((group) => group.correctness),
    groups,
    comparisons,
    analysis,
    outDir
  }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
  for (const blockSize of BLOCK_SIZES) {
    const legacy = groups[`${blockSize}:legacy`].stats
    const buffered = groups[`${blockSize}:buffered`].stats
    console.log(
      `[${label} ${blockSize}B] legacy ${fmt(legacy.totalMs.median, 0)} ms reads=${fmt(legacy.serverReadCalls.median, 0)} ` +
        `buffered ${fmt(buffered.totalMs.median, 0)} ms reads=${fmt(buffered.serverReadCalls.median, 0)} ` +
        `total ${fmt(comparisons[blockSize].totalMsDeltaPercent)}%`
    )
  }
  if (!summary.correctness) process.exit(1)
}

function fmt(value, digits = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a'
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
