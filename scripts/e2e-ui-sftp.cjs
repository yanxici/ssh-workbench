#!/usr/bin/env node
/**
 * 真实 UI 级 E2E 回归（文件管理链路）—— 不是「调 IPC 看看返回 ok」那种假测试。
 *
 * 做法：自带一个真 SSH/SFTP 服务器（scripts/lab-sftp-server.cjs）→ 启动真实 Electron 应用
 * → 通过 CDP 点真实按钮/右键菜单/弹窗输入 → 断言「远端磁盘 / 本地磁盘 / md5」。
 * 任何一步点不动、断言不过，直接 FAIL 并带出当时的 DOM 与 toast。
 *
 * 覆盖：新建目录 / 进入目录 / 上传文件 / 上传文件夹（保留目录名）/ 双击编辑远端文件并保存
 *      / 右键下载文件 / 右键下载目录 / 下载到默认目录 / 重命名 / 删除 / 刷新
 *
 * 用法：
 *   node scripts/e2e-ui-sftp.cjs              # 功能回归
 *   node scripts/e2e-ui-sftp.cjs --stress     # 追加压测：320 个文件 + 2 个大文件，全量 md5 校验
 *   node scripts/e2e-ui-sftp.cjs --keep       # 跑完不杀应用（排查用）
 *   $env:E2E_EDITOR_20MB='1'; node scripts/e2e-ui-sftp.cjs
 *                                             # 追加 20MB 日志编辑器性能回归
 */
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const net = require('node:net')
const { ANTI_OCCLUSION_ARGS } = require('./lib/cdp-ready.cjs')

const ROOT_DIR = path.resolve(__dirname, '..')
const TMP = process.env.TEMP || '.'
const APP_PORT = Number(process.env.E2E_APP_PORT || 9357)
const MAIN_PORT = Number(process.env.E2E_MAIN_PORT || 9358)
const SFTP_PORT = Number(process.env.E2E_SFTP_PORT || 2299)

const LAB_ROOT = path.join(TMP, 'e2e-sftp-root')
const LOCAL_SRC = path.join(TMP, 'e2e-local-src')
const DL_DIR = path.join(TMP, 'e2e-dl')
const USERDATA = path.join(TMP, 'e2e-userdata')

const STRESS = process.argv.includes('--stress')
const KEEP = process.argv.includes('--keep')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const results = []
function log(...a) {
  console.log(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' '))
}
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —  ' + detail : ''}`)
  return !!ok
}
const md5 = (f) => crypto.createHash('md5').update(fs.readFileSync(f)).digest('hex')
function md5Local(p) {
  try {
    return md5(p)
  } catch {
    return null
  }
}
function treeFiles(dir, base = dir, out = {}) {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    const rel = path.relative(base, full).split(path.sep).join('/')
    if (e.isSymbolicLink()) continue
    if (e.isDirectory()) {
      out[rel + '/'] = 'dir'
      treeFiles(full, base, out)
    }
    else out[rel] = md5(full)
  }
  return out
}
/** 只取文件项（去掉空目录的 dir 标记），用于 md5 多重集比对 */
function fileOnly(map) {
  const out = {}
  for (const [k, v] of Object.entries(map)) if (v !== 'dir') out[k] = v
  return out
}

async function waitFor(fn, timeoutMs, stepMs = 250) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await fn()) return true
    await sleep(stepMs)
  }
  return false
}

/* ---------------- CDP ---------------- */
/*
 * Node 22+ 自带全局 WebSocket；CI 上如果跑 Node 20 就没有，用 ws 兜底。
 */
const WEB_SOCKET_IMPL = (() => {
  if (typeof WebSocket === 'function') return WebSocket
  try {
    return require('ws')
  } catch {
    throw new Error('当前 Node 既没有全局 WebSocket，也没装 ws：请用 Node 22+ 或 npm i -D ws')
  }
})()
async function attach(port, want) {
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const t = list.find((x) => x.webSocketDebuggerUrl && (want === 'main' ? true : x.type === 'page'))
  if (!t) throw new Error(`${want}: ${port} 无可用 target`)
  const ws = new WEB_SOCKET_IMPL(t.webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.addEventListener('open', res)
    ws.addEventListener('error', rej)
  })
  let id = 0
  const pending = new Map()
  const events = []
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id)
      pending.delete(m.id)
      m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result)
      return
    }
    if (m.method) events.push(m)
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const i = ++id
      pending.set(i, { resolve, reject })
      ws.send(JSON.stringify({ id: i, method, params }))
    })
  const evalJs = async (expression, api = false) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      includeCommandLineAPI: api
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails))
    }
    return r.result.value
  }
  return { ws, send, evalJs, events, close: () => ws.close() }
}

const PAGE_SDK = require('../tests/unit/fixtures/sftp/pageSdk.cjs')
const fileActions = require('../tests/unit/fixtures/sftp/fileActions.cjs')
const largeTransfers = require('../tests/unit/fixtures/sftp/largeTransfers.cjs')
const { backupPreserved } = require('./verify-files-refresh.cjs')

/* ---------------- 主流程 ---------------- */
async function main() {
  const started = Date.now()
  const children = []
  let bigLogLines = 0
  let bigLogNeedle = ''
  const killTree = (child) => {
    if (!child || child.killed) return
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      } else {
        child.kill('SIGKILL')
      }
    } catch {}
  }
  const cleanup = () => {
    if (KEEP) return
    for (const c of children) killTree(c)
  }
  process.on('exit', cleanup)
  process.on('uncaughtException', (e) => {
    console.error('[e2e] 异常', e)
    cleanup()
    process.exit(1)
  })

  /* 1. 准备目录 */
  for (const d of [LAB_ROOT, LOCAL_SRC, DL_DIR, USERDATA]) fs.rmSync(d, { recursive: true, force: true })
  fs.mkdirSync(LAB_ROOT, { recursive: true })
  fs.mkdirSync(LOCAL_SRC, { recursive: true })
  fs.mkdirSync(DL_DIR, { recursive: true })
  fs.mkdirSync(USERDATA, { recursive: true })
  if (process.env.E2E_EDITOR_20MB === '1') {
    /*
     * 可选的真实 20MB 性能回归：直接写进 lab SFTP 根目录，避免测试上传耗时。
     * 普通 E2E 不生成，防止每次门禁都多读 20MB。
     */
    fs.mkdirSync(path.join(LAB_ROOT, 'e2e'), { recursive: true })
    const lines = []
    let bytes = 0
    let i = 0
    while (bytes < 20 * 1024 * 1024) {
      const line =
        `2026-12-02T12:34:56.${String(i % 1000).padStart(3, '0')}Z ` +
        `${i % 500 === 0 ? 'ERROR' : 'INFO'} request=${i} ` +
        `payload=${'x'.repeat(48)}\n`
      lines.push(line)
      bytes += line.length
      i++
    }
    fs.writeFileSync(path.join(LAB_ROOT, 'e2e', 'big.log'), lines.join(''))
    // 文件每行都以 \n 结尾，CodeMirror 末尾会多出一个空行
    bigLogLines = lines.length + 1
    bigLogNeedle = `request=${i - 1}`
  }

  const srcFile = path.join(LOCAL_SRC, 'one.txt')
  fs.writeFileSync(srcFile, 'e2e payload v1\n' + 'x'.repeat(200) + '\n')
  const srcFolder = path.join(LOCAL_SRC, 'folderA')
  fs.mkdirSync(path.join(srcFolder, 'nested'), { recursive: true })
  fs.writeFileSync(path.join(srcFolder, 'a.txt'), 'folder a\n')
  fs.writeFileSync(path.join(srcFolder, 'nested', 'deep.bin'), crypto.randomBytes(64 * 1024))
  /* 空目录（含两层空）与 junction：真实项目里到处都是，历史上一个丢、一个变 0 字节假文件 */
  fs.mkdirSync(path.join(srcFolder, 'emptySub', 'emptyLeaf'), { recursive: true })
  const srcFolderB = path.join(LOCAL_SRC, 'folderB')
  fs.mkdirSync(path.join(srcFolderB, 'onlyEmpty', 'leaf'), { recursive: true })
  fs.writeFileSync(path.join(srcFolderB, 'b.txt'), 'folder b\n')
  let junctionMade = false
  if (process.platform === 'win32') {
    try {
      fs.symlinkSync(srcFolder, path.join(srcFolder, 'junctionLoop'), 'junction')
      junctionMade = true
    } catch {
      /* 无权限创建 junction 就跳过这部分断言 */
    }
  }

  /* 2. 起 SFTP 服务器 */
  const sftp = spawn(process.execPath, [path.join(ROOT_DIR, 'scripts', 'lab-sftp-server.cjs')], {
    env: { ...process.env, SFTP_ROOT: LAB_ROOT, SFTP_PORT: String(SFTP_PORT), SFTP_USER: 'lab', SFTP_PASS: 'labpass' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  children.push(sftp)
  sftp.stdout.on('data', (d) => process.env.E2E_VERBOSE && process.stdout.write('[sftp] ' + d))
  sftp.stderr.on('data', (d) => process.stderr.write('[sftp:err] ' + d))
  const sftpUp = await waitFor(
    () =>
      new Promise((res) => {
        const s = net.connect(SFTP_PORT, '127.0.0.1')
        s.on('connect', () => (s.end(), res(true)))
        s.on('error', () => res(false))
      }),
    10000,
    200
  )
  if (!sftpUp) throw new Error('SFTP 服务器没起来')

  /* 3. 起应用（E2E_APP 指向打包后的 exe，用来验证「真正要发出去的那个二进制」） */
  const electronPath = process.env.E2E_APP || require('electron')
  /*
   * --disable-gpu / --no-sandbox：CI（GitHub windows runner）里没有可用的 GPU 与
   * 桌面会话细节，默认参数下窗口可能根本起不来；本地行为不变。
   */
  const baseArgs = [
    `--user-data-dir=${USERDATA}`,
    `--remote-debugging-port=${APP_PORT}`,
    `--inspect=${MAIN_PORT}`,
    ...ANTI_OCCLUSION_ARGS,
    '--disable-gpu',
    '--no-sandbox'
  ]
  const appArgs = process.env.E2E_APP ? baseArgs : ['.', ...baseArgs]
  const appEnv = { ...process.env }
  delete appEnv.ELECTRON_RUN_AS_NODE
  const app = spawn(electronPath, appArgs, {
    cwd: ROOT_DIR,
    env: appEnv,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  children.push(app)
  const appLog = []
  app.stdout.on('data', (d) => {
    appLog.push(String(d))
    if (process.env.E2E_VERBOSE) process.stdout.write('[app] ' + d)
  })
  app.stderr.on('data', (d) => appLog.push(String(d)))
  app.on('exit', (code, signal) => appLog.push(`[app exit] code=${code} signal=${signal}
`))

  const pageUp = await waitFor(async () => {
    try {
      const l = await (await fetch(`http://127.0.0.1:${APP_PORT}/json/list`)).json()
      return l.some((x) => x.type === 'page' && x.webSocketDebuggerUrl)
    } catch {
      return false
    }
  }, 60000, 400)
  if (!pageUp) {
    throw new Error(
      "应用 CDP 没起来（60s 内没有 page target）。请确认 out/main/index.js 已构建" +
        "（npm run verify:prepackage 会先 electron-vite build）。" +
        "\n--- app stdout/stderr ---\n" + appLog.join("").slice(-3000)
    )
  }

  const mainCdp = await attach(MAIN_PORT, 'main')
  let page = await attach(APP_PORT, 'page')
  await page.send('Runtime.enable')
  await page.send('Log.enable')

  const jsErrors = []
  const collectErrors = (cdp) => {
    for (const e of cdp.events) {
      if (e.method === 'Runtime.exceptionThrown') {
        jsErrors.push(e.params.exceptionDetails?.exception?.description || 'exception')
      } else if (e.method === 'Log.entryAdded' && e.params.entry.level === 'error') {
        jsErrors.push(e.params.entry.text)
      }
    }
  }

  /* 4. 主进程打补丁：接管系统文件对话框 */
  await mainCdp.evalJs(
    `(() => {
      const electron = (typeof require === 'function' ? require : process.mainModule.require)('electron')
      globalThis.__e2e = { files: [], dirs: [], calls: [] }
      electron.dialog.showOpenDialog = async (a, b) => {
        const opts = (b && b.properties) ? b : (a || {})
        const isDir = Array.isArray(opts.properties) && opts.properties.includes('openDirectory')
        const val = isDir ? globalThis.__e2e.dirs : globalThis.__e2e.files
        globalThis.__e2e.calls.push({ isDir, val: val.slice() })
        if (!val || !val.length) return { canceled: true, filePaths: [] }
        return { canceled: false, filePaths: val.slice() }
      }
      return true
    })()`,
    true
  )

  const setDialog = async (kind, paths) =>
    mainCdp.evalJs(`(globalThis.__e2e.${kind} = ${JSON.stringify(paths)}, true)`, true)
  const dialogCalls = async () => mainCdp.evalJs('globalThis.__e2e.calls.length', true)

  const reload = async () => {
    await page.evalJs('location.reload(), 1')
    await sleep(1500)
    page.close()
    page = await attach(APP_PORT, 'page')
    await page.send('Runtime.enable')
    await page.send('Log.enable')
  }
  const sdk = async () => {
    await page.evalJs(PAGE_SDK)
  }

  /* 5. 建连接 → 重载 → 注入 SDK */
  const conn = await page.evalJs(
    `window.api.conn.save({ name: 'e2e-lab', host: '127.0.0.1', port: ${SFTP_PORT}, username: 'lab', authType: 'password', password: 'labpass', group: 'e2e', tags: [] }).then(r => JSON.stringify(r))`
  )
  check('建连接', /"ok":true/.test(conn), String(conn).slice(0, 120))
  await reload()
  await sdk()
  await sleep(800)

  /* S1 开会话 */
  const opened = await page.evalJs('window.__e2e.openSession()')
  const connUp = await waitFor(() => page.evalJs('window.__e2e.sessionReady()'), 20000)
  check('双击连接开会话', opened === 'ok' && connUp, `openSession=${opened}`)

  /* S2 文件侧栏 */
  await page.evalJs('window.__e2e.openSidebar()')
  const sideUp = await waitFor(() => page.evalJs('window.__e2e.sidebarOpen()'), 15000)
  check('打开文件侧栏', sideUp, '')

  const dirNow = async () => page.evalJs('window.__e2e.currentDir()')
  const remoteExists = (p) => fs.existsSync(path.join(LAB_ROOT, p.replace(/^\//, '')))
  const rows = async () => page.evalJs('window.__e2e.rows().length')
  const refresh = async () => {
    await page.evalJs(`window.__e2e.btn('^刷新当前目录$')`)
    await sleep(1200)
  }

  const editFile = async () => {
    /* S7 双击编辑远端文件并保存 */
    const file = path.join(LAB_ROOT, 'e2e', 'one.txt')
    const userBackup = Buffer.from('original user backup\n')
    fs.writeFileSync(file + '.bak', userBackup)
    const edOpen = await page.evalJs(`window.__e2e.dblclick('one.txt')`)
    const edLoaded = await waitFor(async () => (await page.evalJs('window.__e2e.editorContent()')) !== null, 10000)
    const edContent = await page.evalJs('window.__e2e.editorContent()')
    /*
     * CodeMirror 的 .cm-content 是逐行 DOM，innerText 不保证把文件末尾的
     * 最后一个换行也回显出来；这里只比较可见文本，忽略末尾换行差异。
     */
    const normalizeEditorText = (v) => String(v ?? '').replace(/\r\n/g, '\n').replace(/\n+$/, '\n')
    const edExpected = fs.readFileSync(srcFile, 'utf8')
    const edSame = normalizeEditorText(edContent) === normalizeEditorText(edExpected)
    const edLayoutShort = await page.evalJs('window.__e2e.editorLayout()')
    const edPayload = 'e2e payload v2 (edited in UI)\n' + Array.from({ length: 60 }, (_, i) => `line ${i + 2}`).join('\n') + '\n'
    const findOpen = await page.evalJs('window.__e2e.editorFindOpen()')
    const findReady = await waitFor(
      async () => (await page.evalJs('window.__e2e.editorFindStatus()')) !== null,
      5000
    )
    const findTyped = await page.evalJs(`window.__e2e.editorFind('payload')`)
    const findMatched = await waitFor(async () => {
      const s = await page.evalJs('window.__e2e.editorFindStatus()')
      return s && /(?:共\s*1\s*处|1\s+matches?|1\/1)/.test(s) && !/搜索中|Searching/.test(s) ? s : null
    }, 10000)
    const findNext = findMatched ? await page.evalJs('window.__e2e.editorFindNext()') : 'skip'
    const findJumped = findNext === 'ok'
      ? await waitFor(async () => (await page.evalJs('window.__e2e.editorFindStatus()')) === '1/1', 3000)
      : false
    const findStatus = findJumped ? await page.evalJs('window.__e2e.editorFindStatus()') : null
    const findClosed = await page.evalJs('window.__e2e.editorCloseFind()')
    await page.evalJs(`window.__e2e.editorType(${JSON.stringify(edPayload)})`)
    await sleep(120)
    const edLayoutLong = await page.evalJs('window.__e2e.editorLayout()')
    const layoutOk = (l) =>
      !!l && l.editorH >= 200 && l.bodyH >= 200 && l.taH > 0 && l.gutterH > 0
    await page.evalJs(`window.__e2e.editorSave()`)
    const edSaved = await waitFor(() => {
      try {
        return normalizeEditorText(fs.readFileSync(file, 'utf8')) === normalizeEditorText(edPayload)
      } catch {
        return false
      }
    }, 15000)
    const intact = await waitFor(() => backupPreserved(file, userBackup), 8000)
    check(
      '双击打开远端文件 → 读到原文',
      edOpen === 'ok' && edLoaded && edSame,
      `同内容=${edSame} actual=${JSON.stringify(edContent)} expected=${JSON.stringify(edExpected)}`
    )
    check(
      '编辑器查找可命中远端原文（20MB 走 Worker，短文件走同一套匹配）',
      findOpen === 'ok' && findReady && findTyped === 'ok' && findMatched && findStatus === '1/1' && findClosed === 'ok',
      `open=${findOpen} ready=${findReady} typed=${findTyped} matched=${findMatched} status=${findStatus} close=${findClosed}`
    )
    check(
      '编辑器布局：短文件与长文件下 CodeMirror 均撑满编辑区并与行号栏等高',
      layoutOk(edLayoutShort) && layoutOk(edLayoutLong),
      `short=${JSON.stringify(edLayoutShort)} long=${JSON.stringify(edLayoutLong)}`
    )
    check('编辑器保存 → 原文更新、用户备份完好、临时备份已清理', edSaved && intact, `saved=${edSaved} intact=${intact}`)
  }
  const common = { page, sleep, waitFor, refresh, check, setDialog, md5Local, LAB_ROOT, treeFiles, DL_DIR }
  await fileActions({
    ...common, remoteExists, dirNow, srcFile, srcFolder, junctionMade, srcFolderB, dialogCalls, rows, editFile
  })
  await largeTransfers({ ...common, bigLogLines, bigLogNeedle, STRESS, LOCAL_SRC, fileOnly })

  /* ---------------- 渲染层错误 ---------------- */
  collectErrors(page)
  collectErrors(mainCdp)
  const realErrors = jsErrors.filter(
    (e) => !/DevTools|Autofill|net::ERR_|updater|Download the React DevTools/i.test(e)
  )
  check('渲染层无未捕获异常/错误日志', realErrors.length === 0, realErrors.slice(0, 2).join(' | ').slice(0, 300))

  /* ---------------- 汇总 ---------------- */
  const failed = results.filter((r) => !r.ok)
  const total = ((Date.now() - started) / 1000).toFixed(1)
  log('')
  log(`==== ${results.length - failed.length}/${results.length} PASS，用时 ${total}s ====`)
  if (failed.length) {
    log('失败项：')
    for (const f of failed) log(`  - ${f.name} ${f.detail || ''}`)
  }
  cleanup()
  setTimeout(() => process.exit(failed.length ? 1 : 0), 300)
}

main().catch((e) => {
  console.error('[e2e] 失败:', e && e.stack)
  process.exit(1)
})
