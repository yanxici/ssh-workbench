import type { SmokeContext } from './context'

const READ_RAIL_SCRIPT = `(() => {
  const rail = document.querySelector('section[aria-label="常用命令栏"]')
  const panel = document.querySelector('[data-testid="command-panel"]')
  const grid = panel ? panel.querySelector('.grid') : null
  return {
    railPresent: Boolean(rail),
    railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
    mainWidth: Math.round(
      document.querySelector('main').getBoundingClientRect().width
    ),
    cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').length : 0,
    cardCount: panel ? panel.querySelectorAll('[data-cmd-id]').length : 0
  }
})()`

export async function runRailAndStressProbes(ctx: SmokeContext): Promise<Record<string, unknown>> {
  const { win, shoot, settle, pressKey } = ctx

  /*
   * 命令栏断言：原来这里测「侧栏变宽 → 按钮墙列数自适应」，
   * 现在列数是写死的三列（用户要求「一行三个命令，这样好找一点」），
   * 所以断言正好反过来 —— 拖动命令栏宽度时列数必须**恒为 3**。
   *
   * 顺便验两件「常驻」承诺：命令栏一直存在（不需要切视图），
   * 收起后主工作区明显变宽。
   */
  const railDefault = (await win.webContents.executeJavaScript(READ_RAIL_SCRIPT)) as Record<
    string,
    unknown
  >

  // 拖命令栏左侧的分隔条（sign=-1，往左拖 = 变宽）
  await win.webContents.executeJavaScript(`
    (() => {
      const rz = document.querySelector('[role="separator"][aria-label="调整命令栏"]')
      if (!rz) return false
      const rect = rz.getBoundingClientRect()
      const startX = Math.round(rect.left + rect.width / 2)
      const y = Math.round(rect.top + rect.height / 2)
      const fire = (type, x) =>
        rz.dispatchEvent(
          new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: 1,
            pointerType: 'mouse',
            button: type === 'pointermove' ? -1 : 0,
            buttons: 1,
            clientX: x,
            clientY: y
          })
        )
      fire('pointerdown', startX)
      fire('pointermove', startX - 180)
      fire('pointerup', startX - 180)
      return true
    })()
  `)
  await settle(400)
  const railWide = (await win.webContents.executeJavaScript(READ_RAIL_SCRIPT)) as Record<
    string,
    unknown
  >
  const wallColsShot = await shoot('smoke-shot-command-rail-wide.png')

  // 复位：双击分隔条回到默认 380
  await win.webContents.executeJavaScript(`
    (() => {
      const rz = document.querySelector('[role="separator"][aria-label="调整命令栏"]')
      if (!rz) return false
      const rect = rz.getBoundingClientRect()
      rz.dispatchEvent(
        new MouseEvent('dblclick', {
          bubbles: true,
          cancelable: true,
          clientX: Math.round(rect.left + rect.width / 2),
          clientY: Math.round(rect.top + rect.height / 2)
        })
      )
      return true
    })()
  `)
  await settle(350)
  const railReset = (await win.webContents.executeJavaScript(READ_RAIL_SCRIPT)) as Record<
    string,
    unknown
  >
  const wallColsProbe = { railDefault, railWide, railReset }

  /*
   * 命令栏开合：活动栏底部的常驻开关是唯一稳定入口
   * （命令栏自己的关闭按钮收起之后自己也跟着没了）。
   * 用 aria-label 的正则式匹配，因为按钮文案在两种状态间切换。
   */
  await win.webContents.executeJavaScript(`
    (() => {
      const nav = document.querySelector('nav[aria-label="活动栏"]')
      const btn = [...(nav ? nav.querySelectorAll('button') : [])].find(
        (b) => (b.getAttribute('aria-label') || '').includes('常用命令栏')
      )
      if (btn) btn.click()
    })()
  `)
  await settle(350)
  const railCollapsed = (await win.webContents.executeJavaScript(READ_RAIL_SCRIPT)) as Record<
    string,
    unknown
  >
  await win.webContents.executeJavaScript(`
    (() => {
      const nav = document.querySelector('nav[aria-label="活动栏"]')
      const btn = [...(nav ? nav.querySelectorAll('button') : [])].find(
        (b) => (b.getAttribute('aria-label') || '').includes('常用命令栏')
      )
      if (btn) btn.click()
    })()
  `)
  await settle(350)
  const railExpanded = (await win.webContents.executeJavaScript(READ_RAIL_SCRIPT)) as Record<
    string,
    unknown
  >
  const railToggleProbe = { railCollapsed, railExpanded }

  /*
   * 压测（用户明确要求「做完记得测一下 压测」）。
   *
   * 不看单次操作耗时，而是连续高频做最容易掉帧的三件事 ——
   * 命令中心开、命令中心关、活动栏切视图 —— 再统计每帧间隔。
   * 判据用 `maxFrameMs` / `longFrames`（>50ms 的帧数），不用平均帧率：
   * 平均会被空闲帧拉平，看不到尖峰，而「卡顿」正是尖峰。
   *
   * 采样器与驱动都放在页面里，但**由主进程逐步 await 驱动**，原因：
   * 第一版写成页面内 setInterval 自循环，一旦某次 toggle 抛错，
   * `step++` 就再也走不到，setInterval 永远跑下去 → 整个冒烟只能靠
   * 兜底超时收场（实测两次都是 timeout）。改成主进程驱动 + try/catch
   * 之后，任何一步失败都只是这一步记成 false，流程继续。
   */
  /*
   * 先确保窗口在前台，再开始采样。
   *
   * 踩过的坑：某次冒烟 stressProbe 返回 frames: 0 —— 窗口被别的实例遮住时
   * Chromium 会把 requestAnimationFrame 降到 0Hz，采样器一帧都收不到，
   * 报告里就出现「avgFrameMs: 0」，看着像完美，实际是根本没测。
   */
  win.show()
  win.focus()
  await settle(400)

  await win.webContents.executeJavaScript(`
    (() => {
      window.__stress = { frames: [], last: performance.now(), on: true }
      const tick = () => {
        if (!window.__stress.on) return
        const now = performance.now()
        window.__stress.frames.push(now - window.__stress.last)
        window.__stress.last = now
        requestAnimationFrame(tick)
      }
      requestAnimationFrame(tick)
    })()
  `)

  let stressActions = 0
  let stressErrors = 0
  /*
   * 用**真实输入**驱动，不用 store：
   * 生产构建里 `__lazy_test` 不存在（ZM_TEST 只在验证构建注入），
   * 第一版靠 store 驱动在打包版上 45 次全失败（errors:45, actions:0），
   * 压测等于没跑。改成点活动栏按钮 + 按 Ctrl+K，走的就是用户的路。
   */
  const views = ['connections', 'files', 'history', 'logs', 'tunnels']
  for (let i = 0; i < 45; i++) {
    if (i % 3 === 2) {
      const view = views[i % views.length]
      const ok = (await win.webContents.executeJavaScript(`
        (() => {
          const btn = document.querySelector('[data-activity="${view}"]')
          if (!btn) return false
          btn.click()
          return true
        })()
      `)) as boolean
      if (ok) stressActions++
      else stressErrors++
    } else {
      pressKey('K', ['control'])
      stressActions++
    }
    await settle(45)
  }

  const stressProbe = (await win.webContents.executeJavaScript(`
    (() => {
      window.__stress.on = false
      const f = window.__stress.frames.slice(2)
      const sum = f.reduce((a, b) => a + b, 0)
      return {
        frames: f.length,
        avgFrameMs: Math.round((sum / Math.max(1, f.length)) * 100) / 100,
        maxFrameMs: f.length ? Math.round(Math.max(...f) * 100) / 100 : 0,
        longFrames: f.filter((x) => x > 50).length,
        over100: f.filter((x) => x > 100).length
      }
    })()
  `)) as Record<string, unknown>
  stressProbe.actions = stressActions
  stressProbe.errors = stressErrors
  /*
   * frames 太少直接判压测无效。
   *
   * 不能只看 avgFrameMs —— 没采到帧时它是 0，报告上比任何优化都好听。
   * 45 个动作 × 45ms ≈ 2s，正常应该采到 ~120 帧（60Hz）。
   */
  stressProbe.valid = (stressProbe.frames as number) >= 30
  // 压测把浮层/视图留在了随机状态，复位到连接视图再往下走（同样走真实输入）
  pressKey('Escape')
  await settle(200)
  await win.webContents.executeJavaScript(`
    (() => {
      const btn = document.querySelector('[data-activity="connections"]')
      if (btn) btn.click()
    })()
  `)
  await settle(300)

  return {
    wallColsProbe,
    railToggleProbe,
    stressProbe,
    wallColsShot
  }
}
