/**
 * ZMODEM 文件 I/O A/B：Rust 协议 + 生产 zmodemIo 缓冲层。
 *
 * 本机没有可用 sshd，因此仍在 zmodemBridge 的同一条边界上回环：
 * sender/receiver 都是原生会话，文件读写在 JS 侧。与第一轮不同，
 * 这里不再复制候选实现，而是用 esbuild 直接加载 src/main/ssh/zmodemIo.ts。
 *
 * 用法：
 *   node scripts/bench/run-zmodem.cjs --fixture <bin> --label zmodem-100mb-random
 *   node scripts/bench/run-zmodem.cjs --fixture <bin> --rounds 1
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const esbuild = require('esbuild')
const { NodeSampler } = require('./lib/nodeSampler.cjs')
const { summarize } = require('./lib/aggregate.cjs')

const ROOT = path.join(__dirname, '..', '..')
const NATIVE = path.join(ROOT, 'native', 'bin', `portix-native.${process.platform}-${process.arch}.node`)
const OUT = path.join(ROOT, '.tsc-verify')
const BUNDLE = path.join(OUT, 'zmodem-bench-bundle.cjs')
const MODES = ['legacy', 'buffered']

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

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

function hr() {
  return process.hrtime.bigint()
}

function msSince(start) {
  return Number(hr() - start) / 1e6
}

/**
 * 1GB 负载下数组会积累大量 8KB 线包；Array.shift() 每次搬移整个数组，
 * 实测会把吞吐拖成平方级。用头指针摊还，避免基准夹具自身成为瓶颈。
 */
class Fifo {
  constructor() {
    this.items = []
    this.head = 0
  }

  push(value) {
    this.items.push(value)
  }

  shift() {
    if (this.head >= this.items.length) return undefined
    const value = this.items[this.head]
    this.items[this.head] = undefined
    this.head += 1
    if (this.head > 4096 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head)
      this.head = 0
    }
    return value
  }

  get length() {
    return this.items.length - this.head
  }
}

function loadIoModule() {
  fs.mkdirSync(OUT, { recursive: true })
  esbuild.buildSync({
    stdin: {
      contents: `
        export {
          BufferedFileReader,
          BufferedFileWriter,
          resolveZmodemIoMode,
          ZMODEM_IO_CHUNK
        } from './src/main/ssh/zmodemIo'
      `,
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: BUNDLE,
    logLevel: 'error'
  })
  return require(BUNDLE)
}

async function runTransfer(native, ioLib, source, dest, mode) {
  const Zmodem = require('zmodem.js')
  const sourceStat = await fs.promises.stat(source)
  const sourceFd = await fs.promises.open(source, 'r')
  const destFd = await fs.promises.open(dest, 'w')
  const receiver = new native.NativeZmodemSession()
  const sender = new native.NativeZmodemSession()
  const reader = new ioLib.BufferedFileReader(sourceFd, { mode })
  const writer = new ioLib.BufferedFileWriter(destFd, { mode })
  const nativeTime = { ms: 0, calls: 0 }
  const timedNative = async (fn) => {
    const started = hr()
    const value = await fn()
    nativeTime.ms += msSince(started)
    nativeTime.calls += 1
    return value
  }
  const toSender = new Fifo()
  const toReceiver = new Fifo()
  const receiverQueue = new Fifo()
  const senderQueue = new Fifo()
  let receiveDone = false
  let sendDone = false
  let error = null
  let received = 0
  let flushed = false

  const processReceiver = async (first) => {
    receiverQueue.push(first)
    while (receiverQueue.length > 0) {
      const result = receiverQueue.shift()
      if (result.toServer.length > 0) toSender.push(Buffer.from(result.toServer))
      if (result.error) error = error || result.error
      if (result.done) receiveDone = true
      for (const event of result.events) {
        if (event.kind === 'offer') {
          receiverQueue.push(await timedNative(() => receiver.acceptReceive(0)))
        }
        if (event.kind === 'session_completed') receiveDone = true
      }
      if (result.fileWrites.length > 0) {
        let written = 0
        for (const chunk of result.fileWrites) {
          const data = Buffer.from(chunk.data)
          const appended = await writer.write(data, chunk.offset)
          received += appended
          written += appended
        }
        receiverQueue.push(await timedNative(() => receiver.fileWritten(written)))
      }
    }
  }

  const processSender = async () => {
    while (senderQueue.length > 0) {
      const result = senderQueue.shift()
      if (result.toServer.length > 0) toReceiver.push(Buffer.from(result.toServer))
      if (result.error) error = error || result.error
      if (result.done) sendDone = true
      if (result.readRequest) {
        const { offset, maxLen } = result.readRequest
        const want = Math.max(0, Math.min(maxLen, sourceStat.size - offset))
        if (want === 0) continue
        const data = await reader.read(offset, want)
        if (data.length < want) throw new Error('读取源文件提前结束')
        senderQueue.push(await timedNative(() => sender.submitFile(data)))
      }
    }
  }

  try {
    await processReceiver(
      await timedNative(() =>
        receiver.feed(Buffer.from(Zmodem.Header.build('ZRQINIT', [0, 0, 0, 0]).to_hex()))
      )
    )
    const zrinit = toSender.shift()
    if (!zrinit) throw new Error('接收端未返回 ZRINIT')
    senderQueue.push(await timedNative(() => sender.feed(zrinit)))
    await processSender()
    senderQueue.push(
      await timedNative(() =>
        sender.startSend([
          {
            name: path.basename(source),
            size: sourceStat.size,
            mtime: Math.floor(sourceStat.mtimeMs / 1000),
            mode: 0o100_644
          }
        ])
      )
    )
    await processSender()

    let guard = 0
    let idle = 0
    const progressStart = hr()
    let lastProgress = 0
    while (guard++ < 5_000_000) {
      let moved = false
      const inbound = toReceiver.shift()
      if (inbound) {
        await processReceiver(await timedNative(() => receiver.feed(inbound)))
        moved = true
      }
      const outbound = toSender.shift()
      if (outbound) {
        senderQueue.push(await timedNative(() => sender.feed(outbound)))
        await processSender()
        moved = true
      }
      if (error) break
      if (sendDone && receiveDone && toSender.length === 0 && toReceiver.length === 0) break
      if (!moved) {
        idle += 1
        if (idle > 3) {
          senderQueue.push(await timedNative(() => sender.timeout()))
          await processSender()
          await processReceiver(await timedNative(() => receiver.timeout()))
        }
        if (idle > 60) {
          error = error || 'ZMODEM 回环空闲超时'
          break
        }
        await new Promise((resolve) => setImmediate(resolve))
      } else {
        idle = 0
      }
      if (process.env.PORTIX_BENCH_PROGRESS) {
        const elapsed = msSince(progressStart)
        if (elapsed - lastProgress >= 5000) {
          lastProgress = elapsed
          console.error(
            `[progress ${mode}] ${(received / 1024 / 1024).toFixed(1)}/${(
              sourceStat.size /
              1024 /
              1024
            ).toFixed(0)}MB queues=${toSender.length}/${toReceiver.length}`
          )
        }
      }
    }
    if (error) throw new Error(error)
    await writer.flush()
    flushed = true
  } finally {
    if (!flushed) writer.discard()
    reader.close()
    receiver.close()
    sender.close()
    await sourceFd.close()
    await destFd.close()
  }

  const readStats = reader.stats
  const writeStats = writer.stats
  return {
    sendDone,
    receiveDone,
    received,
    expected: sourceStat.size,
    io: {
      readMs: readStats.ms,
      writeMs: writeStats.ms,
      readBytes: readStats.bytes,
      writeBytes: writeStats.bytes,
      readCalls: readStats.calls,
      writeCalls: writeStats.calls,
      readRefills: readStats.refills,
      writeFlushes: writeStats.flushes,
      writeChunkMin: writeStats.minCallBytes,
      writeChunkMax: writeStats.maxCallBytes
    },
    native: nativeTime
  }
}

async function runOnce(native, ioLib, fixture, round, mode) {
  const dest = path.join(os.tmpdir(), `portix-zmodem-rx-${process.pid}-${mode}-${round}.bin`)
  try {
    fs.rmSync(dest, { force: true })
    const sampler = new NodeSampler().start()
    const started = hr()
    const result = await runTransfer(native, ioLib, fixture, dest, mode)
    const totalMs = msSince(started)
    const sampled = sampler.stop()
    const sourceSize = fs.statSync(fixture).size
    const [sourceSha, destSha] = await Promise.all([sha256File(fixture), sha256File(dest)])
    const ioMs = result.io.readMs + result.io.writeMs
    const glueMs = Math.max(0, totalMs - ioMs - result.native.ms)
    return {
      scenario: 'zmodem',
      mode,
      round,
      date: new Date().toISOString(),
      metrics: {
        totalMs,
        mbps: sourceSize / 1024 / 1024 / (totalMs / 1000),
        cpuAvgPercent: sampled.cpuAvgPercent,
        cpuMaxPercent: sampled.cpuMaxPercent,
        peakRssMb: sampled.peakRssMb,
        maxEventLoopDelayMs: sampled.maxEventLoopDelayMs,
        maxTimerDriftMs: sampled.maxTimerDriftMs,
        maxStallMs: sampled.maxStallMs,
        ioMs,
        ioPercent: (ioMs / totalMs) * 100,
        readMs: result.io.readMs,
        writeMs: result.io.writeMs,
        readCalls: result.io.readCalls,
        writeCalls: result.io.writeCalls,
        readRefills: result.io.readRefills,
        writeFlushes: result.io.writeFlushes,
        writeChunkMin: result.io.writeChunkMin,
        writeChunkMax: result.io.writeChunkMax,
        nativeMs: result.native.ms,
        nativeCalls: result.native.calls,
        nativePercent: (result.native.ms / totalMs) * 100,
        glueMs,
        gluePercent: (glueMs / totalMs) * 100,
        ioTheoreticalSpeedupPercent:
          totalMs > ioMs ? (ioMs / (totalMs - ioMs)) * 100 : null
      },
      correctness: {
        bytes: result.received,
        expected: sourceSize,
        sha256Match: sourceSha === destSha && result.received === sourceSize,
        done: result.sendDone && result.receiveDone,
        error: result.error
      }
    }
  } finally {
    fs.rmSync(dest, { force: true })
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
  'ioMs',
  'ioPercent',
  'readMs',
  'writeMs',
  'readCalls',
  'writeCalls',
  'readRefills',
  'writeFlushes',
  'writeChunkMin',
  'writeChunkMax',
  'nativeMs',
  'nativePercent',
  'glueMs',
  'gluePercent',
  'ioTheoreticalSpeedupPercent'
]

function comparison(legacy, buffered) {
  const legacyTotal = legacy.stats.totalMs.median
  const bufferedTotal = buffered.stats.totalMs.median
  const legacyRead = legacy.stats.readCalls.median
  const bufferedRead = buffered.stats.readCalls.median
  const legacyWrite = legacy.stats.writeCalls.median
  const bufferedWrite = buffered.stats.writeCalls.median
  return {
    totalMsDeltaPercent: ((bufferedTotal - legacyTotal) / legacyTotal) * 100,
    mbpsDeltaPercent:
      ((buffered.stats.mbps.median - legacy.stats.mbps.median) / legacy.stats.mbps.median) * 100,
    ioMsDeltaPercent:
      ((buffered.stats.ioMs.median - legacy.stats.ioMs.median) / legacy.stats.ioMs.median) * 100,
    readCallsDeltaPercent: ((bufferedRead - legacyRead) / legacyRead) * 100,
    writeCallsDeltaPercent: ((bufferedWrite - legacyWrite) / legacyWrite) * 100
  }
}

async function main() {
  const fixture = path.resolve(arg('--fixture', ''))
  const label = arg('--label', path.basename(fixture, '.bin'))
  const rounds = Number(arg('--rounds', '5'))
  const outRoot = path.resolve(arg('--out-root', path.join(ROOT, 'stress-test-results', 'rust-perf')))
  if (!fs.existsSync(fixture)) throw new Error(`夹具不存在：${fixture}`)
  const native = require(NATIVE)
  const ioLib = loadIoModule()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outDir = path.join(outRoot, `${stamp}-${label}-ab`)
  fs.mkdirSync(outDir, { recursive: true })

  const meta = {
    date: new Date().toISOString(),
    commit: gitHead(),
    mode: 'ab',
    modes: MODES,
    build: 'production',
    scenario: 'zmodem',
    machine: machine(),
    workload: { fixture, bytes: fs.statSync(fixture).size, rounds },
    environment: {
      ssh: 'no local sshd; native sender/receiver loopback at zmodemBridge boundary',
      native: 'portix-native',
      candidate: 'src/main/ssh/zmodemIo.ts bundled directly by esbuild',
      note:
        'readMs/writeMs are single-side JS fd syscall time; ioMs remains their sum for the two-sided loopback. ssh2 crypto is not exercised.'
    }
  }
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2))

  for (const mode of MODES) {
    const warmup = await runOnce(native, ioLib, fixture, -1, mode)
    fs.appendFileSync(path.join(outDir, 'warmup.jsonl'), JSON.stringify(warmup) + '\n')
  }

  const runs = []
  for (let round = 0; round < rounds; round += 1) {
    const order = round % 2 === 0 ? MODES : [...MODES].reverse()
    for (const mode of order) {
      const run = await runOnce(native, ioLib, fixture, round, mode)
      runs.push(run)
      fs.appendFileSync(path.join(outDir, 'runs.jsonl'), JSON.stringify(run) + '\n')
      console.log(
        `[${label} ${round} ${mode}] ${run.metrics.mbps.toFixed(1)} MB/s cpu=${fmt(run.metrics.cpuAvgPercent)}% stall=${fmt(run.metrics.maxStallMs)}ms ` +
          `read=${fmt(run.metrics.readMs)}ms/${run.metrics.readCalls} write=${fmt(run.metrics.writeMs)}ms/${run.metrics.writeCalls} ` +
          `blk=${fmt(run.metrics.writeChunkMin, 0)}-${fmt(run.metrics.writeChunkMax, 0)}B io=${run.metrics.ioPercent.toFixed(1)}% native=${run.metrics.nativePercent.toFixed(1)}% ok=${run.correctness.sha256Match}`
      )
    }
  }

  const byMode = {}
  for (const mode of MODES) {
    const modeRuns = runs.filter((run) => run.mode === mode)
    byMode[mode] = {
      stats: summarize(modeRuns, KEYS),
      correctness: modeRuns.every((run) => run.correctness.sha256Match && run.correctness.done)
    }
  }
  const summary = {
    scenario: 'zmodem',
    mode: 'ab',
    correctness: MODES.every((mode) => byMode[mode].correctness),
    modes: byMode,
    comparison: comparison(byMode.legacy, byMode.buffered),
    outDir
  }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(
    `[${label}] legacy ${fmt(byMode.legacy.stats.mbps.median)} MB/s read ${fmt(byMode.legacy.stats.readMs.median)}ms/${fmt(byMode.legacy.stats.readCalls.median, 0)} write ${fmt(byMode.legacy.stats.writeMs.median)}ms/${fmt(byMode.legacy.stats.writeCalls.median, 0)}`
  )
  console.log(
    `[${label}] buffered ${fmt(byMode.buffered.stats.mbps.median)} MB/s read ${fmt(byMode.buffered.stats.readMs.median)}ms/${fmt(byMode.buffered.stats.readCalls.median, 0)} write ${fmt(byMode.buffered.stats.writeMs.median)}ms/${fmt(byMode.buffered.stats.writeCalls.median, 0)}`
  )
  console.log(
    `[${label}] total ${fmt(summary.comparison.totalMsDeltaPercent)}%, io ${fmt(summary.comparison.ioMsDeltaPercent)}%, readCalls ${fmt(summary.comparison.readCallsDeltaPercent)}%, writeCalls ${fmt(summary.comparison.writeCallsDeltaPercent)}%`
  )
  if (!summary.correctness) process.exit(1)
}

function fmt(value, digits = 1) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(digits) : 'n/a'
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
