/**
 * 日志回放索引回归：Rust 索引 / 纯 JS 回退 / 旧整份读取三条路径必须同源。
 *
 * 覆盖：
 *   1. 事件数、首末时间戳、逐条内容与旧 parse 完全一致
 *   2. 按事件序号分页、按时间窗分页、从头重播（readWindow(0)）
 *   3. 坏行跳过并计数、空文件、只有 header、UTF-8/Emoji/转义、超大单行
 *   4. 路径白名单拒绝目录外文件
 *   5. 打开句柄上限与空闲回收
 *
 * 用法：
 *   node scripts/verify-log-replay.cjs
 *   node scripts/verify-log-replay.cjs --json
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = path.join(ROOT, '.tsc-verify')
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-replay-'))
process.env.SW_TEST_USERDATA = userData
process.env.PORTIX_NATIVE = '1'

fs.mkdirSync(OUT_DIR, { recursive: true })
const stub = path.join(OUT_DIR, 'electron-replay-stub.cjs')
fs.writeFileSync(
  stub,
  `module.exports = {
  app: {
    getPath: () => process.env.SW_TEST_USERDATA,
    getVersion: () => '0.0.0-test',
    getName: () => 'ssh-workbench-test',
    isPackaged: false
  }
}`
)

const bundle = path.join(OUT_DIR, 'log-replay-bundle.cjs')
esbuild.buildSync({
  stdin: {
    contents: `
      export { openCastIndex } from './src/main/native/castIndex'
      export { resetNativeForTests, nativeStatus } from './src/main/native/loader'
      export {
        openCastLog, readCastLog, closeCastLog, closeAllCastLogs, openCastLogCount
      } from './src/main/store/castLogStore'
      export { sessionLogDir } from './src/main/store/sessionLogs'
    `,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  logLevel: 'error',
  alias: {
    electron: stub,
    '@shared': path.join(ROOT, 'src/shared')
  }
})

const M = require(bundle)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) pass += 1
  else {
    fail += 1
    fails.push(`${name}${detail ? ' -> ' + detail : ''}`)
    console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`)
  }
}

function useNative(on) {
  process.env.PORTIX_NATIVE = on ? '1' : '0'
  M.resetNativeForTests()
}

/** 旧渲染层实现：整份字符串 + split + JSON.parse，作为唯一正确性基准。 */
function parseLegacy(content) {
  const lines = content.split('\n').filter((line) => line.trim())
  const events = []
  let duration = 0
  let badLines = 0
  for (let i = 0; i < lines.length; i += 1) {
    if (i === 0) continue
    try {
      const row = JSON.parse(lines[i])
      if (Array.isArray(row) && typeof row[0] === 'number' && typeof row[2] === 'string') {
        events.push({ t: row[0], kind: row[1] === 'i' ? 'i' : 'o', data: row[2] })
        duration = Math.max(duration, row[0])
      } else {
        badLines += 1
      }
    } catch {
      badLines += 1
    }
  }
  return { events, duration, badLines }
}

function writeCast(name, lines, trailingNewline = true) {
  const dir = path.join(userData, 'sessions')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, name)
  const body = lines.join('\n') + (trailingNewline && lines.length > 0 ? '\n' : '')
  fs.writeFileSync(file, body)
  return file
}

async function readAll(handleId, page) {
  const out = []
  let start = 0
  for (let guard = 0; guard < 1000; guard += 1) {
    const chunk = await M.readCastLog({ handleId, start, limit: page })
    out.push(...chunk.events)
    if (chunk.done || chunk.events.length === 0) break
    start = chunk.nextIndex
  }
  return out
}

function stripIndex(events) {
  return events.map((event) => ({ t: event.t, kind: event.kind, data: event.data }))
}

async function openAndRead(file, page = 2) {
  const session = await M.openCastLog(file)
  const events = await readAll(session.handleId, page)
  const meta = session.meta
  M.closeCastLog(session.handleId)
  return { meta, events }
}

async function main() {
  const header = '{"version":2,"width":120,"height":32,"timestamp":1700000000,"title":"A区"}'
  const normalLines = [
    header,
    '[0.1,"o","hello\\n"]',
    '[0.2,"i","ls\\r"]',
    'oops not json',
    '',
    '[0.3,"o","中文 😀 \\u001b[32mok\\u001b[0m"]',
    '[0.4,"o","quote \\" slash \\\\ newline \\n"]',
    '[1.0,"o","last-without-newline"]'
  ]
  const normalFile = writeCast('20261203-120000-normal.cast', normalLines, false)
  const legacy = parseLegacy(fs.readFileSync(normalFile, 'utf8'))
  check('旧实现基准：5 条有效事件', legacy.events.length === 5, String(legacy.events.length))

  for (const [label, native] of [
    ['Rust', true],
    ['JS 回退', false]
  ]) {
    useNative(native)
    const session = await M.openCastLog(normalFile)
    const meta = session.meta
    check(
      `${label} 元数据与旧实现一致`,
      meta.events === legacy.events.length &&
        Math.abs(meta.duration - legacy.duration) < 1e-9 &&
        meta.engine === (native ? 'rust' : 'js') &&
        meta.title === 'A区' &&
        meta.width === 120 &&
        meta.height === 32,
      JSON.stringify(meta)
    )
    const events = await readAll(session.handleId, 2)
    check(
      `${label} 分页事件逐条与旧实现一致`,
      JSON.stringify(stripIndex(events)) === JSON.stringify(legacy.events),
      JSON.stringify({ got: stripIndex(events).slice(0, 2), want: legacy.events.slice(0, 2) })
    )
    check(
      `${label} 事件序号连续且绝对定位`,
      events.every((event, i) => event.index === i),
      events.map((event) => event.index).join(',')
    )
    check(
      `${label} 首末时间戳一致`,
      events[0].t === 0.1 && events[events.length - 1].t === 1.0,
      `${events[0].t} / ${events[events.length - 1].t}`
    )
    const window = await M.readCastLog({ handleId: session.handleId, from: 0.35, limit: 2 })
    check(
      `${label} 时间窗从 0.35s 起返回 0.4 / 1.0`,
      window.events.length === 2 && window.events[0].t === 0.4 && window.events[1].t === 1.0,
      JSON.stringify(window.events.map((event) => event.t))
    )
    const replay = await M.readCastLog({ handleId: session.handleId, from: 0, limit: 3 })
    check(
      `${label} 从头重播 readWindow(0) 回到首事件`,
      replay.events.length === 3 && replay.events[0].t === 0.1 && replay.nextIndex === 3,
      JSON.stringify({ t: replay.events.map((event) => event.t), next: replay.nextIndex })
    )
    const sampleIdx = [0, 2, 3].map((i) => events[i].data)
    check(
      `${label} 抽样内容（含 UTF-8/Emoji/转义）一致`,
      sampleIdx[0] === 'hello\n' &&
        sampleIdx[1] === '中文 😀 \u001b[32mok\u001b[0m' &&
        sampleIdx[2] === 'quote " slash \\ newline \n',
      JSON.stringify(sampleIdx)
    )
    M.closeCastLog(session.handleId)
  }

  /* 空 kind 行：open() 不建索引，read_slice() 也不能放进切片 */
  {
    const file = writeCast('20261203-120000-empty-kind.cast', [
      header,
      '[0.1,"o","before"]',
      '[0.2,"","ghost"]',
      '[0.3,"o","after"]'
    ])
    const results = {}
    for (const [label, native] of [
      ['Rust', true],
      ['JS 回退', false]
    ]) {
      useNative(native)
      const { meta, events } = await openAndRead(file, 10)
      results[label] = stripIndex(events)
      check(
        `${label} 跳过空 kind 行：2 条事件且序号连续`,
        meta.events === 2 &&
          events.length === 2 &&
          events[0].index === 0 &&
          events[1].index === 1 &&
          events[0].data === 'before' &&
          events[1].data === 'after',
        JSON.stringify({ meta, events })
      )
    }
    check(
      '空 kind 行：Rust / JS 回退事件完全一致',
      JSON.stringify(results.Rust) === JSON.stringify(results['JS 回退']),
      JSON.stringify(results)
    )
  }

  /* 空文件 / 只有 header */
  for (const [name, lines] of [
    ['empty.cast', []],
    ['header-only.cast', [header]]
  ]) {
    const file = writeCast(`20261203-120000-${name}`, lines)
    for (const [label, native] of [
      ['Rust', true],
      ['JS', false]
    ]) {
      useNative(native)
      const { meta, events } = await openAndRead(file)
      check(`${label} ${name}：0 事件且 done`, meta.events === 0 && events.length === 0, JSON.stringify(meta))
    }
  }

  /* 超大单行：分片边界不能把一条事件劈开 */
  {
    const payload = 'x'.repeat(2 * 1024 * 1024)
    const file = writeCast('20261203-120000-large.cast', [
      header,
      `[0.1,"o","${payload}"]`,
      '[0.2,"o","after"]'
    ])
    for (const [label, native] of [
      ['Rust', true],
      ['JS', false]
    ]) {
      useNative(native)
      const { events } = await openAndRead(file, 10)
      check(
        `${label} 2MB 单行事件完整且不串行`,
        events.length === 2 && events[0].data.length === payload.length && events[1].data === 'after',
        `${events.length} / ${events[0] && events[0].data.length}`
      )
    }
  }

  /* 路径逃逸 */
  useNative(true)
  let escapeError = ''
  try {
    await M.openCastLog(path.join(userData, 'outside.cast'))
  } catch (err) {
    escapeError = err instanceof Error ? err.message : String(err)
  }
  check('目录外路径被白名单拒绝', /非法日志路径/.test(escapeError), escapeError)

  /* 句柄上限：第 5 个打开时淘汰最旧 */
  useNative(true)
  process.env.PORTIX_LOG_INDEX_IDLE_MS = '60000'
  M.closeAllCastLogs()
  const files = []
  for (let i = 0; i < 5; i += 1) {
    files.push(writeCast(`20261203-12000${i}-h${i}.cast`, [header, `[0.${i + 1},"o","${i}"]`]))
  }
  const opened = []
  for (const file of files) opened.push(await M.openCastLog(file))
  check('句柄上限 4 生效', M.openCastLogCount() === 4, String(M.openCastLogCount()))
  let oldestError = ''
  try {
    await M.readCastLog({ handleId: opened[0].handleId, start: 0, limit: 1 })
  } catch (err) {
    oldestError = err instanceof Error ? err.message : String(err)
  }
  check('超限时最旧句柄被关闭', /已关闭/.test(oldestError), oldestError)
  const newest = await M.readCastLog({ handleId: opened[4].handleId, start: 0, limit: 1 })
  check('最新句柄仍可读', newest.events.length === 1 && newest.events[0].data === '4')

  /* 空闲回收 */
  process.env.PORTIX_LOG_INDEX_IDLE_MS = '40'
  const idleSession = await M.openCastLog(files[4])
  await sleep(160)
  check('空闲超时后句柄自动释放', M.openCastLogCount() === 3, String(M.openCastLogCount()))
  let idleError = ''
  try {
    await M.readCastLog({ handleId: idleSession.handleId, start: 0, limit: 1 })
  } catch (err) {
    idleError = err instanceof Error ? err.message : String(err)
  }
  check('空闲释放后读取明确报错', /已关闭/.test(idleError), idleError)
  M.closeAllCastLogs()
  check('closeAll 清空全部句柄', M.openCastLogCount() === 0)

  /* 并发打开：不能在 await 前各自通过限额检查而突破上限 */
  process.env.PORTIX_LOG_INDEX_IDLE_MS = '60000'
  const concurrentFiles = []
  for (let i = 0; i < 8; i += 1) {
    concurrentFiles.push(
      writeCast(`20261203-120010-c${i}.cast`, [header, `[0.${i + 1},"o","c${i}"]`])
    )
  }
  const concurrent = await Promise.all(concurrentFiles.map((file) => M.openCastLog(file)))
  check('并发打开 8 个日志仍不超过上限 4', M.openCastLogCount() === 4, String(M.openCastLogCount()))
  check(
    '并发打开均返回独立句柄',
    new Set(concurrent.map((session) => session.handleId)).size === 8,
    String(new Set(concurrent.map((session) => session.handleId)).size)
  )
  M.closeAllCastLogs()

  /* 回退模式一致性：同一文件 Rust / JS 全量 hash 相同 */
  useNative(true)
  const nativeAll = await openAndRead(normalFile, 3)
  useNative(false)
  const jsAll = await openAndRead(normalFile, 3)
  check(
    'Rust / JS 全量事件 JSON 完全相同',
    JSON.stringify(stripIndex(nativeAll.events)) === JSON.stringify(stripIndex(jsAll.events))
  )

  /*
   * 变异测试入口：强制 PORTIX_NATIVE=0 打开文件，却断言必须走 Rust。
   * 正常门禁用不到它；`scripts/bench/selftest.cjs` 用它确认原生路由断言
   * 在回退时真的会红，而不是「静默走 JS 也算通过」。
   */
  if (process.argv.includes('--expect-native')) {
    process.env.PORTIX_NATIVE = '0'
    M.resetNativeForTests()
    const session = await M.openCastLog(normalFile)
    check('变异：PORTIX_NATIVE=0 时原生路由断言必须变红', session.meta.engine === 'rust', session.meta.engine)
    M.closeCastLog(session.handleId)
  }

  delete process.env.PORTIX_LOG_INDEX_IDLE_MS
  try {
    fs.rmSync(userData, { recursive: true, force: true })
    fs.rmSync(bundle, { force: true })
    fs.rmSync(stub, { force: true })
  } catch {
    /* ignore */
  }

  if (process.argv.includes('--json')) {
    console.log(JSON.stringify({ pass, fail, fails }))
  } else {
    console.log(`通过 ${pass}  失败 ${fail}`)
    fails.slice(0, 20).forEach((item) => console.log('  x ' + item))
  }
  process.exit(fail ? 1 : 0)
}

process.on('uncaughtException', (err) => {
  console.log('未捕获异常: ' + (err && err.stack))
  process.exit(2)
})
main().catch((err) => {
  console.log('测试中断: ' + (err && err.stack))
  process.exit(2)
})
