/**
 * ZMODEM 基础契约回归（Rust 原生实现）。
 *
 * 验证：
 *   1) 嗅探器只在 ZRQINIT/ZRINIT 真正成形时接管，普通输出零分配直通；
 *   2) 跨帧帧头能重新拼起来，方向不取反；
 *   3) 中止严格发出 10×CAN + 10×BS；
 *   4) 三层 IPC 只保留主进程协议所需的新通道，每帧 raw/base64 已移除；
 *   5) 渲染层不再有协议实现或动态 zmodem 包。
 *
 * 用法：node scripts/verify-zmodem.cjs（需先 npm run build:native）
 */
const fs = require('node:fs')
const path = require('node:path')
const Zmodem = require('zmodem.js')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
const native = require(
  path.join(ROOT, 'native', 'bin', `portix-native.${process.platform}-${process.arch}.node`)
)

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
    .find((line) => line.includes('verify-zmodem.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  const where = line ? ` @ scripts/verify-zmodem.cjs:${line}` : ''
  fails.push(`${name}${detail ? ' -> ' + detail : ''}${where}`)
}

function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
}

function zrqinitHex() {
  return Zmodem.Header.build('ZRQINIT', [0, 0, 0, 0]).to_hex()
}

function zrinitHex() {
  return Zmodem.Header.build('ZRINIT', ['CANFDX', 'CANOVIO', 'CANBRK', 'CANFC32']).to_hex()
}

/* ---------- 1. 嗅探 ---------- */
async function sniffing() {
  const session = new native.NativeZmodemSession()
  const plain = await session.feed(Buffer.from('hello world\r\n'))
  check('普通文本不触发 ZMODEM', !plain.direction)
  check(
    '普通文本完整直通（桥接层已不再用原文兜底）',
    Buffer.from(plain.passthrough).equals(Buffer.from('hello world\r\n'))
  )

  const star = new native.NativeZmodemSession()
  await star.feed(Buffer.from('100 * 2'))
  const tail = await star.feed(Buffer.from('\r\n'))
  check('普通乘法星号不误判', !tail.direction)

  const split = new native.NativeZmodemSession()
  const header = Buffer.from(zrqinitHex())
  const first = await split.feed(header.subarray(0, 4))
  check('半截帧头暂不接管', !first.direction)
  const second = await split.feed(header.subarray(4))
  check('跨帧 ZRQINIT 命中为 receive', second.direction === 'receive')
  check('检测后交出 ZRINIT', second.toServer.length > 0)

  const send = new native.NativeZmodemSession()
  const zrinit = await send.feed(Buffer.from(zrinitHex()))
  check('ZRINIT 命中为 send（方向不取反）', zrinit.direction === 'send')

  session.close()
  star.close()
  split.close()
  send.close()
}

/* ---------- 2. 中止序列 ---------- */
async function abortSequence() {
  const session = new native.NativeZmodemSession()
  await session.feed(Buffer.from(zrqinitHex()))
  const result = await session.abort()
  const wire = Buffer.from(result.toServer)
  const abortSeq = Buffer.concat([Buffer.alloc(10, 0x18), Buffer.alloc(10, 0x08)])
  check('中止发出 10×CAN + 10×BS', wire.includes(abortSeq), wire.toString('hex'))
  check('中止后会话标记完成', result.done === true)
  session.close()
}

/* ---------- 3. IPC / preload / 启动路径 ---------- */
function ipcSurface() {
  const ipc = read('src/shared/ipc.ts')
  for (const ch of ['ZM_CONFIRM', 'ZM_CHOOSE_DIR', 'ZM_ABORT', 'ZM_STATE']) {
    check(`IPC 通道 ${ch} 已定义`, new RegExp(`\\b${ch}\\b`).test(ipc))
  }
  for (const ch of [
    'ZM_PICK_FILES',
    'ZM_PICK_DIR',
    'ZM_SAVE_BEGIN',
    'ZM_SAVE_APPEND',
    'ZM_SAVE_FINISH',
    'ZM_SEND_BYTES'
  ]) {
    check(`旧 IPC 通道 ${ch} 已移除`, !new RegExp(`\\b${ch}\\b`).test(ipc))
  }

  const preload = readModuleSource(ROOT, 'src/preload/index.ts', ['src/preload/api'])
  for (const method of ['confirm', 'chooseDir', 'abort', 'state']) {
    check(`preload 暴露 zmodem.${method}`, new RegExp(`\\b${method}:`).test(preload))
  }
  check('preload 订阅主进程 zmodemState', /zmodemState:/.test(preload))
  check('preload 订阅主进程 zmodemConfirm', /zmodemConfirm:/.test(preload))

  const contract = readModuleSource(ROOT, 'src/shared/ipcContract.ts')
  check('ipcContract 不再包含 raw 字段', !/\braw\??:/.test(contract))
  check('主进程不再 base64 编码原始输出', !/toString\('base64'\)/.test(read('src/main/index.ts')))

  const bus = read('src/renderer/src/lib/sessionDataBus.ts')
  check('sessionDataBus 不再传递 raw', !/\braw\??:/.test(bus))

  const handler = read('src/main/ipc/handle.ts')
  for (const title of [
    '确认 ZMODEM 接管失败',
    '选择 ZMODEM 保存目录失败',
    '中断 ZMODEM 传输失败',
    '读取 ZMODEM 状态失败'
  ]) {
    check(`handle.ts 通道标题：${title}`, handler.includes(title))
  }
}

/* ---------- 4. 渲染层与依赖瘦身 ---------- */
function rendererSlimming() {
  check(
    '旧渲染层协议实现已删除',
    !fs.existsSync(path.join(ROOT, 'src/renderer/src/lib/zmodem.ts'))
  )
  for (const rel of [
    'src/renderer/src/lib/zmodemDispatch.ts',
    'src/renderer/src/lib/zmodemRecord.ts',
    'src/renderer/src/types/zmodem.d.ts'
  ]) {
    check(`旧协议文件已删除：${path.basename(rel)}`, !fs.existsSync(path.join(ROOT, rel)))
  }

  const app = readModuleSource(ROOT, 'src/renderer/src/App.tsx')
  check('App 不再 import 渲染层协议', !/lib\/zmodem(?:Dispatch|Record)?['"]/.test(app))
  check('App 不再喂 base64 原始字节', !/feedZmodem/.test(app))
  check('App 订阅 ZMODEM 状态事件', /on\.zmodemState/.test(app))
  check('App 订阅 ZMODEM 确认请求', /on\.zmodemConfirm/.test(app))

  const overlay = read('src/renderer/src/components/terminal/ZmodemOverlay.tsx')
  check('Overlay 只消费主进程状态', /getZmodemState|watchZmodem/.test(overlay))
  check('Overlay 无协议解析代码', !/Sentry|sender:|consume\(/.test(overlay))
  check('Overlay 提供中断入口', /zmodem\.abort/.test(overlay))
  check('Overlay 支持 Esc 中断', /e\.key !== 'Escape'/.test(overlay))

  const pkg = JSON.parse(read('package.json'))
  check('zmodem.js 只在 devDependencies', !!pkg.devDependencies?.['zmodem.js'])
  check('zmodem.js 不在 dependencies', !pkg.dependencies?.['zmodem.js'])
}

/* ---------- 5. Rust 分层 ---------- */
function rustLayering() {
  const core = read('native/crates/portix-core/Cargo.toml')
  check(
    'portix-core 不依赖 napi',
    !/^\s*napi\s*=/m.test(core) && !/^\s*portix-napi\s*=/m.test(core)
  )
  const source = readModuleSource(ROOT, 'native/crates/portix-core/src/zmodem', [
    'native/crates/portix-core/src/zmodem_rx'
  ])
  check(
    'portix-core 不引用 Node/Electron',
    !/^\s*use\s+(?:napi|electron)/m.test(source) && !/\bnapi::/.test(source)
  )
  const binding = readModuleSource(ROOT, 'native/crates/portix-napi/src/lib.rs', [
    'native/crates/portix-napi/src'
  ])
  check('napi 绑定为 ZMODEM 提供会话句柄', /NativeZmodemSession/.test(binding))
}

/*
 * 异步段必须 await 完再汇总。
 *
 * 曾经把 sniffing / abortSequence 写成裸 IIFE：会话方法改成 async 之后，
 * 顶层 synccheck 先跑完、两个 IIFE 才把结果 push 进 fails，
 * 汇总时 pass/fail 已经定稿 —— 断言全绿但一个都没真跑（原生导出的异常也变成
 * unhandledRejection 静默吞掉）。现在统一 await，并在 finally 里汇总。
 */
async function main() {
  await sniffing()
  await abortSequence()
  ipcSurface()
  rendererSlimming()
  rustLayering()

  console.log('')
  if (fails.length) {
    console.log('失败项：')
    for (const item of fails) console.log('  FAIL  ' + item)
    console.log('')
  }
  console.log(`结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('ZMODEM 契约回归异常：', err)
  process.exit(1)
})
