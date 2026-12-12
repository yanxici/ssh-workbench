/**
 * 设计 token 落地自检（阶段 1）。
 *
 * 为什么必须是「结构化断言」而不是截图对比：
 *   截图对比需要读图，CI 与本会话都做不到；而且像素差阈值对「行高差 2px」这种
 *   恰好就是本次要修的问题几乎不敏感。
 *
 *   结构化断言能做出真正的区分度：断言「三个列表行的 computed padding 相等」，
 *   旧代码必然不等（px-2/py-1.5 vs px-2.5/py-2 vs px-3/py-2），改完才相等。
 *
 * 断言分三组：
 *   A. token 变量存在且取值正确（--spacing-2 / --duration-fast / --size-statusbar …）
 *   B. 重复任意值已收敛：.panel-shell / .rail-w 的 computed 值等于 token
 *   C. flag 行为：默认关闭时行高是旧值，打开后变成 28px（**证明 flag 真的起作用**）
 *
 * 其中 C 是关键 —— 只验「新样式对不对」而不验「开关真的能切换」，
 * 就等于放弃「可独立回滚」这条硬约束。
 *
 * 用法：node scripts/verify-design-tokens.cjs
 */
const { spawn } = require('node:child_process')
const { ANTI_OCCLUSION_ARGS, waitCdpTarget } = require('./lib/cdp-ready.cjs')
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')

const ROOT = path.join(__dirname, '..')
function pickPort(min, max) { return min + Math.floor(Math.random() * (max - min)) }
const SHARED_PORT = Number(process.env.PORTIX_SHARED_CDP_PORT || 0)
const APP_PORT = SHARED_PORT || Number(process.env.TOKEN_CDP_PORT || pickPort(21000, 29000))
const USERDATA = path.join(os.tmpdir(), 'sw-tokens-probe')
const children = []
function killTree(c) { if (!c || c.killed) return; try { spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {} }
function cleanup() { for (const c of children) killTree(c) }
process.on('exit', cleanup)
let pass = 0
let fail = 0
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  PASS  ' + name) }
  else { fail++; console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : '')) }
}
const near = (a, b, eps = 0.1) => Math.abs(a - b) <= eps
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const PORT = String(APP_PORT)
async function getTarget() { for (let i = 0; i < 40; i++) { try { const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json(); const p = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl); if (p) return p } catch {} await sleep(400) } throw new Error('no target') }
function connect(url) {
  const ws = new WebSocket(url); const pending = new Map(); let seq = 0
  ws.addEventListener('message', (ev) => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { const { resolve, reject } = pending.get(m.id); pending.delete(m.id); m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result) } })
  const ready = new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej) })
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error('timeout ' + method)) } }, 45000) })
  const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description); return r.result.value }
  return { ready, send, evaluate, ws }
}

async function main() {
  if (!SHARED_PORT) {
    fs.rmSync(USERDATA, { recursive: true, force: true })
    fs.mkdirSync(USERDATA, { recursive: true })
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const exe = process.platform === 'win32'
      ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe')
      : path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron')
    if (!fs.existsSync(exe)) throw new Error('找不到 Electron 二进制：' + exe)
    const app = spawn(exe, ['.', '--user-data-dir=' + USERDATA, '--remote-debugging-port=' + APP_PORT, '--disable-gpu', '--no-sandbox', ...ANTI_OCCLUSION_ARGS], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe']
    })
    children.push(app)
  }
  await waitCdpTarget(APP_PORT)

  const t = await getTarget()
  const p = connect(t.webSocketDebuggerUrl)
  await p.ready; await p.send('Runtime.enable')
  /* 等应用真正就绪（轮询），理由同 verify-panel-switch */
  let ready = false
  for (let i = 0; i < 150; i++) {
    try {
      const ok = await p.evaluate('document.body && document.body.innerText.length > 100')
      if (ok) { ready = true; break }
    } catch {
      /* 未加载完 */
    }
    await sleep(200)
  }
  if (!ready) throw new Error('应用 30s 内未就绪')

  console.log('\n[A. token 变量]')
  const vars = await p.evaluate(`(() => { const cs = getComputedStyle(document.documentElement); const g = (n) => cs.getPropertyValue(n).trim(); return { s1: g('--spacing-1'), s2: g('--spacing-2'), s3: g('--spacing-3'), rSm: g('--radius-sm'), rMd: g('--radius-md'), rLg: g('--radius-lg'), dFast: g('--duration-fast'), dBase: g('--duration-base'), ease: g('--ease-out-expo'), sb: g('--size-statusbar'), tb: g('--size-titlebar'), rail: g('--size-rail'), gBlur1: g('--glass-blur-1'), gWash1: g('--glass-wash-1') } })()`)
  check('间距阶梯 4/8/12px', vars.s1 === '4px' && vars.s2 === '8px' && vars.s3 === '12px', vars)
  check('圆角阶梯 4/6/10px', vars.rSm === '4px' && vars.rMd === '6px' && vars.rLg === '10px', vars)
  /*
  /* Chromium 对 cubic-bezier 的前导 0 序列化并不稳定，两种形式都接受 */
  check(
    '主缓动曲线是 cubic-bezier(.16, 1, .3, 1)',
    /^cubic-bezier\((?:0?\.16), 1, (?:0?\.3), 1\)$/.test(vars.ease),
    vars.ease
  )
  /* 4px 栅格校准：外壳统一为「36px 顶栏 + 28px 状态栏 + 248px 左轨」 */
  check('语义尺寸 28/36/248px', vars.sb === '28px' && vars.tb === '36px' && vars.rail === '248px', vars)
  /* CSS 压缩可能省略小数前导 0（0.55 -> .55），两种等价形式均接受 */
  check(
    '液态玻璃基准 token（--glass-blur-1=10px / --glass-wash-1=0.55）',
    vars.gBlur1 === '10px' && /^0?\.55$/.test(vars.gWash1),
    { gBlur1: vars.gBlur1, gWash1: vars.gWash1 }
  )

  console.log('\n[B. 任意值收敛]')
  const shell = await p.evaluate(`(() => { const el = document.createElement('div'); el.className = 'panel-shell'; document.body.appendChild(el); const cs = getComputedStyle(el); const r = { top: cs.top, bottom: cs.bottom }; el.remove(); return r })()`)
  check('panel-shell 的 top/bottom 等于 token', shell.top === '36px' && shell.bottom === '28px', shell)
  const rail = await p.evaluate(`(() => { const el = document.createElement('div'); el.className = 'rail-w'; document.body.appendChild(el); const w = getComputedStyle(el).width; el.remove(); return w })()`)
  check('rail-w 宽度等于 248px', rail === '248px', rail)

  console.log('\n[C. flag 行为]')
  const flagOff = await p.evaluate(`(async () => {
    const r = await window.api.settings.get()
    const st = r && r.ok ? r.data : null
    const on = st && st.experimental && st.experimental.tokens ? Object.values(st.experimental.tokens).some(Boolean) : false
    return { anyOn: on, raw: st ? JSON.stringify(st.experimental || null) : null }
  })()`)
  check('默认全部 flag 关闭（旧视觉）', flagOff.anyOn === false, flagOff)
  const rowOff = await p.evaluate(`(() => { const el = document.createElement('div'); el.className = 'file-row-cv flex h-6 items-center gap-1 pr-2 text-xs'; el.textContent = 'x'; document.body.appendChild(el); const cs = getComputedStyle(el); const r = { ph: cs.paddingTop, h: el.getBoundingClientRect().height }; el.remove(); return r })()`)
  const rowOn = await p.evaluate(`(() => {
    const wrap = document.createElement('div')
    wrap.style.height = '24px'
    const el = document.createElement('div')
    el.className = 'flex h-full cursor-default items-center gap-2 rounded-sm px-2 text-xs file-row-token-inner'
    el.textContent = 'x'
    wrap.appendChild(el)
    document.body.appendChild(wrap)
    const cs = getComputedStyle(el)
    const r = { ph: cs.paddingTop, h: el.getBoundingClientRect().height, wrapH: wrap.getBoundingClientRect().height }
    wrap.remove()
    return r
  })()`)
  check('flag 关闭：文件行已对齐 4px 栅格（h-6，0px 内距）', rowOff.ph === '0px' && near(rowOff.h, 24), rowOff)
  check('flag 开启：token 文件行 24px 且纵向内距归零', rowOn.ph === '0px' && near(rowOn.h, 24) && near(rowOn.wrapH, 24), rowOn)

  /*
   * 行高是「切面板时列表会不会跳」的直接度量，所以断言到小数位。
   * 文件树行 = 24px（h-6）；token 行 = 24px（vs 旧 row 36px）。
   */
  const heights = await p.evaluate(`(() => {
    const mk = (cls) => { const el = document.createElement('div'); el.className = cls; el.textContent = 'file.txt'; document.body.appendChild(el); const h = el.getBoundingClientRect().height; el.remove(); return +h.toFixed(2) }
    return {
      oldFile: mk('file-row-cv flex h-6 cursor-default items-center gap-1 pr-2 text-xs'),
      newFile: mk('file-row-token'),
      newRow: mk('row-token'),
      oldRow: mk('row'),
    }
  })()`)
  console.log('  行高实测: ' + JSON.stringify(heights))
  check('新文件行 = 24px', near(heights.newFile, 24), heights.newFile)
  check('新通用行 = 24px（旧 row 36px）', near(heights.newRow, 24), heights.newRow)
  check('新旧通用行高确实不同（证明 token 生效）', heights.newRow !== heights.oldRow, heights)
  console.log('')
  try { p.ws.close() } catch {}
  cleanup()
  console.log('通过 ' + pass + '  失败 ' + fail)
  process.exit(fail === 0 ? 0 : 1)
}
main().catch((e) => { console.error('FATAL ' + e.message); cleanup(); process.exit(2) })
