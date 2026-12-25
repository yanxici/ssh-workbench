/**
 * 液态玻璃外壳自检（P1 门禁）。
 *
 * 断言分四组：
 *   A. token 生效：--glass-blur-1 / --glass-wash-1 取值正确
 *   B. 组件生效：.glass-surface 挂到 DOM 后 computedStyle.backdropFilter 含 blur，borderWidth = 1px
 *   C. 开关闭环：glass-on 关闭时 backdropFilter = none，开启时非 none（同时核对降级/开关接线）
 *   D. 禁区断言（红线 R1）：MainWorkspace / 终端容器及其所有祖先的 backdropFilter === 'none'
 *
 * 用法：node scripts/verify-glass.cjs
 */
const { spawn } = require('node:child_process')
const { ANTI_OCCLUSION_ARGS, waitCdpTarget } = require('./lib/cdp-ready.cjs')
const { readModuleSource } = require('./lib/read-module.cjs')
const { readAllStyles } = require('./lib/read-styles.cjs')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')

const ROOT = path.join(__dirname, '..')
function pickPort(min, max) { return min + Math.floor(Math.random() * (max - min)) }
const SHARED_PORT = Number(process.env.PORTIX_SHARED_CDP_PORT || 0)
const APP_PORT = SHARED_PORT || Number(process.env.GLASS_CDP_PORT || pickPort(21000, 29000))
const USERDATA = path.join(os.tmpdir(), 'sw-glass-probe-' + process.pid + '-' + Date.now())
const children = []
const sockets = []

function killTree(c) {
  if (!c) return
  try { c.kill() } catch {}
  try { spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {}
}
function cleanup() {
  for (const c of children) killTree(c)
  try { fs.rmSync(USERDATA, { recursive: true, force: true }) } catch {}
}
process.on('exit', cleanup)

const WATCHDOG_MS = Number(process.env.GLASS_WATCHDOG_MS || 150000)
const watchdog = setTimeout(() => {
  console.error('探针超时：' + WATCHDOG_MS + 'ms 内未结束，按失败退出')
  finish(1)
}, WATCHDOG_MS)
watchdog.unref()

function finish(code) {
  clearTimeout(watchdog)
  for (const ws of sockets) { try { ws.close() } catch {} }
  cleanup()
  setTimeout(() => process.exit(code), 150)
}

let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  PASS  ' + name) }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PORT = String(APP_PORT)

async function getTarget() {
  for (let i = 0; i < 40; i++) {
    try {
      const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json()
      const p = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
      if (p) return p
    } catch {}
    await sleep(400)
  }
  throw new Error('no target')
}

function connect(url) {
  const ws = new WebSocket(url)
  const pending = new Map()
  let seq = 0
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) {
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result)
    }
  })
  const ready = new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej) })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)) } }, 45000)
  })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception && r.exceptionDetails.exception.description)
    return r.result.value
  }
  sockets.push(ws)
  return { ready, send, evaluate, ws }
}

const read = (rel) => readModuleSource(ROOT, rel)

async function main() {
  const css = readAllStyles(ROOT, 'src/renderer/src/styles/index.css')
  const types = read('src/shared/types.ts')
  const store = read('src/renderer/src/stores/settingsStore.ts')
  const expSection = read('src/renderer/src/components/settings/ExperimentalSection.tsx')
  const uiIndex = read('src/renderer/src/components/ui/index.tsx')
  const glassComp = read('src/renderer/src/components/ui/GlassSurface.tsx')

  console.log('\n[静态接线与降级守卫]')
  check('ui/index.tsx 导出 GlassSurface', uiIndex.includes("from './GlassSurface'"))
  check('GlassSurface 未反向引用 ui/index 门面', !glassComp.includes("from './index'") && !glassComp.includes("from '@/components/ui'"))
  check('ExperimentalFlags 定义 glass?: boolean', /glass\?:\s*boolean/.test(types))
  check('settingsStore 实现 applyGlass 并挂 html.glass-on', store.includes("classList.toggle('glass-on'") && (store.match(/applyGlass\(/g) || []).length >= 3)
  check('设置页 ExperimentalSection 暴露 glass 开关', expSection.includes('settings.experimental?.glass === true'))
  check('CSS 含 prefers-reduced-transparency 降级规则', css.includes('prefers-reduced-transparency: reduce'))
  check('CSS 含 @supports not (corner-shape: superellipse(2)) 兜底', css.includes('@supports not (corner-shape: superellipse(2))'))

  if (!SHARED_PORT) {
    try { fs.rmSync(USERDATA, { recursive: true, force: true }) } catch {}
    fs.mkdirSync(USERDATA, { recursive: true })
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const exe = process.platform === 'win32'
      ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
      : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron')
    if (!fs.existsSync(exe)) throw new Error('找不到 Electron 二进制：' + exe)
    const app = spawn(exe, ['.', '--user-data-dir=' + USERDATA, '--remote-debugging-port=' + APP_PORT, '--disable-gpu', '--no-sandbox', ...ANTI_OCCLUSION_ARGS], {
      cwd: ROOT, env, stdio: 'ignore'
    })
    children.push(app)
  }

  await waitCdpTarget(APP_PORT)
  const t = await getTarget()
  const p = connect(t.webSocketDebuggerUrl)
  await p.ready
  await p.send('Runtime.enable')

  let ready = false
  for (let i = 0; i < 150; i++) {
    try { if (await p.evaluate('document.body && document.body.innerText.length > 100')) { ready = true; break } } catch {}
    await sleep(200)
  }
  if (!ready) throw new Error('应用 30s 内未就绪')

  /* 主动打开一个真实本地终端，杜绝 termEls 为空导致 D 组终端禁区检查假绿 */
  await p.evaluate(`(() => {
    const btn = document.querySelector('main button.glass-bento-card:nth-of-type(2)')
    if (btn) btn.click()
  })()`)
  let termMounted = false
  for (let i = 0; i < 60; i++) {
    try {
      if (await p.evaluate('document.querySelectorAll(".xterm").length > 0')) { termMounted = true; break }
    } catch {}
    await sleep(200)
  }

  const probe = await p.evaluate(`(() => {
    const html = document.documentElement
    const prevGlassOn = html.classList.contains('glass-on')
    const csRoot = getComputedStyle(html)
    const g = (n) => csRoot.getPropertyValue(n).trim()

    const out = {
      defaultGlassOn: prevGlassOn,
      blur1: g('--glass-blur-1'),
      blur2: g('--glass-blur-2'),
      blur3: g('--glass-blur-3'),
      wash1: g('--glass-wash-1'),
      wash2: g('--glass-wash-2'),
      wash3: g('--glass-wash-3')
    }

    const mkGlass = (level, radius) => {
      const el = document.createElement('div')
      el.className = 'glass-surface'
      el.dataset.glassLevel = level
      el.dataset.glassRadius = String(radius)
      el.style.width = '120px'
      el.style.height = '40px'
      document.body.appendChild(el)
      return el
    }

    const elChrome = mkGlass('chrome', 1)
    const elFloat = mkGlass('float', 2)
    const elCard = mkGlass('card', 1)

    html.classList.remove('glass-on')
    out.offBackdrop = getComputedStyle(elChrome).backdropFilter

    html.classList.add('glass-on')
    const csChrome = getComputedStyle(elChrome)
    const csFloat = getComputedStyle(elFloat)
    const csCard = getComputedStyle(elCard)
    out.onChromeBackdrop = csChrome.backdropFilter
    out.onFloatBackdrop = csFloat.backdropFilter
    out.onCardBackdrop = csCard.backdropFilter
    out.onBorderTopWidth = csChrome.borderTopWidth
    out.onBorderTopStyle = csChrome.borderTopStyle
    out.dpr = window.devicePixelRatio || 1
    out.onBoxShadow = csChrome.boxShadow
    out.onRadius1 = csChrome.borderTopLeftRadius
    out.onRadius2 = csFloat.borderTopLeftRadius

    html.classList.add('glass-no-blur')
    out.noBlurBackdrop = getComputedStyle(elChrome).backdropFilter
    html.classList.remove('glass-no-blur')

    const checkNoBackdropChain = (node) => {
      const violations = []
      let cur = node
      while (cur && cur.nodeType === 1) {
        const bf = getComputedStyle(cur).backdropFilter
        if (bf && bf !== 'none') {
          violations.push({
            tag: cur.tagName,
            cls: String(cur.className || '').slice(0, 80),
            backdropFilter: bf
          })
        }
        cur = cur.parentElement
      }
      return violations
    }

    const checkNoBackdropSubtree = (root) => {
      const violations = []
      for (const el of [root, ...root.querySelectorAll('*')]) {
        const bf = getComputedStyle(el).backdropFilter
        if (bf && bf !== 'none') {
          violations.push({
            tag: el.tagName,
            cls: String(el.className || '').slice(0, 80),
            backdropFilter: bf
          })
          if (violations.length >= 5) break
        }
      }
      return violations
    }

    /* 全页 backdrop-filter 嵌套层数与常驻节点数检查（排除临时挂到 body 的测试节点） */
    const tempSet = new Set([elChrome, elFloat, elCard])
    let maxBlurDepth = 0
    let liveBlurCount = 0
    for (const el of document.querySelectorAll('*')) {
      if (tempSet.has(el)) continue
      const bf = getComputedStyle(el).backdropFilter
      if (!bf || bf === 'none') continue
      liveBlurCount++
      let depth = 0
      let cur = el
      while (cur && cur.nodeType === 1) {
        const cbf = getComputedStyle(cur).backdropFilter
        if (cbf && cbf !== 'none') depth++
        cur = cur.parentElement
      }
      if (depth > maxBlurDepth) maxBlurDepth = depth
    }
    out.maxBlurDepth = maxBlurDepth
    out.liveBlurCount = liveBlurCount

    const mainEl = document.querySelector('main')
    const termEls = [...document.querySelectorAll('.xterm')]
    const frameEl = document.querySelector('.glass-terminal-frame')
    out.hasMain = Boolean(mainEl)
    out.termCount = termEls.length
    out.mainViolationsOn = mainEl ? checkNoBackdropChain(mainEl) : [{ tag: 'MISSING_MAIN' }]
    out.termAncestorViolationsOn = termEls.flatMap((el) => checkNoBackdropChain(el))
    out.termSubtreeViolationsOn = termEls.flatMap((el) => checkNoBackdropSubtree(el))
    out.frameSubtreeViolationsOn = frameEl ? checkNoBackdropSubtree(frameEl) : []

    html.classList.remove('glass-on')
    out.mainViolationsOff = mainEl ? checkNoBackdropChain(mainEl) : [{ tag: 'MISSING_MAIN' }]

    elChrome.remove()
    elFloat.remove()
    elCard.remove()
    html.classList.toggle('glass-on', prevGlassOn)
    return out
  })()`)

  /* E. CDP 模拟系统「降低透明度」真降级校验 */
  await p.send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }]
  })
  const reducedProbe = await p.evaluate(`(() => {
    const html = document.documentElement
    const prev = html.classList.contains('glass-on')
    html.classList.add('glass-on')
    const el = document.createElement('div')
    el.className = 'glass-surface'
    el.dataset.glassLevel = 'chrome'
    document.body.appendChild(el)
    const cs = getComputedStyle(el)
    const csRoot = getComputedStyle(html)
    const r = {
      backdrop: cs.backdropFilter,
      wash1: csRoot.getPropertyValue('--glass-wash-1').trim(),
      toolbarA: csRoot.getPropertyValue('--glass-toolbar-a').trim()
    }
    el.remove()
    html.classList.toggle('glass-on', prev)
    return r
  })()`)
  await p.send('Emulation.setEmulatedMedia', { features: [] })

  console.log('\n[A. token 生效]')
  check('--glass-blur-1 等于 10px', probe.blur1 === '10px', probe.blur1)
  check('--glass-wash-1 等于 0.55', /^0?\.55$/.test(probe.wash1), probe.wash1)
  check('三档 blur 与 wash 均已定义', probe.blur2 === '20px' && probe.blur3 === '34px' && /^0?\.72$/.test(probe.wash2) && /^0?\.88$/.test(probe.wash3), {
    blur2: probe.blur2, blur3: probe.blur3, wash2: probe.wash2, wash3: probe.wash3
  })

  console.log('\n[B. 组件生效]')
  check('glass-on 开启时 chrome 档 computedStyle.backdropFilter 含 blur(10px)', probe.onChromeBackdrop.includes('blur(10px)'), probe.onChromeBackdrop)
  check('glass-on 开启时 float/card 档 blur 分别为 20px / 34px', probe.onFloatBackdrop.includes('blur(20px)') && probe.onCardBackdrop.includes('blur(34px)'), {
    float: probe.onFloatBackdrop, card: probe.onCardBackdrop
  })
  const expectedBorderPx = Math.floor(probe.dpr) / probe.dpr
  const actualBorderPx = Number.parseFloat(probe.onBorderTopWidth)
  const borderIs1px =
    probe.onBorderTopStyle === 'solid' &&
    Number.isFinite(actualBorderPx) &&
    actualBorderPx > 0 &&
    (Math.abs(actualBorderPx - 1) <= 0.05 || Math.abs(actualBorderPx - expectedBorderPx) <= 0.05)
  check('glass-on 开启时 borderWidth = 1px（含 HiDPI 像素对齐）且含顶部高光 inset', borderIs1px && probe.onBoxShadow.includes('inset'), {
    borderTopWidth: probe.onBorderTopWidth,
    borderTopStyle: probe.onBorderTopStyle,
    dpr: probe.dpr,
    boxShadow: probe.onBoxShadow
  })
  check('圆角两档等于 14px / 20px', probe.onRadius1 === '14px' && probe.onRadius2 === '20px', {
    r1: probe.onRadius1, r2: probe.onRadius2
  })

  console.log('\n[C. 开关闭环]')
  check('默认启动 glass-on 为关闭态', probe.defaultGlassOn === false, probe.defaultGlassOn)
  check('glass-on 关闭时 backdropFilter === none', probe.offBackdrop === 'none', probe.offBackdrop)
  check('glass-on 开启时 backdropFilter !== none', probe.onChromeBackdrop !== 'none' && probe.onChromeBackdrop.includes('blur'), probe.onChromeBackdrop)

  console.log('\n[D. 禁区断言（红线 R1 & R2）]')
  check('页面存在 MainWorkspace (<main>)', probe.hasMain === true, probe.hasMain)
  check('真实本地终端已挂载（.xterm > 0，杜绝空集合假绿）', termMounted && probe.termCount > 0, { termMounted, termCount: probe.termCount })
  check('glass-on 关闭时 MainWorkspace 及其所有祖先 backdropFilter === none', probe.mainViolationsOff.length === 0, probe.mainViolationsOff)
  check('glass-on 开启时 MainWorkspace 及其所有祖先 backdropFilter === none', probe.mainViolationsOn.length === 0, probe.mainViolationsOn)
  check('glass-on 开启时真实终端及其所有祖先 backdropFilter === none', probe.termAncestorViolationsOn.length === 0, probe.termAncestorViolationsOn)
  check('glass-on 开启时真实终端子树与外框内部所有后代 backdropFilter === none', probe.termSubtreeViolationsOn.length === 0 && probe.frameSubtreeViolationsOn.length === 0, {
    termSubtree: probe.termSubtreeViolationsOn,
    frameSubtree: probe.frameSubtreeViolationsOn
  })
  check('glass-on 开启时全页任意路径 backdrop-filter 嵌套层数 <= 2（红线 R2）', probe.maxBlurDepth <= 2, probe.maxBlurDepth)
  check('无浮层打开时主界面常驻 backdrop-filter 节点数为 0（防软渲染/滚动掉帧）', probe.liveBlurCount === 0, probe.liveBlurCount)
  check('软件渲染降级类 .glass-no-blur 生效（backdropFilter === none）', probe.noBlurBackdrop === 'none', probe.noBlurBackdrop)

  console.log('\n[E. 降低透明度真降级]')
  check('prefers-reduced-transparency: reduce 时 backdropFilter 归零且 wash 抬回 1', reducedProbe.backdrop === 'none' && reducedProbe.wash1 === '1' && reducedProbe.toolbarA === '1', reducedProbe)

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败')
  finish(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('探针异常：' + (e && e.message))
  finish(1)
})
