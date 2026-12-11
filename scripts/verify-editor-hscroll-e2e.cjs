/**
 * 内置远端编辑器横向滚动条自适应 E2E 回归（真实 Electron + 真实 SFTP）。
 *
 * 为什么要跑真 Electron + CodeMirror 实测，而不是纯静态正则：
 *   CodeMirror 6 在 measureVisibleLineHeights 中会把历史见过的最宽行记入
 *   docView.minWidth 并写成 .cm-content 的 flexBasis，导致纵向滚离长行、跳行、
 *   大文件流式加载后滑块被永久锁成极短。只有把真实 DOM 渲染出来量 .cm-scroller
 *   的 scrollWidth / clientWidth / scrollLeft 与 .cm-content.style.flexBasis，
 *   才能确认横向滚动距离真的随当前内容长度自动放大与收缩。
 *
 * 覆盖场景：
 *   1. 普通模式：超长行撑开 -> 滚到短行自动缩回 -> 滚回超长行可达行尾；
 *   2. 自动换行开关来回切换不残留 flexBasis；
 *   3. 后台标签页（display:none）切回前台后宽度正确收敛；
 *   4. 编辑删短超长行后横向滚动条消失；
 *   5. 大文件模式（>8MB 流式加载）：前部超长行 -> 跳到末尾中等行区域显著收缩且不截断 -> 跳到纯短行彻底缩回；
 *   6. 全程控制台零异常 / 零未捕获错误。
 *
 * 环境变量：
 *   HSCROLL_SHOT_DIR=<目录>  可选，保存关键步骤的窗口截图用于人工复核
 *
 * 用法：node scripts/verify-editor-hscroll-e2e.cjs
 */
const { spawn } = require('node:child_process')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
const { ANTI_OCCLUSION_ARGS, waitPort, waitCdpTarget } = require('./lib/cdp-ready.cjs')

const ROOT = path.join(__dirname, '..')
const pickPort = (min, max) => min + Math.floor(Math.random() * (max - min))
const APP_PORT = Number(process.env.HSCROLL_CDP_PORT || pickPort(21000, 29000))
const LAB_PORT = Number(process.env.HSCROLL_LAB_PORT || pickPort(29000, 34000))
const USERDATA = path.join(os.tmpdir(), 'sw-editor-hscroll-e2e-' + process.pid)
const LAB_ROOT = path.join(os.tmpdir(), 'sw-editor-hscroll-lab-' + process.pid)
const SHOT_DIR = process.env.HSCROLL_SHOT_DIR || ''

const children = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function killTree(c) {
  if (!c || c.killed) return
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' })
    } else {
      c.kill('SIGKILL')
    }
  } catch {
    // 进程已退出时忽略
  }
}

function cleanup() {
  for (const c of children) killTree(c)
  try {
    fs.rmSync(USERDATA, { recursive: true, force: true })
  } catch {
    // Windows 下短时间句柄释放延迟忽略
  }
  try {
    fs.rmSync(LAB_ROOT, { recursive: true, force: true })
  } catch {
    // 同上
  }
}
process.on('exit', cleanup)

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) {
    pass++
    console.log('  PASS  ' + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : ''))
  } else {
    fail++
    console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''))
  }
}

async function waitFor(fn, timeoutMs = 15000, stepMs = 150) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(stepMs)
  }
  return null
}

async function getTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/json/list`)).json()
      const target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (target) return target
    } catch {
      // CDP 端口尚未监听
    }
    await sleep(300)
  }
  throw new Error('CDP 无可用页面目标')
}

function connect(url) {
  const ws = new WebSocket(url)
  const pend = new Map()
  const errs = []
  let seq = 0
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data)
    if (m.id && pend.has(m.id)) {
      const pair = pend.get(m.id)
      pend.delete(m.id)
      if (m.error) pair.reject(new Error(JSON.stringify(m.error)))
      else pair.resolve(m.result)
      return
    }
    if (m.method === 'Runtime.exceptionThrown') {
      const desc = m.params?.exceptionDetails?.exception?.description || m.params?.exceptionDetails?.text || 'exception'
      errs.push(String(desc))
    } else if (m.method === 'Log.entryAdded' && m.params?.entry?.level === 'error') {
      errs.push(String(m.params.entry.text || 'console error'))
    }
  })
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', res)
    ws.addEventListener('error', rej)
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pend.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pend.has(id)) {
          pend.delete(id)
          reject(new Error('timeout ' + method))
        }
      }, 45000)
    })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || JSON.stringify(r.exceptionDetails))
    }
    return r.result.value
  }
  const screenshot = async (filename) => {
    if (!SHOT_DIR) return
    fs.mkdirSync(SHOT_DIR, { recursive: true })
    const res = await send('Page.captureScreenshot', { format: 'png' })
    fs.writeFileSync(path.join(SHOT_DIR, filename), Buffer.from(res.data, 'base64'))
  }
  return { ready, send, evaluate, screenshot, errs, ws }
}

async function ensureViewport(p, width = 1280, height = 800) {
  try {
    const win = await p.send('Browser.getWindowForTarget')
    if (win && win.windowId) {
      await p.send('Browser.setWindowBounds', {
        windowId: win.windowId,
        bounds: { width, height, windowState: 'normal' }
      })
    }
  } catch {
    // 无头 VM 屏幕分辨率小于目标窗口尺寸时，由下方视口覆盖兜底
  }
  await p.send('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    deviceScaleFactor: 1,
    mobile: false
  })
}

async function ensureEditorWidth(p, minWidth = 600) {
  const cur = await p.evaluate('window.__hscroll.metrics()')
  if (cur && cur.clientWidth >= minWidth) return cur
  await p.evaluate('window.__hscroll.collapseSidebar()')
  return (
    (await waitFor(async () => {
      const m = await p.evaluate('window.__hscroll.metrics()')
      return m && m.clientWidth >= minWidth ? m : null
    }, 3000, 100)) || (await p.evaluate('window.__hscroll.metrics()'))
  )
}

const HELPER_SDK = `
window.__hscroll = {
  props(n) {
    if (!n) return null
    const k = Object.keys(n).find((x) => x.startsWith('__reactProps$'))
    return k ? n[k] : null
  },
  ev() {
    return { preventDefault(){}, stopPropagation(){}, nativeEvent:{}, clientX:240, clientY:320, button:0, buttons:0, target:null }
  },
  find(node, names) {
    let c = node, d = 0
    while (c && d < 8) {
      const p = this.props(c)
      if (p) { for (const n of names) if (typeof p[n] === 'function') return p[n] }
      c = c.parentElement
      d++
    }
    return null
  },
  openSession() {
    const r = document.querySelector('[data-conn-id]')
    if (!r) return 'no-conn'
    const f = this.find(r, ['onDoubleClick', 'onDblClick'])
    if (!f) return 'no-handler'
    f(this.ev())
    return 'ok'
  },
  sidebarOpen() {
    return Array.from(document.querySelectorAll('button')).some(
      (b) =>
        /^上传文件/.test(b.getAttribute('title') || '') &&
        b.offsetParent !== null &&
        b.getBoundingClientRect().width > 0
    )
  },
  openSidebar() {
    if (this.sidebarOpen()) return 'already'
    const b = Array.from(document.querySelectorAll('button')).find((x) => x.getAttribute('title') === '文件')
    if (!b) return 'no-btn'
    b.click()
    return 'clicked'
  },
  collapseSidebar() {
    const b = document.querySelector('button[data-activity][aria-pressed="true"]')
    if (!b) return 'already'
    b.click()
    return 'collapsed'
  },
  refreshFiles() {
    const b = Array.from(document.querySelectorAll('button')).find((x) => /^刷新当前目录$/.test(x.getAttribute('title') || ''))
    if (b) b.click()
    return !!b
  },
  dblclickFile(name) {
    const rows = Array.from(document.querySelectorAll('[data-file-path]'))
    const r = rows.find((x) => (x.textContent || '').includes(name))
    if (!r) return 'no-row'
    const f = this.find(r, ['onDoubleClick', 'onDblClick'])
    if (!f) return 'no-handler'
    f(this.ev())
    return 'ok'
  },
  pane() {
    return document.querySelector('[data-editor-pane]')
  },
  metrics() {
    const pane = this.pane()
    if (!pane) return null
    const scroller = pane.querySelector('.cm-scroller')
    const content = pane.querySelector('.cm-content')
    if (!scroller || !content) return null
    return {
      loading: pane.getAttribute('data-editor-loading'),
      active: pane.getAttribute('data-editor-active'),
      lines: Number(pane.getAttribute('data-editor-lines') || 0),
      bytes: Number(pane.getAttribute('data-editor-bytes') || 0),
      largeBadge: (pane.textContent || '').includes('大文件模式'),
      scrollWidth: Math.round(scroller.scrollWidth),
      clientWidth: Math.round(scroller.clientWidth),
      scrollHeight: Math.round(scroller.scrollHeight),
      clientHeight: Math.round(scroller.clientHeight),
      scrollTop: Math.round(scroller.scrollTop),
      scrollLeft: Math.round(scroller.scrollLeft),
      flexBasis: content.style.flexBasis || '',
      ratio: scroller.scrollWidth > 0 ? Number((scroller.clientWidth / scroller.scrollWidth).toFixed(3)) : 1
    }
  },
  scrollTo(top, left) {
    const scroller = this.pane()?.querySelector('.cm-scroller')
    if (!scroller) return false
    if (typeof top === 'number') scroller.scrollTop = top
    if (typeof left === 'number') scroller.scrollLeft = left
    return true
  },
  scrollBottom() {
    const scroller = this.pane()?.querySelector('.cm-scroller')
    if (!scroller) return false
    scroller.scrollTop = scroller.scrollHeight
    return true
  },
  scrollRightEnd() {
    const scroller = this.pane()?.querySelector('.cm-scroller')
    if (!scroller) return -1
    scroller.scrollLeft = scroller.scrollWidth
    return Math.round(scroller.scrollLeft)
  },
  toggleWrap() {
    const b = this.pane()?.querySelector('[data-editor-wrap-toggle]')
    if (!b) return false
    b.click()
    return true
  },
  gotoLine(lineNum) {
    const pane = this.pane()
    if (!pane) return 'no-pane'
    if (!pane.querySelector('[data-editor-goto-input]')) {
      const btn = pane.querySelector('[data-editor-goto-toggle]')
      if (!btn) return 'no-toggle'
      btn.click()
    }
    return new Promise((resolve) => {
      setTimeout(() => {
        const input = document.querySelector('[data-editor-goto-input]')
        if (!input) return resolve('no-input')
        const desc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
        desc.call(input, String(lineNum))
        input.dispatchEvent(new Event('input', { bubbles: true }))
        setTimeout(() => {
          input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          resolve('ok')
        }, 50)
      }, 80)
    })
  },
  clickTerminalTab() {
    const t = Array.from(document.querySelectorAll('[data-tab-id]')).find(
      (x) => x.getAttribute('data-tab-id') !== '__editor__'
    )
    if (!t) return 'no-tab'
    t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    return 'ok'
  },
  clickEditorTab() {
    const t = document.querySelector('[data-tab-id="__editor__"]')
    if (!t) return 'no-tab'
    t.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
    return 'ok'
  },
  closeEditor() {
    const t = document.querySelector('[data-tab-id="__editor__"]')
    if (!t) return 'no-tab'
    const b = t.querySelector('button')
    if (!b) return 'no-btn'
    b.click()
    return 'ok'
  },
  discardIfDirty() {
    const b = document.querySelector('[data-editor-discard-close]')
    if (b) { b.click(); return true }
    return false
  },
  replaceAllText(text) {
    const el = this.pane()?.querySelector('.cm-content')
    if (!el) return false
    el.focus()
    const sel = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(el)
    sel.removeAllRanges()
    sel.addRange(range)
    return document.execCommand('insertText', false, text)
  }
}
'ready'
`

function prepareFixtures() {
  fs.mkdirSync(LAB_ROOT, { recursive: true })

  // 1. 普通模式文件：第 1 行 3500 字符超长行（屏幕外光标行）+ 第 235 行 3500 字符超长行（距底屏 ~360px，落在 ±1000px 缓冲区内）+ 其余短行
  const normalLines = [
    '[26/12/09-12:00:01 001][CRT][I]: [MQTT] payload=' + 'X'.repeat(3500) + '::END_MARK'
  ]
  for (let i = 2; i <= 281; i++) {
    if (i === 235) {
      normalLines.push('[26/12/09-12:03:55 000][CRT][I]: [BUFFER_LONG] ' + 'B'.repeat(3500) + '::BUF_END')
    } else {
      normalLines.push(`[26/12/09-12:00:${String(i % 60).padStart(2, '0')}] short line #${i} ok`)
    }
  }
  fs.writeFileSync(path.join(LAB_ROOT, 'normal.log'), normalLines.join('\n') + '\n', 'utf8')

  // 2. 大文件模式（> 8.5MB，复现 robotTestDebug.log 场景）：
  //    第 1 行 5000 字符超长行，中间 ~72,500 行常规行，第 72,550~72,700 行中等长行（~260 字符），末尾 300 行纯短行
  const fd = fs.openSync(path.join(LAB_ROOT, 'robotTestDebug.log'), 'w')
  try {
    const longFirst =
      '[26/12/09-12:00:00 000][CRT][Tx88250010] [I]: [DUMP] ' +
      '{"big":"' +
      'A'.repeat(5000) +
      '"}' +
      '::TAIL\n'
    fs.writeSync(fd, longFirst)

    // 每块 1000 行写盘，速度极快
    const fillerLine =
      '[26/12/09-12:07:01 922][CRT][Px03a9][Tx88250010] [I]: AUTO: RFID_ID: [2]:[0x7777EE01], SQLID: [3], GOED: 6, ALL: 67\n'
    const fillerChunk = fillerLine.repeat(1000)
    // 72,500 行 * ~116B ≈ 8.41MB（跨过 8MB 大文件模式阈值）
    for (let b = 0; b < 72; b++) fs.writeSync(fd, fillerChunk)
    fs.writeSync(fd, fillerLine.repeat(500))

    // 中等长度区：第 72,502 ~ 72,701 行（每行 ~250 字符，明显超过视口但远小于 5000 字符超长行）
    const midLine =
      '[26/12/09-12:12:11 731][CRT][Tx88250010] [I]: [MQTT]: [PUB]: topic: sys/thing/property/1000005233303035/post/data : payload: {"messageId":"7beb7861dfad87554ecb4a70","batVolt":61.40,"rfid":"0x7777EE01","vel":-10,"state":"RUN","seq":72600}\n'
    fs.writeSync(fd, midLine.repeat(200))

    // 末尾纯短行区：第 72,702 ~ 73,001 行（每行 ~44 字符）
    const shortLine = '[26/12/09-12:12:12 001] robot loop ok\n'
    fs.writeSync(fd, shortLine.repeat(300))
  } finally {
    fs.closeSync(fd)
  }
}

async function main() {
  console.log('=== verify-editor-hscroll-e2e ===')
  fs.rmSync(USERDATA, { recursive: true, force: true })
  fs.mkdirSync(USERDATA, { recursive: true })
  prepareFixtures()

  const lab = spawn(process.execPath, [path.join(ROOT, 'scripts', 'lab-sftp-server.cjs')], {
    env: {
      ...process.env,
      SFTP_ROOT: LAB_ROOT,
      SFTP_PORT: String(LAB_PORT),
      SFTP_USER: 'lab',
      SFTP_PASS: 'labpass'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  children.push(lab)
  await waitPort(LAB_PORT)

  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const exe =
    process.platform === 'win32'
      ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
      : process.platform === 'darwin'
        ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
        : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron')
  if (!fs.existsSync(exe)) throw new Error('找不到 Electron 二进制：' + exe)

  const app = spawn(
    exe,
    [
      '.',
      '--user-data-dir=' + USERDATA,
      '--remote-debugging-port=' + APP_PORT,
      '--disable-gpu',
      '--no-sandbox',
      ...ANTI_OCCLUSION_ARGS
    ],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  children.push(app)
  await waitCdpTarget(APP_PORT)

  let p = connect((await getTarget()).webSocketDebuggerUrl)
  await p.ready
  await p.send('Runtime.enable')
  await p.send('Log.enable')
  await ensureViewport(p, 1280, 800)

  const uiReady = await waitFor(async () => {
    try {
      return (await p.evaluate('document.body && document.body.innerText.length > 80')) === true
    } catch {
      return false
    }
  }, 30000, 200)
  if (!uiReady) throw new Error('应用 30s 内未就绪')

  // 创建本地实验连接并刷新界面以加载连接列表
  const saved = await p.evaluate(`(async () => {
    const r = await window.api.conn.save({
      name: 'hscroll-lab',
      host: '127.0.0.1',
      port: ${LAB_PORT},
      username: 'lab',
      authType: 'password',
      password: 'labpass',
      group: 'test',
      tags: []
    })
    return r.ok
  })()`)
  check('创建实验 SSH 连接', saved === true, saved)

  await p.evaluate('location.reload()')
  await sleep(2500)
  p = connect((await getTarget()).webSocketDebuggerUrl)
  await p.ready
  await p.send('Runtime.enable')
  await p.send('Log.enable')
  await ensureViewport(p, 1280, 800)
  await waitFor(async () => {
    try {
      return (await p.evaluate('!!document.querySelector("[data-conn-id]")')) === true
    } catch {
      return false
    }
  }, 20000, 200)
  await p.evaluate(HELPER_SDK)

  // 打开会话与文件面板
  const openRes = await p.evaluate('window.__hscroll.openSession()')
  const connected = await waitFor(async () => {
    const r = await p.evaluate(`(async () => {
      const l = await window.api.session.list()
      return !!(l && l.data && l.data.some((s) => s.status === 'connected'))
    })()`)
    return r === true
  }, 20000, 250)
  check('双击建立真实 SSH/SFTP 会话', openRes === 'ok' && connected === true, { openRes, connected })

  await p.evaluate('window.__hscroll.openSidebar()')
  const filesLoaded = await waitFor(
    async () =>
      (await p.evaluate(`
        Array.from(document.querySelectorAll('[data-file-path]')).some((x) => (x.textContent || '').includes('normal.log'))
      `)) === true,
    15000,
    250
  )
  check('文件侧栏列出测试日志', filesLoaded === true, filesLoaded)

  /* ======================== 场景 1：普通模式 ======================== */
  await p.evaluate(`window.__hscroll.dblclickFile('normal.log')`)
  let mLong1 = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.loading === '0' && m.scrollWidth > m.clientWidth * 3 ? m : null
  }, 10000, 150)
  if (mLong1) mLong1 = await ensureEditorWidth(p, 600)
  check(
    '普通模式：第 1 行超长日志撑开水平滚动条',
    !!mLong1 && mLong1.scrollWidth > mLong1.clientWidth * 4,
    mLong1
  )
  await p.screenshot('01-normal-long-line.png')

  // 向右滚动到行尾验证可达性
  const rightEnd1 = await p.evaluate('window.__hscroll.scrollRightEnd()')
  check(
    '普通模式：超长行可水平滚动至末端（不截断）',
    !!mLong1 && rightEnd1 > mLong1.clientWidth * 3,
    { rightEnd1, clientWidth: mLong1?.clientWidth }
  )

  // 滚到底部（纯短行区，上方 ~360px 处有第 235 行超长行且光标仍在第 1 行超长行）并等待防抖回收
  await p.evaluate('window.__hscroll.scrollBottom()')
  const mShort1 = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth <= m.clientWidth + 2 && m.flexBasis === '' ? m : null
  }, 3000, 120)
  const mShortFinal = mShort1 || (await p.evaluate('window.__hscroll.metrics()'))
  check(
    '普通模式：滚离超长行到短行区后（含屏幕外光标行与 ±1000px 缓冲长行）横向滚动条自动缩回',
    !!mShortFinal && mShortFinal.scrollWidth <= mShortFinal.clientWidth + 2 && mShortFinal.flexBasis === '',
    mShortFinal
  )
  await p.screenshot('02-normal-short-recovered.png')

  // 向上微滚 450px 让第 235 行缓冲超长行进入屏幕，验证滚入即自动重新撑开
  await p.evaluate('window.__hscroll.scrollTo(Math.max(0, (window.__hscroll.metrics()?.scrollTop || 0) - 450), 0)')
  const mBufEnter = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth > m.clientWidth * 4 ? m : null
  }, 3000, 120)
  check(
    '普通模式：将缓冲区超长行滚入视口后横向滚动条立刻重新撑开',
    !!mBufEnter && mBufEnter.scrollWidth > mBufEnter.clientWidth * 4,
    mBufEnter || (await p.evaluate('window.__hscroll.metrics()'))
  )

  // 滚回顶部第 1 行，确认超长行重新撑开且行尾可达
  await p.evaluate('window.__hscroll.scrollTo(0, 0)')
  const mLongBack = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth > m.clientWidth * 4 ? m : null
  }, 3000, 120)
  const rightEndBack = await p.evaluate('window.__hscroll.scrollRightEnd()')
  check(
    '普通模式：滚回超长行后重新撑开且末端可达',
    !!mLongBack && rightEndBack > mLongBack.clientWidth * 3,
    { scrollWidth: mLongBack?.scrollWidth, rightEndBack }
  )

  // 自动换行开关来回切换
  await p.evaluate('window.__hscroll.scrollTo(0, 0)')
  await p.evaluate('window.__hscroll.toggleWrap()')
  const mWrapOn = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth <= m.clientWidth + 2 && m.flexBasis === '' ? m : null
  }, 3000, 120)
  check('普通模式：开启自动换行后无横向溢出且无残留 flexBasis', !!mWrapOn, mWrapOn || (await p.evaluate('window.__hscroll.metrics()')))

  await p.evaluate('window.__hscroll.toggleWrap()')
  await sleep(250)
  await p.evaluate('window.__hscroll.scrollBottom()')
  const mWrapOffShort = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth <= m.clientWidth + 2 && m.flexBasis === '' ? m : null
  }, 3000, 120)
  check(
    '普通模式：关闭自动换行后在短行区横向滚动条正确收敛',
    !!mWrapOffShort,
    mWrapOffShort || (await p.evaluate('window.__hscroll.metrics()'))
  )

  // 后台标签页（display:none）切回前台恢复闭环
  await p.evaluate('window.__hscroll.scrollTo(0, 0)')
  await sleep(300)
  // 切到终端标签（此时编辑器被隐藏，offsetParent === null）
  await p.evaluate('window.__hscroll.clickTerminalTab()')
  await sleep(150)
  // 在后台把编辑器滚到底部短行并注入残留 flexBasis，验证切回前台能通过 syncHorizontalExtentEffect 回收
  await p.evaluate(`(() => {
    const pane = window.__hscroll.pane()
    const scroller = pane?.querySelector('.cm-scroller')
    const content = pane?.querySelector('.cm-content')
    if (scroller) scroller.scrollTop = scroller.scrollHeight
    if (content) content.style.flexBasis = '24000px'
  })()`)
  await sleep(260)
  await p.evaluate('window.__hscroll.clickEditorTab()')
  const mAfterResume = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.active === '1' && m.scrollWidth <= m.clientWidth + 2 && m.flexBasis === '' ? m : null
  }, 3000, 120)
  check(
    '普通模式：后台隐藏标签切回前台后正确回收残留宽度',
    !!mAfterResume,
    mAfterResume || (await p.evaluate('window.__hscroll.metrics()'))
  )

  // 编辑删除超长行：回到顶部使超长行撑开，再用短文本替换全文
  await p.evaluate('window.__hscroll.scrollTo(0, 0)')
  await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth > m.clientWidth * 4 ? m : null
  }, 3000, 120)
  await p.evaluate(`window.__hscroll.replaceAllText('short line 1\\nshort line 2\\n')`)
  const mAfterEdit = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth <= m.clientWidth + 2 && m.flexBasis === '' ? m : null
  }, 3000, 120)
  check(
    '普通模式：删除/改短超长行后横向滚动条自动消失',
    !!mAfterEdit,
    mAfterEdit || (await p.evaluate('window.__hscroll.metrics()'))
  )

  // 关闭当前编辑器（丢弃未保存修改），准备打开大文件
  await p.evaluate('window.__hscroll.closeEditor()')
  await sleep(200)
  await p.evaluate('window.__hscroll.discardIfDirty()')
  await waitFor(async () => (await p.evaluate('window.__hscroll.pane() === null')) === true, 5000, 150)

  /* ======================== 场景 2：大文件模式（>8MB 流式加载） ======================== */
  await p.evaluate('window.__hscroll.openSidebar()')
  await sleep(300)
  await p.evaluate('window.__hscroll.refreshFiles()')
  const bigListed = await waitFor(
    async () =>
      (await p.evaluate(`
        Array.from(document.querySelectorAll('[data-file-path]')).some((x) => (x.textContent || '').includes('robotTestDebug.log'))
      `)) === true,
    10000,
    200
  )
  check('文件侧栏列出 8.5MB+ robotTestDebug.log', bigListed === true, bigListed)

  await p.evaluate(`window.__hscroll.dblclickFile('robotTestDebug.log')`)
  let bigLoaded = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.loading === '0' && m.lines > 72000 ? m : null
  }, 25000, 250)
  if (bigLoaded) bigLoaded = await ensureEditorWidth(p, 600)
  check(
    '大文件模式：8.5MB+ 日志流式加载完成并显示「大文件模式」徽章',
    !!bigLoaded && bigLoaded.largeBadge && bigLoaded.scrollWidth > bigLoaded.clientWidth * 5,
    bigLoaded
  )
  await p.screenshot('03-large-first-long-line.png')

  // 跳转到第 72,600 行（中等长度 MQTT 行区）：应从超长行宽度大幅收缩，但仍保留中等行的可滚动宽度
  const gotoMid = await p.evaluate('window.__hscroll.gotoLine(72600)')
  const mBigMid = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return (
      m &&
      bigLoaded &&
      m.flexBasis === '' &&
      m.scrollWidth < bigLoaded.scrollWidth * 0.4 &&
      m.scrollWidth > m.clientWidth + 100
    )
      ? m
      : null
  }, 4000, 150)
  const mBigMidFinal = mBigMid || (await p.evaluate('window.__hscroll.metrics()'))
  check(
    '大文件模式：跳到第 72600 行中等行区域后滚动条距离显著收缩且适配当前行宽',
    gotoMid === 'ok' &&
      !!bigLoaded &&
      !!mBigMidFinal &&
      mBigMidFinal.flexBasis === '' &&
      mBigMidFinal.scrollWidth < bigLoaded.scrollWidth * 0.4 &&
      mBigMidFinal.scrollWidth > mBigMidFinal.clientWidth + 100,
    { before: bigLoaded?.scrollWidth, after: mBigMidFinal }
  )
  await p.screenshot('04-large-mid-72600-adapted.png')

  // 跳转到第 72,950 行（末尾纯短行区）：横向滚动条彻底缩回
  const gotoShort = await p.evaluate('window.__hscroll.gotoLine(72950)')
  const mBigShort = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth <= m.clientWidth + 2 && m.flexBasis === '' ? m : null
  }, 4000, 150)
  const mBigShortFinal = mBigShort || (await p.evaluate('window.__hscroll.metrics()'))
  check(
    '大文件模式：跳到末尾纯短行区后横向滚动条彻底缩回',
    gotoShort === 'ok' &&
      !!mBigShortFinal &&
      mBigShortFinal.scrollWidth <= mBigShortFinal.clientWidth + 2 &&
      mBigShortFinal.flexBasis === '',
    mBigShortFinal
  )
  await p.screenshot('05-large-tail-short-recovered.png')

  // 跳回第 1 行超长行，确认依然可完整滚到行尾
  await p.evaluate('window.__hscroll.gotoLine(1)')
  const mBigBack = await waitFor(async () => {
    const m = await p.evaluate('window.__hscroll.metrics()')
    return m && m.scrollWidth > m.clientWidth * 5 ? m : null
  }, 4000, 150)
  const bigRightEnd = await p.evaluate('window.__hscroll.scrollRightEnd()')
  check(
    '大文件模式：跳回第 1 行超长行后重新撑开且末端可达',
    !!mBigBack && bigRightEnd > mBigBack.clientWidth * 4,
    { scrollWidth: mBigBack?.scrollWidth, bigRightEnd }
  )

  check('全程控制台零错误/异常', p.errs.length === 0, p.errs)

  console.log(`\n合计：${pass} 通过，${fail} 失败`)
  try {
    p.ws.close()
  } catch {
    // 忽略
  }
  cleanup()
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error('[verify-editor-hscroll-e2e] 致命错误:', err)
  cleanup()
  process.exit(1)
})
