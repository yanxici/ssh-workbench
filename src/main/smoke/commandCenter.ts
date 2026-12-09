import type { SmokeContext } from './context'

export async function runCommandCenterProbes(ctx: SmokeContext): Promise<Record<string, unknown>> {
  const { win, shoot, settle, pressKey } = ctx
  const list = await shoot('smoke-shot.png')

  /*
   * 性能断言：用户报「客户端好卡」。
   * 判据不看截图看 DOM 规模 —— 2929 条连接若全量展开是万级节点，
   * 这里必须远小于那个量级，否则说明分页/折叠没生效。
   * 同时记录命令中心从 Ctrl+K 到可见的耗时。
   */
  const perfProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const sidebar = document.querySelector('[data-testid="connection-sidebar"]')
      const t0 = performance.now()
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          const t1 = performance.now()
          resolve({
            totalNodes: document.querySelectorAll('*').length,
            sidebarNodes: sidebar ? sidebar.querySelectorAll('*').length : -1,
            sidebarRows: sidebar ? sidebar.querySelectorAll('[data-conn-id]').length : -1,
            frameMs: Math.round((t1 - t0) * 100) / 100
          })
        })
      })
    })()
  `)) as {
    totalNodes: number
    sidebarNodes: number
    sidebarRows: number
    frameMs: number
  }

  /*
   * 分页展开断言：XCMD 组有 2917 条，默认折叠。
   * 手动展开后一次只应铺 PAGE_SIZE(60) 条，而不是 2917 条 ——
   * 这是「客户端很卡」的直接成因，必须用 DOM 规模验证。
   */
  const expandProbe = (await (async () => {
    const clicked = (await win.webContents.executeJavaScript(`
      (() => {
        const sidebar = document.querySelector('[data-testid="connection-sidebar"]')
        if (!sidebar) return { found: false }
        const header = Array.from(sidebar.querySelectorAll('button'))
          .find((b) => /XCMD/.test(b.textContent || ''))
        if (!header) return { found: true, header: false }
        const label = (header.textContent || '').trim().slice(0, 32)
        header.click()
        return { found: true, header: true, label }
      })()
    `)) as { found: boolean; header?: boolean; label?: string }
    if (!clicked.header) return clicked
    // React 提交是异步的，等两帧再读，否则拿到的还是折叠前的高度
    await settle(200)
    const after = (await win.webContents.executeJavaScript(`
      (() => {
        const sidebar = document.querySelector('[data-testid="connection-sidebar"]')
        const seg = sidebar && sidebar.querySelector('[data-conn-group]')
        return {
          rowsAfterExpand: sidebar ? sidebar.querySelectorAll('[data-conn-id]').length : -1,
          nodesAfterExpand: sidebar ? sidebar.querySelectorAll('*').length : -1,
          groupNodes: seg ? seg.querySelectorAll('*').length : -1
        }
      })()
    `)) as { rowsAfterExpand: number; nodesAfterExpand: number }
    return { ...clicked, ...after }
  })()) as {
    found: boolean
    header?: boolean
    label?: string
    rowsAfterExpand?: number
    nodesAfterExpand?: number
  }

  // 命令中心：Ctrl+K 应弹出全屏浮层（这是本次 UI 改造的核心入口）
  // 用轮询测真实打开耗时，而不是用固定 settle 时长糊过去。
  const openT0 = Date.now()
  pressKey('K', ['control'])
  let openMs = -1
  for (let i = 0; i < 120; i++) {
    const ready = (await win.webContents.executeJavaScript(
      `!!document.querySelector('[data-testid="command-center-list"]')`
    )) as boolean
    if (ready) {
      openMs = Date.now() - openT0
      break
    }
    await settle(16)
  }
  await settle(220)
  const center = await shoot('smoke-shot-command-center.png')

  /*
   * 按钮墙断言：没输入关键字时必须铺成分组网格，而不是列表。
   * 判据是 DOM 结构（网格容器 + 每块卡片），不依赖截图 —— 光靠图
   * 看不出「是不是列表」，而这正是用户抱怨的那一点。
   */
  const wallProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const host = document.querySelector('[data-testid="command-center-list"]')
      if (!host) return { found: false }
      const grids = host.querySelectorAll('[style*="grid-template-columns"]')
      const cards = host.querySelectorAll('[data-active]')
      const groupTitles = host.querySelectorAll('[data-wall-group]')
      const first = host.querySelector('[data-active="true"]')
      return {
        found: true,
        gridCount: grids.length,
        cols: grids.length > 0
          ? getComputedStyle(grids[0]).gridTemplateColumns.split(' ').length
          : 0,
        cardCount: cards.length,
        groupCount: groupTitles.length,
        firstCardName: first ? (first.textContent || '').trim().slice(0, 24) : ''
      }
    })()
  `)) as {
    found: boolean
    gridCount?: number
    cols?: number
    cardCount?: number
    groupCount?: number
    firstCardName?: string
  }

  // 浮层里输入关键字，验证 fuzzy 检索确实跑了
  for (const ch of 'disk') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: ch })
  }
  await settle(400)
  const filtered = await shoot('smoke-shot-command-center-query.png')

  // 输入关键字后应退回列表模式：网格消失、列表行出现
  const listProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const host = document.querySelector('[data-testid="command-center-list"]')
      if (!host) return { found: false }
      return {
        found: true,
        gridCount: host.querySelectorAll('[style*="grid-template-columns"]').length,
        rowCount: host.querySelectorAll('[data-result-row]').length
      }
    })()
  `)) as { found: boolean; gridCount?: number; rowCount?: number }

  // Esc 关闭，界面应回到初始状态
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await settle(300)
  const closed = await shoot('smoke-shot-closed.png')

  // 设置面板：验证分区导航 + 「栏宽」分组能正常滚到
  pressKey(',', ['control'])
  await settle(700)
  const settings = await shoot('smoke-shot-settings.png')

  // 「栏宽」分组在设置面板「通用与外观」下方：滚到可见位置，验证可滚动可达
  const layoutSection: unknown = await win.webContents.executeJavaScript(`
    (() => {
      const card = document.querySelector('[data-settings-section="layout"]')
      if (card) {
        card.scrollIntoView({ block: 'center' })
        return { clicked: true, mode: 'card' }
      }
      const head = [...document.querySelectorAll('button')]
        .find((b) => b.textContent?.includes('栏宽'))
      if (!head) return { error: 'section-not-found' }
      head.click()
      head.scrollIntoView({ block: 'center' })
      return { clicked: true, mode: 'accordion' }
    })()
  `)
  await settle(600)
  const layoutShot = await shoot('smoke-shot-settings-layout.png')

  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
  await settle(400)

  // 命令按钮墙断言：命令栏常驻在窗口右侧，不需要切视图，直接验结构。
  // 用户明确要求「一行三个命令，这样好找一点」——列数必须正好是 3，
  // 而且拖动命令栏宽度时列数不能变（变了「第三行右边那个」这种空间记忆就失效）。
  await settle(450)
  const panelWallProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const rail = document.querySelector('section[aria-label="常用命令栏"]')
      const panel = document.querySelector('[data-testid="command-panel"]')
      if (!panel) return { found: false }
      const grids = panel.querySelectorAll('.grid')
      const cards = panel.querySelectorAll('[data-cmd-id]')
      const cols = grids.length > 0
        ? getComputedStyle(grids[0]).gridTemplateColumns.split(' ').length
        : 0
      return {
        found: true,
        railPresent: Boolean(rail),
        railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
        gridCount: grids.length,
        cols,
        cardCount: cards.length
      }
    })()
  `)) as {
    found: boolean
    railPresent?: boolean
    railWidth?: number
    gridCount?: number
    cols?: number
    cardCount?: number
  }

  // 命令面板筛选态：点「最近」chip 后应是空状态提示（此时还没执行过命令）
  const recentOk: unknown = await win.webContents.executeJavaScript(`
    (() => {
      const btn = [...document.querySelectorAll('button')]
        .find((b) => b.textContent?.trim() === '最近')
      if (!btn) return 'chip-not-found'
      btn.click()
      return 'clicked'
    })()
  `)
  await settle(400)
  // 顺便探一下有没有残留的浮层（截图上出现了整体发白的现象，先排除是遮罩没清掉）
  const leftovers: unknown = await win.webContents.executeJavaScript(`
    ({
      overlays: document.querySelectorAll('.modal-overlay').length,
      fixed: [...document.querySelectorAll('div')].filter(
        (d) => getComputedStyle(d).position === 'fixed' && d.offsetWidth > 1000
      ).length,
      focusTag: document.activeElement?.tagName ?? null
    })
  `)
  await settle(1200)
  const filtered2 = await shoot('smoke-shot-panel-recent.png')

  // 排查看不清的那张图：是不是「关掉带 backdrop-blur 的浮层后残留了模糊层」
  const sharpProbe: unknown = await win.webContents.executeJavaScript(`
    (() => {
      const blurry = [...document.querySelectorAll('*')].filter((el) => {
        const s = getComputedStyle(el)
        return s.backdropFilter && s.backdropFilter !== 'none'
      })
      return {
        blurLayers: blurry.map((el) => el.className + ' → ' + getComputedStyle(el).backdropFilter),
        dpr: window.devicePixelRatio,
        zoom: window.outerWidth / window.innerWidth
      }
    })()
  `)
  // 强制一次重排/重绘，再拍一张对比
  await win.webContents.executeJavaScript(`
    document.body.style.transform = 'translateZ(0)'
    void document.body.offsetHeight
    document.body.style.transform = ''
  `)
  await settle(800)
  const sharpRetry = await shoot('smoke-shot-panel-recent2.png')

  // 键盘链路回归：Ctrl+K → 输入 disk → ↓ 选中第二行 → ↵ 执行
  // 当前没有会话，执行应弹 toast 提示并关闭浮层（说明 Enter 真的走到了执行流水线）
  pressKey('K', ['control'])
  await settle(500)
  for (const ch of 'disk') {
    win.webContents.sendInputEvent({ type: 'char', keyCode: ch })
  }
  await settle(400)
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Down' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Down' })
  await settle(200)
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
  await settle(700)
  const keyboardRun: unknown = await win.webContents.executeJavaScript(`
    (() => {
      const overlay = [...document.querySelectorAll('div')].find(
        (d) => getComputedStyle(d).position === 'fixed' && d.offsetWidth > 1000
      )
      const toast = document.body.innerText.includes('没有活动终端')
      return { overlayOpen: Boolean(overlay), toast }
    })()
  `)
  const keyboardShot = await shoot('smoke-shot-keyboard-run.png')

  return {
    screenshot: list.shot,
    bytes: list.bytes,
    commandCenter: center,
    commandCenterQuery: filtered,
    perfProbe,
    expandProbe,
    commandCenterOpenMs: openMs,
    wallProbe,
    listProbe,
    afterClose: closed,
    settings,
    layoutSection,
    layoutShot,
    panelRecent: filtered2,
    panelRecentClick: recentOk,
    panelWallProbe,
    leftovers,
    sharpProbe,
    sharpRetry,
    keyboardRun,
    keyboardShot
  }
}
