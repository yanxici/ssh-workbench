const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function getPageTarget(port, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`)
      const list = await res.json()
      const page = list.find((target) => target.type === 'page' && target.webSocketDebuggerUrl)
      if (page) return page
    } catch {
      /* 应用还没起 */
    }
    await sleep(250)
  }
  throw new Error(`CDP target not found on 127.0.0.1:${port}`)
}

function connect(url, { callTimeoutMs = 240000 } = {}) {
  const ws = new WebSocket(url)
  const pending = new Map()
  const errors = []
  let seq = 0
  ws.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
      return
    }
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(message.params.exceptionDetails?.exception?.description || 'uncaught exception')
    }
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
      errors.push(
        (message.params.args || []).map((arg) => arg.value ?? arg.description ?? '').join(' ')
      )
    }
  })
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve)
    ws.addEventListener('error', reject)
  })
  const send = (method, params = {}, timeoutMs = callTimeoutMs) =>
    new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`CDP timeout: ${method}`))
        }
      }, timeoutMs)
      timer.unref?.()
    })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ||
          result.exceptionDetails.text ||
          'evaluate failed'
      )
    }
    return result.result.value
  }
  const waitFor = async (expression, timeoutMs, interval = 100) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        const value = await evaluate(expression)
        if (value) return value
      } catch {
        /* 页面正在导航/繁忙，继续等 */
      }
      await sleep(interval)
    }
    throw new Error(`waitFor timeout: ${expression.slice(0, 120)}`)
  }
  return {
    ws,
    ready,
    send,
    evaluate,
    waitFor,
    errors,
    close: () => {
      try {
        ws.close()
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 注入渲染层指标采集。
 *
 * 不改业务组件：用 MutationObserver 抓回放弹层出现（首帧）与播放按钮
 * 解除 disabled（可播放），用 rAF 间隔统计掉帧，PerformanceObserver
 * 统计 >50ms 长任务。所有值都挂在 window.__portixBench 上，由外层读取。
 */
const BENCH_SCRIPT = `(() => {
  if (window.__portixBench) return 'already';
  const bench = {
    start: performance.now(),
    actionAt: null,
    firstFrame: null,
    playable: null,
    frames: 0,
    frameDrops: 0,
    longTasks: 0,
    longTaskMs: 0,
    lastFrame: 0
  };
  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.duration > 50) {
          bench.longTasks += 1;
          bench.longTaskMs += entry.duration;
        }
      }
    }).observe({ entryTypes: ['longtask'] });
  } catch {}
  const loop = (t) => {
    if (bench.lastFrame) {
      const gap = t - bench.lastFrame;
      if (gap > 25) bench.frameDrops += 1;
    }
    bench.lastFrame = t;
    bench.frames += 1;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  const findDialog = () => {
    for (const el of document.querySelectorAll('.modal-overlay')) {
      if (el.querySelector('.xterm')) return el;
    }
    return null;
  };
  const check = () => {
    const dialog = findDialog();
    if (!dialog) return;
    if (bench.firstFrame === null) {
      bench.firstFrame = performance.now();
    }
    const play = dialog.querySelector('.modal-footer button.btn-primary');
    if (play && !play.disabled && bench.playable === null) {
      bench.playable = performance.now();
    }
  };
  new MutationObserver(check).observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['disabled']
  });
  setInterval(check, 20);
  window.__portixBench = bench;
  return 'ok';
})()`

module.exports = { BENCH_SCRIPT, connect, getPageTarget, sleep }
