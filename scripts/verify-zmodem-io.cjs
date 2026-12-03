/**
 * ZMODEM 文件 I/O 缓冲回归。
 *
 * 直接 esbuild 引入生产 src/main/ssh/zmodemIo.ts，覆盖：
 *   - 满窗刷盘、末段不足一窗的收尾 flush；
 *   - 非 0 offset 续传、重复/重叠块；
 *   - 发送端顺序命中、ZRPOS 回退重填窗口；
 *   - legacy / buffered 产物 SHA-256 一致；
 *   - flush 失败时不关闭、不提交（bridge 不会重命名 .part）。
 *
 * 用法：node scripts/verify-zmodem-io.cjs
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
const BUNDLE = path.join(OUT, 'zmodem-io-verify-bundle.cjs')

fs.mkdirSync(OUT, { recursive: true })
esbuild.buildSync({
  stdin: {
    contents: `
      export {
        BufferedFileReader,
        BufferedFileWriter,
        commitBufferedReceive,
        resolveZmodemIoMode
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
const {
  BufferedFileReader,
  BufferedFileWriter,
  commitBufferedReceive,
  resolveZmodemIoMode
} = require(BUNDLE)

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
    .find((line) => line.includes('verify-zmodem-io.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  fails.push(`${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-io.cjs:${line}` : ''}`)
}

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

async function writeChunks(file, payload, mode, chunkSize = 8192, windowSize = 64 * 1024) {
  const fd = await fs.promises.open(file, 'w')
  const writer = new BufferedFileWriter(fd, { mode, chunkSize: windowSize })
  try {
    for (let offset = 0; offset < payload.length; offset += chunkSize) {
      const piece = payload.subarray(offset, Math.min(payload.length, offset + chunkSize))
      await writer.write(piece, offset)
    }
    const beforeFlush = writer.stats
    await writer.flush()
    return { stats: writer.stats, beforeFlush }
  } finally {
    await fd.close()
  }
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-zmodem-io-'))
  try {
    check('默认 I/O 模式为 buffered', resolveZmodemIoMode(undefined) === 'buffered')
    check('PORTIX_ZMODEM_IO_MODE=legacy 可回退', resolveZmodemIoMode('legacy') === 'legacy')
    check('非法环境变量按 buffered 处理', resolveZmodemIoMode('nonsense') === 'buffered')

    /* ---- 1. 满窗 + 不足一窗收尾 ---- */
    const payload = crypto.randomBytes(700 * 1024 + 321)
    const bufferedFile = path.join(dir, 'buffered.bin')
    const buffered = await writeChunks(bufferedFile, payload, 'buffered')
    const bufferedBytes = fs.readFileSync(bufferedFile)
    check('buffered 产物与源 SHA-256 一致', sha(bufferedBytes) === sha(payload))
    check('buffered 大小一致', bufferedBytes.length === payload.length, String(bufferedBytes.length))
    check(
      '刷盘前只发生满窗写',
      buffered.beforeFlush.calls === Math.floor(payload.length / (64 * 1024)),
      `${buffered.beforeFlush.calls}`
    )
    check(
      'flush 后补写末段',
      buffered.stats.calls === Math.ceil(payload.length / (64 * 1024)),
      `${buffered.stats.calls}`
    )
    check('flush 后内存缓冲清零', buffered.stats.flushes === buffered.stats.calls)

    /* ---- 2. legacy / buffered 同内容 ---- */
    const legacyFile = path.join(dir, 'legacy.bin')
    const legacy = await writeChunks(legacyFile, payload, 'legacy')
    const legacyBytes = fs.readFileSync(legacyFile)
    check('legacy 产物与源 SHA-256 一致', sha(legacyBytes) === sha(payload))
    check('legacy / buffered SHA-256 一致', sha(legacyBytes) === sha(bufferedBytes))
    check(
      'legacy 每块一次 write',
      legacy.stats.calls === Math.ceil(payload.length / 8192),
      `${legacy.stats.calls}`
    )

    /* ---- 3. 重复 / 重叠块 ---- */
    const overlapFile = path.join(dir, 'overlap.bin')
    const overlapFd = await fs.promises.open(overlapFile, 'w')
    const overlapWriter = new BufferedFileWriter(overlapFd, {
      mode: 'buffered',
      chunkSize: 64 * 1024
    })
    try {
      const first = Buffer.alloc(1000, 0x41)
      const second = Buffer.alloc(1000, 0x42)
      await overlapWriter.write(first, 0)
      const duplicate = await overlapWriter.write(first, 0)
      const overlap = await overlapWriter.write(second, 500)
      check('完全重复块返回 0', duplicate === 0, String(duplicate))
      check('重叠块只追加尾部', overlap === 500, String(overlap))
      check('重叠块后位置为 1500', overlapWriter.position === 1500, String(overlapWriter.position))
      await overlapWriter.flush()
    } finally {
      await overlapFd.close()
    }
    const overlapBytes = fs.readFileSync(overlapFile)
    check(
      '重叠写内容正确',
      overlapBytes.length === 1500 &&
        overlapBytes.subarray(0, 1000).every((v) => v === 0x41) &&
        overlapBytes.subarray(1000).every((v) => v === 0x42),
      String(overlapBytes.length)
    )

    /* ---- 4. 非 0 offset 续传 ---- */
    const resumeFile = path.join(dir, 'resume.bin')
    const prefix = Buffer.alloc(4096, 0x2e)
    fs.writeFileSync(resumeFile, prefix)
    const resumeFd = await fs.promises.open(resumeFile, 'r+')
    const resumeWriter = new BufferedFileWriter(resumeFd, {
      mode: 'buffered',
      chunkSize: 1024,
      startOffset: 4096
    })
    try {
      const tail = Buffer.from('resume-after-offset')
      await resumeWriter.write(tail, 4096)
      await resumeWriter.flush()
      check('续传 writer 位置正确', resumeWriter.position === 4096 + tail.length)
    } finally {
      await resumeFd.close()
    }
    const resumeBytes = fs.readFileSync(resumeFile)
    check(
      '续传保留前缀并写入尾部',
      resumeBytes.subarray(0, 4096).equals(prefix) &&
        resumeBytes.subarray(4096).equals(Buffer.from('resume-after-offset'))
    )

    /* ---- 5. 发送端顺序命中与 ZRPOS 回退 ---- */
    const readFile = path.join(dir, 'read.bin')
    fs.writeFileSync(readFile, payload)
    const readFd = await fs.promises.open(readFile, 'r')
    const reader = new BufferedFileReader(readFd, { mode: 'buffered', windowSize: 64 * 1024 })
    try {
      const first = await reader.read(0, 8192)
      const second = await reader.read(8192, 8192)
      check('顺序读内容正确', first.equals(payload.subarray(0, 8192)) && second.equals(payload.subarray(8192, 16384)))
      check('顺序读共用同一窗口', reader.stats.refills === 1, String(reader.stats.refills))
      const inside = await reader.read(4096, 8192)
      check('窗口内偏移零 syscall 命中', inside.equals(payload.subarray(4096, 12288)))
      const nextWindow = await reader.read(64 * 1024, 8192)
      check('跨窗口顺序读内容正确', nextWindow.equals(payload.subarray(64 * 1024, 64 * 1024 + 8192)))
      check('跨窗口后重填一次', reader.stats.refills === 2, String(reader.stats.refills))
      const rollback = await reader.read(16 * 1024, 8192)
      check('ZRPOS 回退内容正确', rollback.equals(payload.subarray(16 * 1024, 24 * 1024)))
      check('回退到旧窗口前会重填', reader.stats.refills === 3, String(reader.stats.refills))
      const backward = await reader.read(0, 8192)
      check('向后回退内容正确', backward.equals(payload.subarray(0, 8192)))
      check('向后回退重新填窗', reader.stats.refills === 4, String(reader.stats.refills))
    } finally {
      await readFd.close()
    }

    const legacyReadFd = await fs.promises.open(readFile, 'r')
    const legacyReader = new BufferedFileReader(legacyReadFd, { mode: 'legacy' })
    try {
      const legacyFirst = await legacyReader.read(0, 8192)
      check('legacy 读与 buffered 一致', legacyFirst.equals(payload.subarray(0, 8192)))
    } finally {
      await legacyReadFd.close()
    }

    const largeReadFd = await fs.promises.open(readFile, 'r')
    const largeReader = new BufferedFileReader(largeReadFd, {
      mode: 'buffered',
      windowSize: 4096
    })
    try {
      const large = await largeReader.read(1024, 12 * 1024)
      check(
        '单次请求大于窗口时直读且不截断',
        large.length === 12 * 1024 && large.equals(payload.subarray(1024, 1024 + 12 * 1024)),
        String(large.length)
      )
      check('大于窗口的请求只发一次 read', largeReader.stats.calls === 1, String(largeReader.stats.calls))
    } finally {
      await largeReadFd.close()
    }

    /* ---- 6. 多文件切换不串窗口 ---- */
    const fileA = path.join(dir, 'a.bin')
    const fileB = path.join(dir, 'b.bin')
    const payloadA = Buffer.alloc(96 * 1024, 0x11)
    const payloadB = Buffer.alloc(96 * 1024, 0x22)
    fs.writeFileSync(fileA, payloadA)
    fs.writeFileSync(fileB, payloadB)
    const fdA = await fs.promises.open(fileA, 'r')
    const fdB = await fs.promises.open(fileB, 'r')
    try {
      const readerA = new BufferedFileReader(fdA, { mode: 'buffered', windowSize: 64 * 1024 })
      const fromA = await readerA.read(0, 8192)
      readerA.close()
      const readerB = new BufferedFileReader(fdB, { mode: 'buffered', windowSize: 64 * 1024 })
      const fromB = await readerB.read(0, 8192)
      readerB.close()
      check('多文件切换不串内容', fromA.every((v) => v === 0x11) && fromB.every((v) => v === 0x22))
    } finally {
      await fdA.close()
      await fdB.close()
    }

    /* ---- 7. flush 失败必须阻断 close/commit ---- */
    let closeCalled = false
    let commitCalled = false
    const failingFd = {
      write: async () => {
        throw new Error('simulated disk error')
      }
    }
    const failingWriter = new BufferedFileWriter(failingFd, {
      mode: 'buffered',
      chunkSize: 1024
    })
    await failingWriter.write(Buffer.alloc(100), 0)
    let flushError = ''
    try {
      await commitBufferedReceive(
        failingWriter,
        async () => {
          closeCalled = true
        },
        async () => {
          commitCalled = true
        }
      )
    } catch (err) {
      flushError = err instanceof Error ? err.message : String(err)
    }
    check('刷盘失败会向上抛错', /simulated disk error/.test(flushError), flushError)
    check('刷盘失败不关闭 fd', closeCalled === false)
    check('刷盘失败不重命名 .part', commitCalled === false)

    /* ---- 8. close 失败也不能提交 ---- */
    const closeFailWriter = new BufferedFileWriter(
      { write: async (_buf, _off, length) => ({ bytesWritten: length }) },
      { mode: 'buffered', chunkSize: 1024 }
    )
    await closeFailWriter.write(Buffer.alloc(10), 0)
    let committedAfterCloseError = false
    try {
      await commitBufferedReceive(
        closeFailWriter,
        async () => {
          throw new Error('simulated close error')
        },
        async () => {
          committedAfterCloseError = true
        }
      )
    } catch {
      /* expected */
    }
    check('close 失败也不提交', committedAfterCloseError === false)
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
  console.log(`ZMODEM I/O 回归：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('测试中断：', err)
  process.exit(2)
})
