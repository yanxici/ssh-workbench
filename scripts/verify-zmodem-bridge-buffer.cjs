/**
 * ZMODEM bridge 缓冲收尾集成回归。
 *
 * 用真实 zmodem.js 发送端 + 真实 zmodemManager（esbuild 打包生产
 * zmodemBridge.ts）/ 真实 .node 协议层，收两个文件，验证：
 *   - finishReceive 等 runIo 排空、flush、close 后才重命名；
 *   - 多文件连续接收不会把上一文件缓冲带进下一文件；
 *   - 最终两份文件逐字节一致且没有遗留 .part。
 *
 * 只 stub transferRecord，避免测试写用户传输记录。
 *
 * 用法：node scripts/verify-zmodem-bridge-buffer.cjs
 */
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const Zmodem = require('zmodem.js')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
const BUNDLE = path.join(OUT, 'zmodem-bridge-buffer.cjs')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
    .find((line) => line.includes('verify-zmodem-bridge-buffer.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  fails.push(`${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-bridge-buffer.cjs:${line}` : ''}`)
}

const sha = (data) => crypto.createHash('sha256').update(data).digest('hex')

async function buildBridge() {
  fs.mkdirSync(OUT, { recursive: true })
  await esbuild.build({
    stdin: {
      contents: [
        `export { zmodemManager } from './src/main/ssh/zmodemBridge'`,
        `export { requestComplete } from './src/main/ssh/zmodem/pump'`
      ].join('\n'),
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: BUNDLE,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [
      {
        name: 'stub-transfer-record',
        setup(build) {
          build.onResolve({ filter: /^\.\.\/store\/transferRecord$/ }, () => ({
            path: 'transferRecord',
            namespace: 'stub'
          }))
          build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
            contents: `module.exports = { upsertRecord: async () => {} }`
          }))
        }
      }
    ]
  })
  delete require.cache[require.resolve(BUNDLE)]
  return require(BUNDLE)
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-zmodem-bridge-'))
  try {
    const payloadA = crypto.randomBytes(900 * 1024 + 7)
    const payloadB = Buffer.from('second-file-through-bridge\r\n'.repeat(12000))
    const files = [
      { name: 'first.bin', data: payloadA },
      { name: 'second.txt', data: payloadB }
    ]
    const { zmodemManager, requestComplete } = await buildBridge()

    /* ---- 完成态必须等 finishPromise 落定 ---- */
    {
      const emitted = []
      let releaseFinish
      const fake = {
        id: 'completion-order',
        direction: 'receive',
        done: false,
        completing: false,
        completeEmitDone: false,
        finishPromise: new Promise((resolve) => {
          releaseFinish = resolve
        }),
        lastState: null,
        lastEmitAt: 0,
        lastEmitKey: '',
        idleTimer: undefined,
        hooks: { emitState: (state) => emitted.push(state) }
      }
      zmodemManager.sessions.set(fake.id, fake)
      try {
        requestComplete(fake, true, zmodemManager.ops)
        await sleep(5)
        check(
          '刷盘未完成前不得进入 done',
          fake.done === false && !emitted.some((state) => state.phase === 'done'),
          JSON.stringify(emitted)
        )
        releaseFinish()
        await sleep(10)
        check(
          'finishPromise 落定后才发 done',
          fake.done === true && emitted.some((state) => state.phase === 'done'),
          JSON.stringify(emitted)
        )
      } finally {
        if (fake.idleTimer) clearTimeout(fake.idleTimer)
        zmodemManager.sessions.delete(fake.id)
      }
    }

    const sent = []
    const toBridge = []
    const states = []
    const doneSnapshots = []
    const confirms = []
    const hooks = {
      sendToServer: (bytes) => {
        if (process.env.ZM_DEBUG) console.error('[bridge send]', bytes.length)
        sent.push(Buffer.from(bytes))
      },
      emitState: (state) => {
        states.push(state)
        if (state.phase === 'done' && state.direction === 'receive' && state.fileName) {
          const finalPath = path.join(dir, state.fileName)
          doneSnapshots.push({
            fileName: state.fileName,
            finalExists: fs.existsSync(finalPath),
            partExists: fs.existsSync(`${finalPath}.part`)
          })
        }
      },
      emitConfirm: (event) => confirms.push(event),
      pickSaveDirectory: async () => dir,
      pickSendFiles: async () => [],
      identity: () => ({})
    }

    try {
      await zmodemManager.feed(
        'bridge-rx',
        Buffer.from(Zmodem.Header.build('ZRQINIT', [0, 0, 0, 0]).to_hex()),
        hooks
      )
      check('bridge 识别 receive 并请求确认', confirms.length === 1, String(confirms.length))
      const zrinit = sent.shift()
      check('bridge 返回 ZRINIT', !!zrinit)
      const peer = new Zmodem.Session.Send(Zmodem.Header.parse_hex(Array.from(zrinit)))
      peer._got_ZSINIT_ZACK = true
      peer.set_sender((octets) => toBridge.push(Buffer.from(octets)))

      zmodemManager.confirm(confirms[0].requestId, true)
      let offerIndex = 0
      let settled = false
      let closed = false
      const startOffer = () => {
        const file = files[offerIndex]
        if (!file) return
        settled = false
        peer
          .send_offer({
            name: file.name,
            size: file.data.length,
            mtime: new Date(1700000000 * 1000),
            mode: 0o100_644
          })
          .then((transfer) => {
            if (!transfer) return
            for (let offset = 0; offset < file.data.length; offset += 1024) {
              transfer.send(file.data.subarray(offset, offset + 1024))
            }
            return transfer.end()
          })
          .then(() => {
            settled = true
          })
          .catch((err) => {
            states.push({ phase: 'error', message: String(err) })
            settled = true
          })
      }
      startOffer()

      let idle = 0
      for (let spin = 0; spin < 20_000; spin += 1) {
        let moved = false
        while (toBridge.length > 0) {
          await zmodemManager.feed('bridge-rx', toBridge.shift(), hooks)
          moved = true
        }
        while (sent.length > 0) {
          const wire = sent.shift()
          if (process.env.ZM_DEBUG) console.error('[peer consume]', wire.length)
          peer.consume(Array.from(wire))
          moved = true
        }
        if (settled && !closed) {
          settled = false
          offerIndex += 1
          moved = true
          if (offerIndex < files.length) {
            startOffer()
          } else {
            closed = true
            peer.close().catch((err) => {
              states.push({ phase: 'error', message: String(err) })
            })
          }
        }
        const failed = states.find((state) => state.phase === 'error')
        if (failed) throw new Error(failed.message || 'bridge receive failed')
        if (closed && peer.has_ended() && states.filter((s) => s.phase === 'done').length >= files.length) {
          break
        }
        if (!moved) {
          idle += 1
          if (process.env.ZM_DEBUG && (idle === 1 || idle === 100 || idle === 5000)) {
            const live = zmodemManager.sessions.get('bridge-rx')
            console.error('[bridge]', {
              idle,
              offerIndex,
              settled,
              closed,
              states: states.map((state) => state.phase),
              sent: sent.length,
              toBridge: toBridge.length,
              peerEnded: peer.has_ended(),
              last: states.at(-1),
              internals: live
                ? {
                    rawQueue: live.rawQueue.length,
                    ioQueue: live.ioQueue.length,
                    processing: live.processing,
                    expected: live.receive?.expected,
                    finishing: live.receive?.finishing
                  }
                : null
            })
          }
          if (idle > 5000) throw new Error('bridge receive stalled')
          await new Promise((resolve) => setTimeout(resolve, 2))
        } else {
          idle = 0
        }
      }

      check('bridge 两个文件都进入 done', states.filter((s) => s.phase === 'done').length >= 2)
      check(
        'done 状态只在 rename 完成后发出',
        doneSnapshots.length >= 2 &&
          doneSnapshots.every((item) => item.finalExists && !item.partExists),
        JSON.stringify(doneSnapshots)
      )
      for (const file of files) {
        const finalPath = path.join(dir, file.name)
        const partPath = `${finalPath}.part`
        check(`${file.name} 已重命名为正式文件`, fs.existsSync(finalPath))
        check(`${file.name} 无遗留 .part`, !fs.existsSync(partPath))
        if (fs.existsSync(finalPath)) {
          const got = fs.readFileSync(finalPath)
          check(`${file.name} 大小一致`, got.length === file.data.length, String(got.length))
          check(`${file.name} SHA-256 一致`, sha(got) === sha(file.data))
        }
      }
    } finally {
      zmodemManager.drop('bridge-rx')
    }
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
  console.log(`ZMODEM bridge 缓冲回归：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('测试中断：', err)
  process.exit(2)
})
