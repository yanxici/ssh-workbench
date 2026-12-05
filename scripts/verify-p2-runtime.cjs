/* eslint-disable */
/**
 * verify-p2-runtime.cjs —— 第五批 P2 的回归门禁（bundle + 桩，不需要 Electron）。
 *
 * 覆盖五条修复，每条都要求「修复没落地时必须变红」：
 *   1. sessionStore 的 session.open / openShell reject 必须落到 error 状态并弹错误提示
 *      （旧实现只写 .then 不写 .catch，preload 的裸 ipcRenderer.invoke 一旦 reject
 *        就漏成 unhandledrejection，界面永远停在 connecting）
 *   2. tftpStore.applyLog 的 state 拉取必须 300ms 尾沿聚合（旧实现每条日志一次 IPC）
 *   3. firmwareStore.togglePanel 关闭面板必须停掉「等待上线」轮询（旧实现最长空跑 5 分钟）
 *   4. settingsStore.load/update 必须重染已存在终端的可视屏（旧实现只重编译规则）
 *   5. errorReporter 的去重表必须严格有界（旧实现 200+ 新键在 10s 内涌入会持续增长）
 *
 * 第 5 条的表是模块私有 Map，外部无法观测，只能做源码形状断言，注释里已写明；
 * 其余四条都是真实行为断言。
 */

const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT_FILE = path.join(ROOT, '.tsc-verify', 'p2-runtime.cjs')

let pass = 0
let fail = 0

/*
 * Node 15+ 默认把 unhandledrejection 变成进程崩溃。这里显式兜住并计数：
 * sessionStore 的 .catch 一旦被删掉，脚本要能稳定跑到收尾、用断言红出来，
 * 而不是整个进程 FATAL 退出（那样就分不清是「断言失败」还是「脚本自己崩了」）。
 */
let unhandled = 0
process.on('unhandledRejection', () => {
  unhandled += 1
})

function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    console.log('  PASS  ' + name)
  } else {
    fail += 1
    console.log('  FAIL  ' + name + (detail ? '  -> ' + detail : ''))
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* 把渲染层 store 打成一份 CJS：多个入口必须打进同一个 bundle，
  否则 sessionStore 与 toastStore 会各持一份 useState，断言全错。 */
const ENTRY = [
  "export { useSessionStore, terminalRegistry } from './src/renderer/src/stores/sessionStore'",
  "export { useSettingsStore } from './src/renderer/src/stores/settingsStore'",
  "export { useTftpStore } from './src/renderer/src/stores/tftpStore'",
  "export { useFirmwareStore } from './src/renderer/src/stores/firmwareStore'",
  "export { useToastStore } from './src/renderer/src/stores/toastStore'",
  "export { reportRenderError } from './src/renderer/src/lib/errorReporter'"
].join('\n')

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true })
esbuild.buildSync({
  stdin: { contents: ENTRY, resolveDir: ROOT, loader: 'ts' },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: OUT_FILE,
  alias: {
    '@': path.join(ROOT, 'src/renderer/src'),
    '@shared': path.join(ROOT, 'src/shared')
  },
  logLevel: 'error'
})

const counters = { tftpState: 0, probe: 0, errReport: 0 }
let settingsSnapshot = null

globalThis.document = {
  documentElement: {
    classList: { toggle: () => {} },
    style: { setProperty: () => {} }
  }
}

globalThis.window = {
  matchMedia: () => ({ matches: false, addEventListener: () => {} }),
  addEventListener: () => {},
  api: {
    settings: {
      get: async () => ({ ok: true, data: settingsSnapshot }),
      set: async (patch) => {
        settingsSnapshot = Object.assign({}, settingsSnapshot, patch)
        return { ok: true, data: settingsSnapshot }
      }
    },
    session: {
      /* 裸 ipcRenderer.invoke 的语义：reject，而不是返回 { ok:false } */
      open: () => Promise.reject(new Error('boom-open')),
      openShell: () => Promise.reject(new Error('boom-shell')),
      reconnectCancel: async () => ({ ok: true, data: null })
    },
    tftp: {
      state: async () => {
        counters.tftpState += 1
        return { ok: true, data: null }
      },
      start: async () => ({ ok: true, data: true }),
      stop: async () => ({ ok: true, data: null })
    },
    firmware: {
      probe: async () => {
        counters.probe += 1
        return { ok: true, data: { reachable: false } }
      }
    },
    errors: {
      report: async () => {
        counters.errReport += 1
        return { ok: true, data: null }
      }
    }
  }
}

delete require.cache[require.resolve(OUT_FILE)]
const stores = require(OUT_FILE)
const useSessionStore = stores.useSessionStore
const terminalRegistry = stores.terminalRegistry
const useSettingsStore = stores.useSettingsStore
const useTftpStore = stores.useTftpStore
const useFirmwareStore = stores.useFirmwareStore
const useToastStore = stores.useToastStore
const reportRenderError = stores.reportRenderError

function errorToasts() {
  return useToastStore.getState().toasts.filter((t) => t.kind === 'error')
}

function resetSessions(list) {
  useSessionStore.setState({ sessions: list, activeId: list.length > 0 ? list[list.length - 1].id : null })
}

const SSH_CONN = { id: 'c1', name: 'C1', host: '10.0.0.1', username: 'root', kind: 'ssh', port: 22 }

function sshSession(id, status) {
  return {
    id, connectionId: 'c1', connectionName: 'C1', host: '10.0.0.1', username: 'root',
    kind: 'ssh', target: 'root@10.0.0.1', title: 'C1', status,
    cols: 80, rows: 24, createdAt: Date.now()
  }
}

/* ------------------------------------------------------------------ *
 *  1. session.open / reconnect / openShell 的 reject 必须被兜住
 * ------------------------------------------------------------------ */

async function checkSessionRejections() {
  console.log('[1] sessionStore：IPC reject 不再漏成 unhandledrejection')

  useToastStore.setState({ toasts: [] })
  resetSessions([])
  const openId = useSessionStore.getState().open(SSH_CONN)
  await sleep(60)
  let opened = useSessionStore.getState().sessions.find((s) => s.id === openId)
  check('open：连接失败后状态变为 error', !!opened && opened.status === 'error', JSON.stringify(opened && opened.status))
  check('open：失败原因写进 session.error', !!opened && opened.error === 'boom-open', JSON.stringify(opened && opened.error))
  check('open：弹出了 error 级别的提示', errorToasts().length >= 1, 'error toasts=' + errorToasts().length)

  /* reconnect 对 connecting/connected 会直接 return，必须先造一条已断开的会话 */
  useToastStore.setState({ toasts: [] })
  resetSessions([sshSession('r1', 'error')])
  useSessionStore.getState().reconnect('r1')
  await sleep(60)
  const reconnected = useSessionStore.getState().sessions.find((s) => s.id === 'r1')
  check('reconnect：重连被拒后状态回到 error', !!reconnected && reconnected.status === 'error', JSON.stringify(reconnected && reconnected.status))
  check('reconnect：失败原因已更新', !!reconnected && reconnected.error === 'boom-open', JSON.stringify(reconnected && reconnected.error))
  check('reconnect：弹出了 error 级别的提示', errorToasts().length >= 1, 'error toasts=' + errorToasts().length)

  /* openShell 要求主机会话是 connected 的 ssh 会话 */
  useToastStore.setState({ toasts: [] })
  resetSessions([sshSession('h1', 'connected')])
  const shellId = useSessionStore.getState().openTerminal('h1')
  await sleep(60)
  const shell = useSessionStore.getState().sessions.find((s) => s.id === shellId)
  check('openShell：新终端失败后状态为 error', !!shell && shell.status === 'error', JSON.stringify(shell && shell.status))
  check('openShell：失败原因已写入', !!shell && shell.error === 'boom-shell', JSON.stringify(shell && shell.error))
  check('openShell：弹出了 error 级别的提示', errorToasts().length >= 1, 'error toasts=' + errorToasts().length)
  check('全程没有漏出 unhandledrejection（旧实现必然漏）', unhandled === 0, 'unhandled=' + unhandled)
}

/* ------------------------------------------------------------------ *
 *  2. tftpStore：日志风暴下的 state 拉取必须聚合
 * ------------------------------------------------------------------ */

async function checkTftpRefreshAggregation() {
  console.log('[2] tftpStore：applyLog 的 state 拉取走 300ms 尾沿')
  useTftpStore.setState({ logs: [], server: null, busy: false, lastSessionId: null })
  counters.tftpState = 0
  for (let i = 0; i < 5; i += 1) {
    useTftpStore.getState().applyLog({ level: 'debug', message: 'chunk ' + i, at: Date.now() })
  }
  check('同步阶段一次都不拉 state（旧实现是 5 次）', counters.tftpState === 0, 'calls=' + counters.tftpState)
  check('日志本身没丢', useTftpStore.getState().logs.length === 5, 'logs=' + useTftpStore.getState().logs.length)
  await sleep(400)
  check('400ms 后恰好拉一次', counters.tftpState === 1, 'calls=' + counters.tftpState)
  for (let i = 0; i < 3; i += 1) {
    useTftpStore.getState().applyLog({ level: 'debug', message: 'later ' + i, at: Date.now() })
  }
  await sleep(400)
  check('第二波日志同样只多拉一次（尾沿而不是首沿）', counters.tftpState === 2, 'calls=' + counters.tftpState)
}

/* ------------------------------------------------------------------ *
 *  3. firmwareStore：关面板必须停掉「等待上线」轮询
 * ------------------------------------------------------------------ */

async function checkFirmwareWaitTimerStops() {
  console.log('[3] firmwareStore：关闭面板停掉等待上线轮询')
  resetSessions([sshSession('s1', 'connected')])
  useFirmwareStore.setState({ panelOpen: false, sessionId: 's1', waitPort: 22, wait: { waiting: false, online: false, attempts: 0 } })
  counters.probe = 0

  useFirmwareStore.getState().togglePanel()
  check('打开面板后沿用已选会话', useFirmwareStore.getState().sessionId === 's1', JSON.stringify(useFirmwareStore.getState().sessionId))

  await useFirmwareStore.getState().startWaitOnline()
  await sleep(120)
  check('开始等待后 waiting 为真', useFirmwareStore.getState().wait.waiting === true)
  const probesBefore = counters.probe
  check('开头至少打过一次探针', probesBefore >= 1, 'probes=' + probesBefore)

  useFirmwareStore.getState().togglePanel()
  check('关闭面板后面板状态为关', useFirmwareStore.getState().panelOpen === false)
  check('关闭面板后 waiting 立刻为假（旧实现仍为真）', useFirmwareStore.getState().wait.waiting === false)

  await sleep(3500)
  check('1 个轮询周期内不再打探针（旧实现会多打一次）', counters.probe === probesBefore, 'before=' + probesBefore + ' after=' + counters.probe)
}

/* ------------------------------------------------------------------ *
 *  4. settingsStore：改设置后已存在终端的可视屏要被重染
 * ------------------------------------------------------------------ */

function makeFakeTerm(lineText, lineCount) {
  const term = {
    markerCalls: 0,
    decoCalls: 0,
    rows: 24,
    cols: 80,
    buffer: {
      active: {
        viewportY: 0,
        baseY: 0,
        cursorY: Math.max(0, lineCount - 1),
        length: lineCount,
        getLine: () => ({ translateToString: () => lineText })
      }
    },
    registerMarker() {
      term.markerCalls += 1
      return { dispose: () => {} }
    },
    registerDecoration() {
      term.decoCalls += 1
      return { dispose: () => {} }
    }
  }
  return term
}

function baseSettings(overrides) {
  return Object.assign(
    {
      theme: 'light',
      colorTheme: 'vscode',
      language: 'zh-CN',
      terminal: {},
      commandPanelPosition: 'right',
      uiDensity: 'compact',
      latencyProbe: true,
      downloadDir: '',
      autoLog: true,
      logPlainText: true,
      logTimestamp: true,
      dangerPatterns: [],
      strictHostKey: true,
      experimental: { tokens: {}, terminalRenderer: 'dom', motion: true },
      connectionGroupCollapsed: {}
    },
    overrides
  )
}

async function checkHighlightRepaint() {
  console.log('[4] settingsStore：改高亮设置后重染可视屏')
  const term = makeFakeTerm('ERROR boom', 40)
  terminalRegistry.set('p2-term', { term, fit: {}, search: {} })
  settingsSnapshot = baseSettings({
    outputHighlight: { enabled: true, rules: [{ id: 'r1', name: 'r1', pattern: 'ERROR', flags: '', enabled: true }] }
  })

  /* 必须带一条能命中 'ERROR boom' 的规则：规则清空时 repaint 本来就一个 marker 都不建，
     那样断言恒 0 次、反映不出「有没有调用 repaint」这件事 */
  const errorRule = { id: 'r1', name: 'r1', pattern: 'ERROR', flags: '', enabled: true }
  await useSettingsStore.getState().update({
    outputHighlight: { enabled: true, rules: [Object.assign({}, errorRule)] }
  })
  check('update 后终端可视屏被重染（旧实现 marker 调用数为 0）', term.markerCalls > 0, 'markers=' + term.markerCalls)
  check('重染时确实注册了装饰（不是只建 marker）', term.decoCalls > 0, 'decos=' + term.decoCalls)

  const beforeLoad = term.markerCalls
  await useSettingsStore.getState().load()
  check('load 后同样重染', term.markerCalls > beforeLoad, 'before=' + beforeLoad + ' after=' + term.markerCalls)

  terminalRegistry.delete('p2-term')
}

/* ------------------------------------------------------------------ *
 *  5. errorReporter：去重表严格有界（用 LRU 淘汰的真实行为判定）
 * ------------------------------------------------------------------ */

async function checkErrorReporterBounded() {
  console.log('[5] errorReporter：去重表严格有界')
  counters.errReport = 0
  /*
   * 去重键 = source|title|detail，detail 默认取 error.stack —— 而 stack 里带调用行号，
   * 不同行上 new Error(...) 会算出不同的键，根本测不到「同一个异常」。
   * 这里把 stack 固定成常量，用 componentStack 造出互不相同的键。
   */
  const fixedStack = () => {
    const e = new Error('p2')
    e.stack = 'P2-STACK'
    return e
  }

  /* 250 个互不相同的异常：新实现每个都上报，同时把最早的键挤出表 */
  for (let i = 0; i < 250; i += 1) {
    reportRenderError(fixedStack(), '#' + i)
  }
  await sleep(120)
  check('250 个不同异常全部上报', counters.errReport === 250, 'reports=' + counters.errReport)

  /* 关键区分度：最早的键若已被淘汰，它会被再次上报；旧实现（只清过期键）仍压着它 */
  const before = counters.errReport
  reportRenderError(fixedStack(), '#0')
  await sleep(120)
  check(
    '超过上限后最旧的键被淘汰，同一异常可再次上报（旧实现会静默吞掉）',
    counters.errReport === before + 1,
    'before=' + before + ' after=' + counters.errReport
  )

  /* 节流仍在：紧接着重复同一个键不得再报 */
  const mid = counters.errReport
  reportRenderError(fixedStack(), '#0')
  await sleep(120)
  check('10s 内的同一异常仍然被节流', counters.errReport === mid, 'before=' + mid + ' after=' + counters.errReport)
}

async function main() {
  console.log('verify-p2-runtime：第五批 P2 行为回归')
  await checkSessionRejections()
  await checkTftpRefreshAggregation()
  await checkFirmwareWaitTimerStops()
  await checkHighlightRepaint()
  await checkErrorReporterBounded()

  console.log('')
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败')
  console.log('')
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('FATAL', err)
  process.exit(1)
})
