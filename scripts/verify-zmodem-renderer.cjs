/**
 * 渲染层 ZMODEM 回归（协议下沉主进程之后）。
 *
 * 协议状态机与落盘已经全部离开渲染层，旧的 lib/zmodem.ts 测试没有对象了。
 * 这里保留两类价值最高的断言：
 *   1. src/renderer/src/lib/zmodemState.ts 的缓存、订阅、确认队列行为；
 *   2. 全站静态边界：渲染层不再引入 zmodem.js / 协议实现，也不再消费
 *      EVT_SESSION_DATA.raw，IPC 只保留主进程推状态所需的四个通道。
 *
 * 用法：node scripts/verify-zmodem-renderer.cjs
 */
'use strict'
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'zm-renderer-'))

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
      .find((line) => line.includes('verify-zmodem-renderer.cjs'))
    const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
    fails.push(
      `${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-renderer.cjs:${line}` : ''}`
    )
  }
}

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8')
const exists = (rel) => fs.existsSync(path.join(ROOT, rel))
const stripComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')

function loadStateLib() {
  const outfile = path.join(OUT_DIR, 'zmodem-state.cjs')
  esbuild.buildSync({
    stdin: {
      contents: `export * from './src/renderer/src/lib/zmodemState'`,
      resolveDir: ROOT,
      loader: 'ts'
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile,
    logLevel: 'error',
    alias: { '@shared': path.join(ROOT, 'src/shared') }
  })
  delete require.cache[require.resolve(outfile)]
  return require(outfile)
}

function stateEvent(overrides = {}) {
  return {
    sessionId: 's1',
    direction: 'receive',
    phase: 'active',
    bytesDone: 10,
    bytesTotal: 100,
    ...overrides
  }
}

function confirmEvent(overrides = {}) {
  return {
    requestId: 'r1',
    sessionId: 's1',
    direction: 'receive',
    ...overrides
  }
}

/* ------------------------------------------------------------------ *
 *  1) 状态镜像与订阅
 * ------------------------------------------------------------------ */
function stateSuite(lib) {
  console.log('\n== 状态镜像 ==')
  lib.resetZmodemState()
  check('未收到状态时读取为 null', lib.getZmodemState('s1') === null)

  const first = stateEvent()
  lib.applyZmodemState(first)
  check('apply 后可按会话读取', lib.getZmodemState('s1') === first)

  const second = stateEvent({
    phase: 'done',
    bytesDone: 100,
    bytesTotal: 100,
    transferId: 't1'
  })
  lib.applyZmodemState(second)
  check('新状态覆盖旧状态', lib.getZmodemState('s1') === second)
  check('按 transferId 可回查进度', lib.getZmodemRecordProgress('s1', 't1') === second)
  check(
    'transferId 不存在时回退会话快照',
    lib.getZmodemRecordProgress('s1', 'missing') === second
  )
  check('未知会话回退为 null', lib.getZmodemRecordProgress('other', 't1') === null)

  const seen = []
  const off = lib.watchZmodem('s1', (event) => seen.push(event))
  const third = stateEvent({ phase: 'active', bytesDone: 50, transferId: 't2' })
  lib.applyZmodemState(third)
  check('订阅者收到实时状态', seen.length === 1 && seen[0] === third)
  off()
  lib.applyZmodemState(stateEvent({ bytesDone: 60 }))
  check('退订后不再收到', seen.length === 1)

  let a = 0
  let b = 0
  const offA = lib.watchZmodem('s1', () => a++)
  const offB = lib.watchZmodem('s1', () => b++)
  lib.applyZmodemState(stateEvent({ bytesDone: 70 }))
  offA()
  offB()
  check('多个订阅者互不影响', a === 1 && b === 1, `${a}/${b}`)

  const nulls = []
  const offForget = lib.watchZmodem('s1', (event) => nulls.push(event))
  lib.applyZmodemState(stateEvent({ transferId: 't-old' }))
  lib.applyZmodemState(stateEvent({ transferId: 't-new' }))
  lib.forgetZmodemState('s1')
  check('forget 会通知订阅者清空', nulls.includes(null))
  check('forget 后会话快照为空', lib.getZmodemState('s1') === null)
  check('forget 会清掉该会话全部 transfer 索引', lib.getZmodemRecordProgress('s1', 't-old') === null)
  check('forget 后新 transfer 也不可回查', lib.getZmodemRecordProgress('s1', 't-new') === null)
  offForget()
}

/* ------------------------------------------------------------------ *
 *  2) 确认队列
 * ------------------------------------------------------------------ */
function confirmSuite(lib) {
  console.log('\n== 确认队列 ==')
  lib.resetZmodemState()
  check('队列初始为空', lib.peekZmodemConfirm() === null)

  const one = confirmEvent()
  lib.pushZmodemConfirm(one)
  check('push 后队首可见', lib.peekZmodemConfirm() === one)
  lib.pushZmodemConfirm(confirmEvent({ requestId: 'r1', sessionId: 'other' }))
  check('同 requestId 去重', lib.peekZmodemConfirm() === one)

  const two = confirmEvent({ requestId: 'r2', sessionId: 's2', direction: 'send' })
  lib.pushZmodemConfirm(two)
  check('不同请求按 FIFO 排队', lib.peekZmodemConfirm() === one)

  const seen = []
  const off = lib.watchZmodemConfirm((event) => seen.push(event))
  check('watch 注册立即回放队首', seen.at(-1) === one)
  lib.clearZmodemConfirm('r1')
  check('清除队首后推进到下一个', lib.peekZmodemConfirm() === two)
  check('清除会通知监听者', seen.at(-1) === two)
  lib.clearZmodemConfirm('r2')
  check('清空后为 null', lib.peekZmodemConfirm() === null)
  check('清空同样通知监听者', seen.at(-1) === null)
  off()

  const before = seen.length
  lib.clearZmodemConfirm('never')
  check('清除不存在请求不误通知', seen.length === before)
}

/* ------------------------------------------------------------------ *
 *  3) 静态边界
 * ------------------------------------------------------------------ */
function staticSuite() {
  console.log('\n== 渲染层静态边界 ==')
  check('渲染层协议实现已删除', !exists('src/renderer/src/lib/zmodem.ts'))
  check('渲染层分发器已删除', !exists('src/renderer/src/lib/zmodemDispatch.ts'))
  check('渲染层传输记录已删除', !exists('src/renderer/src/lib/zmodemRecord.ts'))
  check('渲染层协议类型声明已删除', !exists('src/renderer/src/types/zmodem.d.ts'))

  const rendererFiles = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(entry.name)) rendererFiles.push(full)
    }
  }
  walk(path.join(ROOT, 'src', 'renderer'))
  const rendererSource = rendererFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n')
  check('渲染层不再 import zmodem.js', !/from\s+['"]zmodem\.js['"]|require\(['"]zmodem\.js['"]\)/.test(rendererSource))
  check('渲染层不再 import 已删除协议模块', !/@\/lib\/zmodem(?:Dispatch|Record)?['"]/.test(rendererSource))
  check('渲染层不再有 feedZmodem', !/\bfeedZmodem\b/.test(rendererSource))
  check('渲染层不再有 Sentry 协议入口', !/\bZmodemSentry\b|\b__ZM_TEST__\b.*zmodem/i.test(rendererSource))

  const app = readModuleSource(ROOT, 'src/renderer/src/App.tsx')
  check(
    'App 只把状态/确认事件灌入镜像',
    /on\.zmodemState\(\(state\) => applyZmodemState\(state\)\)/.test(app) &&
      /on\.zmodemConfirm\(\(event\) => pushZmodemConfirm\(event\)\)/.test(app)
  )
  check('App 不再消费 EVT_SESSION_DATA 的 raw 字段', !/EVT_SESSION_DATA[\s\S]{0,300}\braw\b/.test(app))

  const bus = read('src/renderer/src/lib/sessionDataBus.ts')
  check('会话总线无 raw 字段', !/\braw\b/.test(bus))
  check('会话总线无 base64 解码', !/base64/i.test(stripComments(bus)))
  check('会话总线不再依赖 Buffer', !/\bBuffer\b/.test(bus))

  const terminal = readModuleSource(ROOT, 'src/renderer/src/components/terminal/TerminalView.tsx')
  check(
    '终端视图不再挂 ZMODEM 协议',
    !/@\/lib\/zmodem|feedZmodem|zmodemSentry/i.test(stripComments(terminal))
  )
  check('终端视图不再等待 Sentry 建立', !/Sentry/.test(stripComments(terminal)))

  const overlay = read('src/renderer/src/components/terminal/ZmodemOverlay.tsx')
  check(
    '浮层只读状态并回传确认/中止/目录',
    /watchZmodem/.test(overlay) &&
      /watchZmodemConfirm/.test(overlay) &&
      /window\.api\.zmodem\.confirm/.test(overlay) &&
      /window\.api\.zmodem\.abort/.test(overlay) &&
      /window\.api\.zmodem\.chooseDir/.test(overlay)
  )
  check('浮层不再从渲染层协议直接拿进度', !/getZmodemProgress|isZmodemActive/.test(overlay))

  for (const rel of [
    'src/renderer/src/components/transfer/TransferPanel.tsx',
    'src/renderer/src/components/files/TransferTab.tsx'
  ]) {
    const source = read(rel)
    check(
      `${path.basename(rel)} 走 zmodemState 进度镜像`,
      /getZmodemRecordProgress/.test(source) && /watchZmodem/.test(source)
    )
  }

  const ipc = read('src/shared/ipc.ts')
  check(
    'IPC 只保留四个 ZMODEM 通道',
    ['ZM_CONFIRM', 'ZM_CHOOSE_DIR', 'ZM_ABORT', 'ZM_STATE'].every((key) =>
      new RegExp(`\\b${key}\\b`).test(ipc)
    )
  )
  check(
    '旧 ZMODEM 通道已移除',
    !/\bZM_(?:PICK_FILES|PICK_DIR|SAVE_BEGIN|SAVE_APPEND|SAVE_FINISH|SEND_BYTES)\b/.test(ipc)
  )

  const preload = readModuleSource(ROOT, 'src/preload/index.ts', ['src/preload/api'])
  check(
    'preload 暴露状态/确认订阅',
    /zmodemState:/.test(preload) && /zmodemConfirm:/.test(preload)
  )
  check(
    'preload 的 zmodem 只保留确认/目录/中止/快照',
    /confirm:/.test(preload) &&
      /chooseDir:/.test(preload) &&
      /abort:/.test(preload) &&
      /state:/.test(preload) &&
      !/pickFiles:|saveBegin:|saveAppend:|saveFinish:|sendBytes:/.test(preload)
  )

  const mainIpc = read('src/main/ipc/zmodem.ts')
  check(
    '主进程只注册四个新通道',
    ['ZM_CONFIRM', 'ZM_CHOOSE_DIR', 'ZM_ABORT', 'ZM_STATE'].every((key) =>
      new RegExp(`IPC\\.${key}`).test(mainIpc)
    )
  )
  check(
    '主进程不再注册旧存取通道',
    !/IPC\.ZM_(?:PICK_FILES|PICK_DIR|SAVE_BEGIN|SAVE_APPEND|SAVE_FINISH|SEND_BYTES)/.test(mainIpc)
  )

  const mainIndex = read('src/main/index.ts')
  check('主进程会话事件不再携带 base64', !/toString\(['"]base64['"]\)/.test(mainIndex))
}

/* ------------------------------------------------------------------ *
 *  main
 * ------------------------------------------------------------------ */
try {
  const lib = loadStateLib()
  stateSuite(lib)
  confirmSuite(lib)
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
} catch (err) {
  console.error(err)
  fs.rmSync(OUT_DIR, { recursive: true, force: true })
  process.exit(1)
}
