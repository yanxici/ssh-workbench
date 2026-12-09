/**
 * ZMODEM 加固回归（迁移到 Rust 核心之后）。
 *
 * 旧脚本直接打包渲染层 src/renderer/src/lib/zmodem.ts；协议下沉后该文件
 * 已删除，所以这里改为：
 *   1. 用真实 .node 驱动原生状态机，验证嗅探、跨帧、CRC 错重传、中止序列；
 *   2. 用 esbuild 打包主进程 zmodemBridge.ts（stub 掉落盘/记录依赖），
 *      验证 Ctrl-C 中止、确认取消、透传与句柄释放；
 *   3. 静态检查 64MB 缓冲上限、150ms 节流、无 raw/base64、无 zmodem.js 生产依赖。
 *
 * 用法：node scripts/verify-zmodem-hardening.cjs
 */
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const Zmodem = require('zmodem.js')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zm-harden-'))
const NATIVE_BIN = path.join(
  ROOT,
  'native',
  'bin',
  `portix-native.${process.platform}-${process.arch}.node`
)

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    fail++
    const frame = (new Error().stack || '')
      .split('\n')
      .slice(2)
      .find((line) => line.includes('verify-zmodem-hardening.cjs'))
    const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
    fails.push(
      `${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-hardening.cjs:${line}` : ''}`
    )
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

function makePipe() {
  const chunks = []
  return {
    push(bytes) {
      if (bytes && bytes.length) chunks.push(Buffer.from(bytes))
    },
    take() {
      if (chunks.length === 0) return null
      const out = Buffer.concat(chunks)
      chunks.length = 0
      return out
    },
    get length() {
      return chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    }
  }
}

function zrqinit() {
  return Buffer.from(Zmodem.Header.build('ZRQINIT', [0, 0, 0, 0]).to_hex())
}

function hasAbortSequence(buf) {
  let runCan = 0
  let maxCan = 0
  let runBs = 0
  let maxBs = 0
  for (const byte of buf) {
    if (byte === 0x18) {
      runCan++
      maxCan = Math.max(maxCan, runCan)
      runBs = 0
    } else if (byte === 0x08) {
      runBs++
      maxBs = Math.max(maxBs, runBs)
    } else {
      runCan = 0
      runBs = 0
    }
  }
  return maxCan >= 10 && maxBs >= 10
}

async function driveSender(session, first, toReceiver, state, file) {
  const pending = [first]
  while (pending.length > 0) {
    const result = pending.shift()
    if (result.toServer.length > 0) toReceiver.push(result.toServer)
    if (result.error) state.error = state.error || result.error
    if (result.done) state.sendDone = true
    state.sendEvents.push(...result.events)
    const request = result.readRequest
    if (request) {
      const offset = request.offset
      if (state.lastReadOffset != null && offset < state.lastReadOffset) {
        state.wentBack = true
      }
      state.lastReadOffset = offset
      state.sawRead = true
      state.readOffsets.push(offset)
      const end = Math.min(offset + request.maxLen, file.data.length)
      pending.push(await session.submitFile(Buffer.from(file.data.subarray(offset, end))))
    }
  }
}

async function driveReceiver(session, first, toSender, state) {
  const pending = [first]
  while (pending.length > 0) {
    const result = pending.shift()
    if (result.toServer.length > 0) toSender.push(result.toServer)
    if (result.error) state.error = state.error || result.error
    if (result.done) state.receiveDone = true
    for (const write of result.fileWrites) {
      state.received.push(Buffer.from(write.data))
      pending.push(await session.fileWritten(write.data.length))
    }
    state.receiveEvents.push(...result.events)
    for (const event of result.events) {
      if (event.kind === 'offer' && state.autoAccept) {
        pending.push(await session.acceptReceive(0))
      }
    }
    if (result.events.some((event) => event.kind === 'session_completed')) {
      state.receiveDone = true
    }
  }
}

function corruptOneDataByte(buf) {
  for (let index = Math.floor(buf.length / 2); index < buf.length - 2; index++) {
    const byte = buf[index]
    if ([0x18, 0x11, 0x13, 0x91, 0x93].includes(byte)) continue
    const out = Buffer.from(buf)
    out[index] ^= 0x5a
    return { out, index }
  }
  return null
}

/**
 * 原生 sender -> 原生 receiver 直连。中途可选损坏一个已进入数据传输的
 * wire 分片，验证接收端发 ZRPOS 后发送端回退重传，而不是整场失败。
 */
async function nativeTransfer({ file, corrupt = false }) {
  const native = require(NATIVE_BIN)
  const receiver = new native.NativeZmodemSession()
  const sender = new native.NativeZmodemSession()
  const toSender = makePipe()
  const toReceiver = makePipe()
  const state = {
    error: null,
    sendDone: false,
    receiveDone: false,
    sendEvents: [],
    receiveEvents: [],
    received: [],
    readOffsets: [],
    lastReadOffset: null,
    sawRead: false,
    wentBack: false,
    corruptedAt: -1,
    wireToReceiver: 0,
    autoAccept: true
  }

  await driveReceiver(receiver, await receiver.feed(zrqinit()), toSender, state)
  const zrinit = toSender.take()
  if (!zrinit) throw new Error('原生接收端未返回 ZRINIT')
  const detected = await sender.feed(zrinit)
  if (detected.direction !== 'send') {
    throw new Error(`原生发送端方向错误：${detected.direction}`)
  }
  await driveSender(
    sender,
    await sender.startSend([
      {
        name: file.name,
        size: file.data.length,
        mtime: file.mtime ?? 1700000000,
        mode: 0o100_644
      }
    ]),
    toReceiver,
    state,
    file
  )

  let guard = 0
  let idle = 0
  while (guard++ < 500_000) {
    let moved = false

    const inbound = toReceiver.take()
    if (inbound) {
      state.wireToReceiver += inbound.length
      let input = inbound
      if (
        corrupt &&
        state.sawRead &&
        state.corruptedAt < 0 &&
        state.wireToReceiver > 256 &&
        inbound.length > 64
      ) {
        const damaged = corruptOneDataByte(inbound)
        if (damaged) {
          input = damaged.out
          state.corruptedAt = damaged.index
        }
      }
      await driveReceiver(receiver, await receiver.feed(input), toSender, state)
      moved = true
    }

    const outbound = toSender.take()
    if (outbound) {
      await driveSender(sender, await sender.feed(outbound), toReceiver, state, file)
      moved = true
    }

    if (state.error) break
    if (
      state.sendDone &&
      state.receiveDone &&
      toReceiver.length === 0 &&
      toSender.length === 0
    ) {
      break
    }

    if (!moved) {
      idle++
      if (idle > 3) {
        await driveSender(sender, await sender.timeout(), toReceiver, state, file)
        await driveReceiver(receiver, await receiver.timeout(), toSender, state)
        idle = 0
        if (toReceiver.length > 0 || toSender.length > 0) continue
      }
      if (idle > 40) {
        state.error = state.error || '原生收发在空闲后仍未结束'
        break
      }
      await tick()
    } else {
      idle = 0
    }
  }

  receiver.close()
  sender.close()
  return {
    ...state,
    received: Buffer.concat(state.received),
    sentEvents: state.sendEvents,
    recvEvents: state.receiveEvents
  }
}

/* ------------------------------------------------------------------ *
 *  1) 嗅探 / 跨帧 / 重复握手
 * ------------------------------------------------------------------ */
async function snifferSuite() {
  console.log('\n== 嗅探与跨帧 ==')
  const native = require(NATIVE_BIN)
  const plain = Buffer.from('hello * world, still shell text\n')
  {
    const session = new native.NativeZmodemSession()
    const result = await session.feed(plain)
    check('纯文本含 * 不误接管', result.direction == null, String(result.direction))
    check(
      '纯文本未命中时完整透传（桥接层只在疑似帧头时才喂原生）',
      Buffer.from(result.passthrough).equals(plain),
      JSON.stringify(Buffer.from(result.passthrough).toString('latin1'))
    )
    session.close()
  }
  {
    const session = new native.NativeZmodemSession()
    const stars = Buffer.from('*'.repeat(100))
    const first = await session.feed(stars)
    check(
      '100 个连续 * 只扣留末尾 2 个',
      Buffer.from(first.passthrough).equals(Buffer.from('*'.repeat(98))),
      String(first.passthrough.length)
    )
    const second = await session.feed(Buffer.from('plain\r\n'))
    check(
      '长星号分隔线跨帧时剩余的 2 个仍会透传，不吞普通输出',
      Buffer.from(second.passthrough).equals(Buffer.from('**plain\r\n')),
      JSON.stringify(Buffer.from(second.passthrough).toString('latin1'))
    )
    session.close()
  }
  {
    const session = new native.NativeZmodemSession()
    const first = await session.feed(Buffer.from('tail*'))
    check('疑似帧头前的正文先透传', Buffer.from(first.passthrough).equals(Buffer.from('tail')))
    const second = await session.feed(Buffer.from(' not a header'))
    check(
      '未命中帧头时跨帧尾部拼回',
      Buffer.from(second.passthrough).equals(Buffer.from('* not a header')),
      Buffer.from(second.passthrough).toString('latin1')
    )
    check('跨帧尾部不算传输接管', second.direction == null)
    session.close()
  }
  {
    const split = [
      Buffer.from('befo'),
      Buffer.from('re\n'),
      Buffer.concat([Buffer.from('after\n'), zrqinit()])
    ]
    const session = new native.NativeZmodemSession()
    let shown = Buffer.alloc(0)
    let result = null
    for (const part of split) {
      result = await session.feed(part)
      shown = Buffer.concat([shown, Buffer.from(result.passthrough)])
    }
    check('ZRQINIT 逐字节跨帧仍识别为接收', result.direction === 'receive', String(result.direction))
    check(
      '跨帧输入未命中前缀与握手同帧前缀都完整保留',
      shown.equals(Buffer.from('before\nafter\n')),
      JSON.stringify(shown.toString('latin1'))
    )
    session.close()
  }
  {
    const session = new native.NativeZmodemSession()
    const first = await session.feed(zrqinit())
    const second = await session.feed(zrqinit())
    check('重复 ZRQINIT 不报协议错误', !second.error, String(second.error))
    check('重复 ZRQINIT 仍保持接收方向', second.direction === 'receive', String(second.direction))
    check('重复 ZRQINIT 会重新应答 ZRINIT', second.toServer.length > 0)
    check('首次握手本来就发出 ZRINIT', first.toServer.length > 0)
    session.close()
  }
}

/* ------------------------------------------------------------------ *
 *  2) 数据完整性与 CRC 错重传
 * ------------------------------------------------------------------ */
async function transferSuite() {
  console.log('\n== 原生收发与 CRC 重传 ==')
  const payload = Buffer.alloc(128 * 1024)
  for (let index = 0; index < payload.length; index += 1) {
    payload[index] = index % 251
  }
  const file = { name: 'all-bytes-128k.bin', data: payload, mtime: 1700000000 }

  const clean = await nativeTransfer({ file })
  check('原生直传无协议错误', !clean.error, String(clean.error))
  check('原生直传收发双方都结束', clean.sendDone && clean.receiveDone)
  check('原生直传 128KB 逐字节一致', clean.received.equals(payload), `${clean.received.length}/${payload.length}`)
  check('干净传输不需要回退重传', !clean.wentBack)

  const damaged = await nativeTransfer({ file, corrupt: true })
  check('损坏一个数据字节确实命中数据段', damaged.corruptedAt >= 0)
  check('CRC 错后发送端收到回退的 ZRPOS 读请求', damaged.wentBack, JSON.stringify(damaged.readOffsets.slice(0, 20)))
  check('CRC 错重传后仍能完整收完', damaged.received.equals(payload), `${damaged.received.length}/${payload.length}`)
  check('CRC 错重传最终无协议错误', !damaged.error, String(damaged.error))
  check('重传后会话正常结束', damaged.sendDone && damaged.receiveDone)
}

/* ------------------------------------------------------------------ *
 *  3) 中止序列
 * ------------------------------------------------------------------ */
async function abortSuite() {
  console.log('\n== 中止链路 ==')
  const native = require(NATIVE_BIN)
  const session = new native.NativeZmodemSession()
  await session.feed(zrqinit())
  const result = await session.abort()
  check('abort 立即返回中止序列', result.toServer.length > 0)
  check('中止序列含 10×CAN + 10×BS', hasAbortSequence(Buffer.from(result.toServer)))
  check('中止后会话标记结束', result.done === true)
  session.close()
}

/* ------------------------------------------------------------------ *
 *  4) 主进程桥接层：确认、Ctrl-C、透传、释放
 * ------------------------------------------------------------------ */
async function buildBridge() {
  const outfile = path.join(OUT_DIR, 'zmodem-bridge.cjs')
  await esbuild.build({
    stdin: {
      contents: `export { zmodemManager, zmodemConstants } from './src/main/ssh/zmodemBridge'`,
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"test"' },
    alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [
      {
        name: 'stub-bridge-deps',
        setup(build) {
          build.onResolve({ filter: /^\.\.\/store\/transferRecord$/ }, () => ({
            path: 'transferRecord',
            namespace: 'stub'
          }))
          build.onResolve({ filter: /^\.\/zmodemFiles$/ }, () => ({
            path: 'zmodemFiles',
            namespace: 'stub'
          }))
          build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
            if (args.path === 'transferRecord') {
              return { contents: `module.exports = { upsertRecord: async () => {} }` }
            }
            return {
              contents: `
                const path = require('node:path')
                module.exports = {
                  safeFileName: (name) => path.basename(String(name || 'download.bin')),
                  planReceive: (dir, name) => ({
                    finalPath: path.join(dir, path.basename(name || 'download.bin')),
                    partPath: path.join(dir, path.basename(name || 'download.bin') + '.part'),
                    offset: 0,
                    skip: false
                  }),
                  openReceiveFile: async () => ({ write: async () => ({}), close: async () => {} }),
                  finishReceiveFile: async (plan) => plan.finalPath,
                  discardReceiveFile: () => {}
                }
              `
            }
          })
        }
      }
    ]
  })
  return outfile
}

async function bridgeSuite() {
  console.log('\n== 主进程桥接 ==')
  const bundle = await buildBridge()
  delete require.cache[require.resolve(bundle)]
  const { zmodemManager, zmodemConstants } = require(bundle)

  const makeHooks = () => {
    const state = {
      sent: [],
      states: [],
      confirms: [],
      saveDir: os.tmpdir(),
      picked: []
    }
    return {
      state,
      hooks: {
        sendToServer: (bytes) => state.sent.push(Buffer.from(bytes)),
        emitState: (event) => state.states.push(event),
        emitConfirm: (event) => state.confirms.push(event),
        pickSaveDirectory: async () => state.saveDir,
        pickSendFiles: async () => state.picked,
        identity: () => ({})
      }
    }
  }

  const waitUntil = async (cond, ms = 1000) => {
    const end = Date.now() + ms
    while (!cond() && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 10))
    }
  }

  {
    const { state, hooks } = makeHooks()
    const result = await zmodemManager.feed('plain', Buffer.from('abc\n'), hooks)
    check('桥接层普通文本不接管', result.active === false)
    check('桥接层普通文本不额外复制', result.passthrough.length === 0)
    check('桥接层普通文本 handled=false（不进入 N-API 路径）', result.handled === false)
    check('桥接层普通文本不创建原生会话', zmodemManager.sessions.size === 0)
    check('桥接层未命中不发确认', state.confirms.length === 0)
    zmodemManager.drop('plain')
  }

  {
    const { hooks } = makeHooks()
    const first = await zmodemManager.feed('star', Buffer.from('line*'), hooks)
    check(
      '跨帧星号尾部由桥接层扣留且本帧其余文本照常下发',
      first.handled === true && Buffer.from(first.passthrough).equals(Buffer.from('line')),
      JSON.stringify(Buffer.from(first.passthrough).toString('latin1'))
    )
    check('仅帧尾星号时仍不创建原生会话', zmodemManager.sessions.size === 0)
    const second = await zmodemManager.feed('star', Buffer.from('x'), hooks)
    check(
      '上一帧星号 + 普通文本最终完整还原',
      second.handled === true && Buffer.from(second.passthrough).equals(Buffer.from('*x')),
      JSON.stringify(Buffer.from(second.passthrough).toString('latin1'))
    )
    zmodemManager.drop('star')
  }

  {
    const { state, hooks } = makeHooks()
    const first = await zmodemManager.feed('recv', zrqinit(), hooks)
    check('桥接层握手后接管输出', first.active === true)
    check('桥接层发出一次确认请求', state.confirms.length === 1, String(state.confirms.length))
    check('确认方向为 receive', state.confirms[0]?.direction === 'receive')
    check('桥接层立即回 ZRINIT', state.sent.length > 0)
    await zmodemManager.feed('recv', zrqinit(), hooks)
    check('重复握手不重复弹确认', state.confirms.length === 1, String(state.confirms.length))
    check(
      '拦截普通按键但不中止',
      zmodemManager.interceptInput('recv', 'ls\n') === true &&
        state.states.every((s) => s.phase !== 'canceled')
    )
    zmodemManager.interceptInput('recv', '\x03')
    await waitUntil(() => state.states.some((s) => s.phase === 'canceled'))
    check('Ctrl-C 触发中止状态', state.states.some((s) => s.phase === 'canceled'))
    check(
      'Ctrl-C 向远端发出 10×CAN + 10×BS',
      state.sent.some((buf) => hasAbortSequence(buf))
    )
    zmodemManager.drop('recv')
    check('drop 后状态清空', zmodemManager.state('recv') === null)
  }

  {
    const { state, hooks } = makeHooks()
    await zmodemManager.feed('cancel', zrqinit(), hooks)
    const request = state.confirms[0]
    zmodemManager.confirm(request.requestId, false)
    await waitUntil(() => state.states.some((s) => s.phase === 'canceled'))
    check('拒绝确认后进入取消态', state.states.some((s) => s.phase === 'canceled'))
    check('拒绝确认同样发送中止序列', state.sent.some((buf) => hasAbortSequence(buf)))
    zmodemManager.drop('cancel')
  }

  check('桥接层进度节流为 150ms', zmodemConstants.EMIT_MS === 150, String(zmodemConstants.EMIT_MS))
  check(
    '桥接层接收缓冲上限为 64MB',
    zmodemConstants.MAX_QUEUED_BYTES === 64 * 1024 * 1024,
    String(zmodemConstants.MAX_QUEUED_BYTES)
  )
}

/* ------------------------------------------------------------------ *
 *  5) 静态红线
 * ------------------------------------------------------------------ */
function staticSuite() {
  console.log('\n== 静态红线 ==')
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
  const bridge = readModuleSource(ROOT, 'src/main/ssh/zmodemBridge.ts', ['src/main/ssh/zmodem'])
  const mainIndex = readModuleSource(ROOT, 'src/main/index.ts')
  const ipcContract = readModuleSource(ROOT, 'src/shared/ipcContract.ts')
  const dataBus = readModuleSource(ROOT, 'src/renderer/src/lib/sessionDataBus.ts')
  const pkg = JSON.parse(read('package.json'))
  const coreCargo = read('native/crates/portix-core/Cargo.toml')
  const core = readModuleSource(ROOT, 'native/crates/portix-core/src/zmodem', [
    'native/crates/portix-core/src/zmodem_rx'
  ])

  check(
    '桥接层有 3 秒协议心跳',
    /HEARTBEAT_MS\s*=\s*3000/.test(bridge) && /handle\.timeout\(\)/.test(bridge)
  )
  check('心跳定时器会 unref', /heartbeat\.unref/.test(bridge))
  check('清理路径会 clearInterval 心跳', /clearInterval\(session\.heartbeat\)/.test(bridge))
  check(
    'fileWrites / readRequest 由单队列串行消费',
    /ioQueue[\s\S]*?while \(!session\.done\)[\s\S]*?ioQueue\.shift\(\)/.test(bridge) &&
      !/void this\.writeIncoming\(/.test(bridge)
  )
  check(
    'Windows 取消先关文件句柄、再删 .part',
    /receive\.fd[\s\S]{0,80}\.close\(\)[\s\S]{0,160}\.finally\(\(\) => (?:deps\.)?discardReceiveFile\(receive\.plan/.test(
      bridge
    )
  )
  check('主进程不再生成 raw base64', !/raw.*toString\(['"]base64['"]\)/.test(mainIndex))
  check('IPC 合约不再声明 raw 原始字节', !/raw\??:\s*(string|Buffer)/.test(ipcContract))
  check(
    '渲染层会话总线只保留文本 data',
    /export interface SessionDataFrame\s*\{\s*\/\*\*[^]*?\*\/\s*data: string\s*\}/.test(dataBus)
  )
  check(
    'zmodem.js 只在 devDependencies',
    !!pkg.devDependencies?.['zmodem.js'] && !pkg.dependencies?.['zmodem.js'],
    JSON.stringify({
      dep: pkg.dependencies?.['zmodem.js'],
      dev: pkg.devDependencies?.['zmodem.js']
    })
  )
  check('portix-core 不依赖 napi', !/^\s*(?:napi|napi-derive)\s*=/mi.test(coreCargo))
  check(
    'portix-core 不依赖 electron/node',
    !/^\s*(?:electron|node|node-api|nodejs)\s*=/mi.test(coreCargo)
  )
  check('ZMODEM 核心无 unsafe 块', !/\bunsafe\b/.test(core))
}

/* ------------------------------------------------------------------ *
 *  main
 * ------------------------------------------------------------------ */
;(async () => {
  if (!fs.existsSync(NATIVE_BIN)) {
    console.error(`缺少原生产物，请先运行 npm run build:native：${NATIVE_BIN}`)
    process.exit(2)
  }
  await snifferSuite()
  await transferSuite()
  await abortSuite()
  await bridgeSuite()
  staticSuite()

  fs.rmSync(OUT_DIR, { recursive: true, force: true })
  console.log('')
  if (fails.length) {
    console.log('失败项：')
    for (const item of fails) console.log('  FAIL  ' + item)
    console.log('')
  }
  console.log(`结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
})().catch((err) => {
  console.error(err)
  fs.rmSync(OUT_DIR, { recursive: true, force: true })
  process.exit(1)
})
