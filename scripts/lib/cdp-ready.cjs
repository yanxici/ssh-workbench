/**
 * Electron / CDP 验证脚本公共加速工具：
 *   1. ANTI_OCCLUSION_ARGS：禁用 Chromium Windows 遮挡节流，避免多窗口并行跑门禁时 rAF 冻结；
 *   2. waitPort：TCP 端口轮询就绪，替代启动 lab-sftp-server 后的死等 sleep(1500)；
 *   3. waitCdpTarget：100ms 轮询 CDP /json/list，替代启动 Electron 后的死等 sleep(9000)；
 *   4. waitUntil：条件轮询，替代固定长 sleep（本地几十毫秒通过，慢 CI 仍有充足兜底超时）；
 *   5. connectCdp / resetSharedUi：供 run-all-verify.cjs 共享单个 Electron 实例连续跑 UI 校验。
 */
const net = require('node:net')

const ANTI_OCCLUSION_ARGS = [
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-background-timer-throttling',
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows'
]

const delay = (ms) => new Promise((r) => setTimeout(r, ms))

async function waitPort(port, timeoutMs = 10000, host = '127.0.0.1') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.createConnection({ port: Number(port), host })
      sock.once('connect', () => {
        sock.destroy()
        resolve(true)
      })
      sock.once('error', () => {
        sock.destroy()
        resolve(false)
      })
      sock.setTimeout(300, () => {
        sock.destroy()
        resolve(false)
      })
    })
    if (ok) return
    await delay(40)
  }
  throw new Error(`waitPort timeout: ${host}:${port}`)
}

async function waitCdpTarget(port, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs
  const url = `http://127.0.0.1:${port}/json/list`
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(url)).json()
      const page = Array.isArray(list)
        ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        : null
      if (page) return page
    } catch {
      /* Electron CDP 端口尚未监听 */
    }
    await delay(100)
  }
  throw new Error(`waitCdpTarget timeout on port ${port}`)
}

async function waitUntil(fn, timeoutMs = 10000, intervalMs = 60) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const val = await fn()
      if (val) return val
    } catch {
      /* 条件尚未满足 */
    }
    await delay(intervalMs)
  }
  return false
}

function connectCdp(url, timeoutMs = 45000) {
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
  const ready = new Promise((res, rej) => {
    ws.addEventListener('open', res)
    ws.addEventListener('error', rej)
  })
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error('timeout ' + method))
        }
      }, timeoutMs)
    })
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    })
    if (r.exceptionDetails) {
      throw new Error(r.exceptionDetails.exception?.description || 'CDP evaluate error')
    }
    return r.result.value
  }
  return { ready, send, evaluate, ws }
}

/**
 * 共享 Electron 会话切到下一个 UI 脚本前的轻量状态复位：
 * 关闭可能打开的设置/工具浮层，恢复默认亮色/中文/空实验性开关。
 */
async function resetSharedUi(port) {
  const target = await waitCdpTarget(port, 15000)
  const cdp = connectCdp(target.webSocketDebuggerUrl, 20000)
  try {
    await cdp.ready
    await cdp.evaluate(`(async () => {
      if (window.api && window.api.settings) {
        await window.api.settings.set({
          theme: 'light',
          colorTheme: 'vscode',
          language: 'zh-CN',
          experimental: { tokens: {}, terminalRenderer: 'dom', motion: true }
        })
      }
      // 关掉残留弹窗（设置弹窗等）
      for (let i = 0; i < 3; i++) {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      }
      const closeBtn = document.querySelector('.modal [aria-label="关闭"], .modal [aria-label="Close"]')
      if (closeBtn) closeBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }))
      const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      document.documentElement.classList.toggle('motion-off', reduce)
      document.documentElement.classList.add('light')
      document.documentElement.classList.remove('dark')
    })()`)
    await waitUntil(
      () =>
        cdp.evaluate(
          `!document.querySelector('.modal-overlay') && document.documentElement.classList.contains('light')`
        ),
      3000,
      50
    )
  } finally {
    try {
      cdp.ws.close()
    } catch {}
  }
}

module.exports = {
  ANTI_OCCLUSION_ARGS,
  waitPort,
  waitCdpTarget,
  waitUntil,
  connectCdp,
  resetSharedUi
}
