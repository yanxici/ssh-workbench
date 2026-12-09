import type { SmokeContext } from './context'

const READ_SHELL_SCRIPT = `(() => {
  const aside = document.querySelector('aside[aria-label="侧边栏"]')
  const panel = document.querySelector('[data-testid="command-panel"]')
  const main = document.querySelector('main')
  const grids = panel ? panel.querySelectorAll('.grid') : []
  // 侧栏里当前可见面板的头部高度：6 个面板必须都是 32px，
  // 否则切面板时正文会整块上下跳（这个坑修过一次，加断言防回归）
  const visiblePane = aside
    ? [...aside.querySelectorAll('[data-pane]')].find(
        (p) => getComputedStyle(p).display !== 'none'
      )
    : null
  const head = visiblePane ? visiblePane.querySelector('.panel-head') : null
  const rail = document.querySelector('section[aria-label="常用命令栏"]')
  return {
    asidePresent: Boolean(aside),
    asideWidth: aside ? Math.round(aside.getBoundingClientRect().width) : 0,
    mainWidth: main ? Math.round(main.getBoundingClientRect().width) : 0,
    railPresent: Boolean(rail),
    railWidth: rail ? Math.round(rail.getBoundingClientRect().width) : 0,
    panelPresent: Boolean(panel),
    gridCount: grids.length,
    cardCount: panel ? panel.querySelectorAll('[data-cmd-id]').length : 0,
    cols: grids.length > 0
      ? getComputedStyle(grids[0]).gridTemplateColumns.split(' ').length
      : 0,
    pane: visiblePane ? visiblePane.dataset.pane : null,
    headH: head ? Math.round(head.getBoundingClientRect().height) : 0
  }
})()`

export async function runActivityLayoutProbes(
  ctx: SmokeContext
): Promise<Record<string, unknown>> {
  const { win, shoot, settle, clickActivity } = ctx

  // 起点：切到「文件」视图（从 commands 切过去一定是 expand，不会误触收起）
  await clickActivity('文件')
  await settle(350)
  const filesProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const aside = document.querySelector('aside[aria-label="侧边栏"]')
      if (!aside) return { found: false }
      // keep-alive 之后侧栏里同时挂着连接/文件/命令三个面板，
      // 只统计 files 这一层，否则数出来的是三个面板的总和
      const pane = aside.querySelector('[data-pane="files"]') || aside
      const text = aside.innerText || ''
      const head = pane.querySelector('.panel-head')
      return {
        found: true,
        tabs: [...pane.querySelectorAll('button')]
          .map((b) => (b.textContent || '').trim())
          .filter((t) => t === '工作区' || t === '文件系统').length,
        hasHead: Boolean(head),
        headH: head ? Math.round(head.getBoundingClientRect().height) : 0,
        hasGuide: text.includes('还没有连接任何设备'),
        hasConnectCta: text.includes('去连接设备'),
        nodeCount: pane.querySelectorAll('*').length
      }
    })()
  `)) as Record<string, unknown>
  const filesShot = await shoot('smoke-shot-files.png')

  // 切到历史视图：侧栏应换内容，而右侧命令栏不受影响（始终在、始终 3 列）
  await clickActivity('命令历史')
  await settle(400)
  const switchProbe = (await win.webContents.executeJavaScript(READ_SHELL_SCRIPT)) as Record<
    string,
    unknown
  >
  const switched = await shoot('smoke-shot-activity-history.png')

  // 再点一次同一项：按 VS Code 行为应收起侧栏，主区域明显变宽
  await clickActivity('命令历史')
  await settle(350)
  const collapseProbe = (await win.webContents.executeJavaScript(READ_SHELL_SCRIPT)) as Record<
    string,
    unknown
  >
  const collapsed = await shoot('smoke-shot-sidebar-collapsed.png')

  // 恢复：切回连接视图，后续（若有）断言按旧假设走
  await clickActivity('连接')
  await settle(300)

  /*
   * keep-alive 断言：切走过的面板必须还挂在 DOM 里（display:none），
   * 这样滚动位置 / 折叠状态 / 搜索词才留得住。
   * 只断言「还在 + 隐藏」，不断言内部状态 —— 状态属于组件内部实现。
   */
  const keepAliveProbe = (await win.webContents.executeJavaScript(`
    (() => {
      const aside = document.querySelector('aside[aria-label="侧边栏"]')
      if (!aside) return { found: false, panes: [], visible: [] }
      const panes = [...aside.querySelectorAll('[data-pane]')]
      const visible = panes.filter((p) => getComputedStyle(p).display !== 'none')
      return {
        found: true,
        panes: panes.map((p) => p.dataset.pane),
        visible: visible.map((p) => p.dataset.pane),
        hiddenCount: panes.length - visible.length
      }
    })()
  `)) as Record<string, unknown>

  /*
   * 侧栏拖拽断言：分隔条是新接回来的能力（旧外壳里它一度成了死代码）。
   * 合成 PointerEvent 走真实的 pointerdown/move/up 路径，测的是
   * React 事件接线 + 尺寸换算，不是直接改 store。
   *
   * 两个注意点：
   * 1) React 18 的 setState 是异步的，派发完必须先 settle 再读 DOM，
   *    否则量到的是拖拽前的旧宽度；
   * 2) 指针事件必须带 pointerId，setPointerCapture 在缺这个参数时会抛。
   */
  const beforeDrag = (await win.webContents.executeJavaScript(
    `Math.round(document.querySelector('aside[aria-label="侧边栏"]').getBoundingClientRect().width)`
  )) as number
  const dragProbe = (await win.webContents.executeJavaScript(`
    (() => {
      // 用 aria-label 精确定位侧栏分隔条：窗口里有两个分隔条，
      // 裸 [role="separator"] 靠 DOM 顺序猜，改布局就会抓错目标
      const rz = document.querySelector('[role="separator"][aria-label="调整侧边栏"]')
      if (!rz) return { found: false }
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
      fire('pointermove', startX + 90)
      fire('pointerup', startX + 90)
      return { found: true, orientation: rz.getAttribute('aria-orientation'), startX }
    })()
  `)) as Record<string, unknown>
  await settle(300)
  const afterDrag = (await win.webContents.executeJavaScript(
    `Math.round(document.querySelector('aside[aria-label="侧边栏"]').getBoundingClientRect().width)`
  )) as number
  const dragged = await shoot('smoke-shot-sidebar-resized.png')

  /*
   * 双击复位：把宽度恢复默认，避免污染后面的截图。
   * 双击是 PaneResizer 自己实现的复位入口，也必须走通。
   */
  await win.webContents.executeJavaScript(`
    (() => {
      const rz = document.querySelector('[role="separator"][aria-label="调整侧边栏"]')
      if (!rz) return false
      const rect = rz.getBoundingClientRect()
      const opts = {
        bubbles: true,
        cancelable: true,
        clientX: Math.round(rect.left + rect.width / 2),
        clientY: Math.round(rect.top + rect.height / 2)
      }
      rz.dispatchEvent(new MouseEvent('dblclick', opts))
      return true
    })()
  `)
  await settle(300)
  const afterReset = (await win.webContents.executeJavaScript(
    `Math.round(document.querySelector('aside[aria-label="侧边栏"]').getBoundingClientRect().width)`
  )) as number
  const resizerProbe = { beforeDrag, afterDrag, afterReset, ...dragProbe }

  return {
    switchProbe,
    switched,
    collapseProbe,
    collapsed,
    filesProbe,
    filesShot,
    keepAliveProbe,
    resizerProbe,
    dragged
  }
}
