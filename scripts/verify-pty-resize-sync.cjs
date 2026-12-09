/**
 * PTY 尺寸同步竞态回归测试（对应「自动换行后打字回行首覆盖提示符」bug）。
 *
 * 覆盖四条会导致「本地 xterm 尺寸 ≠ 远端 PTY 尺寸」的真实竞态：
 *   1. open() 读连接/凭据/配置期间（sessions 尚未登记）到达的 resize 不能被静默丢弃；
 *   2. openShell() 在 client.shell() 异步往返（如 120ms RTT）期间到达的 resize，
 *      待 shell 通道就绪后必须立即补发 setWindow；
 *   3. open() 在 phase=shell 协商期间到达的 resize，同样必须在 shell 就绪后同步；
 *   4. 断线自动重连等待期间发生 resize，重连后远端 PTY 必须拿到最新尺寸而非断线前旧值；
 *   5. TerminalView 在 connected 就绪、字体就绪与 doFit 零高保护上的契约守卫。
 *
 * 用法：node scripts/verify-pty-resize-sync.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const { Server } = require('ssh2')
const { ed25519HostKey } = require('./lib/testkeys.cjs')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
const OUT_BASE = path.join(ROOT, '.tsc-verify')
fs.mkdirSync(OUT_BASE, { recursive: true })
const workDir = fs.mkdtempSync(path.join(OUT_BASE, 'pty-resize-'))
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-pty-resize-'))
process.env.SW_TEST_USERDATA = userData

const stub = path.join(workDir, 'electron-stub.cjs')
fs.writeFileSync(
  stub,
  `module.exports = {
  app: {
    getPath: () => process.env.SW_TEST_USERDATA,
    getVersion: () => '0.0.0-test',
    getName: () => 'ssh-workbench-test',
    isPackaged: false
  },
  safeStorage: { isEncryptionAvailable: () => false, encryptString: (s) => Buffer.from(s), decryptString: (b) => b.toString() }
}`
)

const bundle = path.join(workDir, 'bundle.cjs')
esbuild.buildSync({
  stdin: {
    contents: `
      export { sessionManager } from './src/main/ssh/sessionManager'
      export * from './src/main/store/repository'
      export { updateSettings } from './src/main/app/settingsService'
    `,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  external: ['ssh2'],
  logLevel: 'error',
  alias: {
    electron: stub,
    '@shared': path.join(ROOT, 'src/shared')
  }
})

const M = require(bundle)
const sm = M.sessionManager

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  PASS  ${name}`)
  } else {
    fail++
    fails.push(`${name}${detail ? ' -> ' + detail : ''}`)
    console.log(`  FAIL  ${name}${detail ? ' -> ' + detail : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, ms = 5000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return true
    await sleep(15)
  }
  return fn()
}

/* ---------- 事件采集 ---------- */
const status = new Map()
const phases = new Map()
sm.setHandlers({
  onData: () => {},
  onStatus: (id, s, _e, phase) => {
    status.set(id, s)
    phases.set(id, phase)
  },
  onLatency: () => {}
})

/* ---------- 测试 SSH 服务器：记录每条 shell 通道的 pty 与 window-change ---------- */
const liveConns = new Set()
/** 每个打开的 shell 通道记录：{ initial: {cols,rows}, changes: [{cols,rows}], current: {cols,rows} } */
const channels = []
let shellDelayMs = 0

const hostKey = ed25519HostKey()
const server = new Server({ hostKeys: [hostKey] }, (client) => {
  liveConns.add(client)
  client.on('close', () => liveConns.delete(client))
  client.on('error', () => {})
  client.on('authentication', (ctx) => {
    if (ctx.method === 'password' && ctx.username === 'u' && ctx.password === 'p') ctx.accept()
    else ctx.reject(['password'])
  })
  client.on('session', (accept) => {
    const session = accept()
    const entry = { initial: null, changes: [], current: null }
    channels.push(entry)
    session.on('pty', (a, _r, info) => {
      entry.initial = { cols: info.cols, rows: info.rows }
      entry.current = { cols: info.cols, rows: info.rows }
      if (a) a()
    })
    session.on('window-change', (a, _r, info) => {
      entry.changes.push({ cols: info.cols, rows: info.rows })
      entry.current = { cols: info.cols, rows: info.rows }
      if (a) a()
    })
    session.on('shell', (a) => {
      const reply = () => {
        const s = a()
        s.write('READY\r\n')
        s.on('data', () => {})
      }
      if (shellDelayMs > 0) setTimeout(reply, shellDelayMs)
      else reply()
    })
  })
})

const uid = () => Math.random().toString(36).slice(2)

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port

  await M.updateSettings({
    latencyProbe: false,
    autoLog: false,
    strictHostKey: false,
    autoReconnect: false
  })
  const conn = await M.saveConnection({
    name: 'resize-lab',
    host: '127.0.0.1',
    port,
    username: 'u',
    authType: 'password',
    password: 'p',
    group: '默认',
    tags: []
  })

  /* 1. open() 读配置/凭据期间（opening 态）到达的 resize 不能丢失 */
  channels.length = 0
  shellDelayMs = 0
  const s1 = uid()
  const p1 = sm.open(s1, conn.id, 80, 24)
  // 紧接着同步发送 resize：此时 open() 正在 await getConnection/getSecret/getSettings
  sm.resize(s1, 78, 28)
  await p1
  await sleep(80)
  const ch1 = channels[channels.length - 1]
  check(
    'Case 1: open() 读配置期间的 resize(78x28) 生效到远端 PTY',
    ch1?.current?.cols === 78 && ch1?.current?.rows === 28,
    `actual=${JSON.stringify(ch1)}`
  )

  /* 2. openShell() 在 client.shell() 往返延迟期间到达的 resize 必须补发 setWindow */
  shellDelayMs = 120
  const s2 = uid()
  const beforeLen2 = channels.length
  const p2 = sm.openShell(s2, conn.id, s1, 85, 28)
  // 20ms 时 client.shell({ cols: 85, rows: 28 }) 已在途、SshTransport.shell 仍为 undefined
  await sleep(20)
  sm.resize(s2, 78, 28)
  await p2
  await waitFor(() => {
    const ch = channels[beforeLen2]
    return ch?.current?.cols === 78 && ch?.current?.rows === 28
  }, 800)
  const ch2 = channels[beforeLen2]
  check(
    'Case 2: openShell() 握手在途期间的 resize(78x28) 补发到远端 PTY',
    ch2?.current?.cols === 78 && ch2?.current?.rows === 28,
    `actual=${JSON.stringify(ch2)}`
  )

  /* 3. open() 在 phase=shell 协商在途期间到达的 resize 必须补发 setWindow */
  shellDelayMs = 120
  const s3 = uid()
  const beforeLen3 = channels.length
  const p3 = sm.open(s3, conn.id, 80, 24)
  const reachedShell = await waitFor(() => phases.get(s3) === 'shell', 2000)
  sm.resize(s3, 78, 28)
  await p3
  await waitFor(() => {
    const ch = channels[beforeLen3]
    return ch?.current?.cols === 78 && ch?.current?.rows === 28
  }, 800)
  const ch3 = channels[beforeLen3]
  check(
    'Case 3: open() shell 协商在途期间的 resize(78x28) 补发到远端 PTY',
    reachedShell && ch3?.current?.cols === 78 && ch3?.current?.rows === 28,
    `reachedShell=${reachedShell} actual=${JSON.stringify(ch3)}`
  )

  sm.close(s1)
  sm.close(s2)
  sm.close(s3)
  await waitFor(() => liveConns.size === 0, 2000)

  /* 4. 断线自动重连等待期间发生 resize，重连后远端 PTY 必须拿到新尺寸 */
  await M.updateSettings({ autoReconnect: true, autoReconnectMax: 3 })
  shellDelayMs = 0
  const s4 = uid()
  await sm.open(s4, conn.id, 85, 28)
  check('Case 4 前置：s4 已连接', status.get(s4) === 'connected')
  const beforeReconnectLen = channels.length
  for (const c of liveConns) c.end()
  const reconnecting = await waitFor(() => sm.isReconnecting(s4), 2000)
  // 断线等待重连期间窗口缩为 78x28
  sm.resize(s4, 78, 28)
  const restored = await waitFor(
    () => channels.length > beforeReconnectLen && status.get(s4) === 'connected',
    4000
  )
  await sleep(80)
  const ch4 = channels[channels.length - 1]
  check(
    'Case 4: 断线重连期间 resize(78x28) 生效到重连后的远端 PTY',
    reconnecting && restored && ch4?.current?.cols === 78 && ch4?.current?.rows === 28,
    `reconnecting=${reconnecting} restored=${restored} actual=${JSON.stringify(ch4)}`
  )

  sm.close(s4)
  await waitFor(() => liveConns.size === 0, 2000)

  /* 5. 渲染层 TerminalView 契约检查：connected 同步、零高保护、字体就绪重算 */
  const tvSrc = readModuleSource(
    ROOT,
    'src/renderer/src/components/terminal/TerminalView.tsx'
  )
  check(
    'Case 5a: TerminalView 在 session.status 变为 connected 时补调 fitAndSyncSize',
    /sessionStatus\s*!==\s*'connected'/.test(tvSrc) && /fitAndSyncSize\(sessionId\)/.test(tvSrc)
  )
  check(
    'Case 5b: TerminalView doFit 同时校验 clientWidth === 0 与 clientHeight === 0',
    /clientWidth\s*===\s*0\s*\|\|\s*containerRef\.current\.clientHeight\s*===\s*0/.test(tvSrc)
  )
  check(
    'Case 5c: TerminalView 监听 document.fonts.ready 后补排 fit',
    /document\.fonts\?\.ready/.test(tvSrc)
  )

  server.close()
  fs.rmSync(workDir, { recursive: true, force: true })
  fs.rmSync(userData, { recursive: true, force: true })

  console.log(`\n通过 ${pass}  失败 ${fail}`)
  if (fails.length > 0) {
    for (const f of fails) console.log('  ✗ ' + f)
  }
  process.exit(fail ? 1 : 0)
}

main().catch((e) => {
  console.error('FATAL:', e)
  try {
    server.close()
  } catch {}
  try {
    fs.rmSync(workDir, { recursive: true, force: true })
    fs.rmSync(userData, { recursive: true, force: true })
  } catch {}
  process.exit(2)
})
