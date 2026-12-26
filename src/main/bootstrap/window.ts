import { BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { is } from '@electron-toolkit/utils'
import { getMainWindow, setMainWindow } from '../windowRef'
import { bindCloseGuard } from '../window/closeGuard'
import { pickIconPath } from '../window/icon'
import { isWebUrl } from '../util/urlGuard'
import { isInternalPageUrl, registerInternalPageUrl } from '../util/internalPage'
import { bootLog, log, type StartupPrefs } from './logging'
import { flushStoreNoticesOnDomReady, resetStoreNoticeDelivery } from './wiring'

/* ------------------------------------------------------------------ *
 *  主窗口创建与导航安全守卫
 * ------------------------------------------------------------------ */

/** 冒烟自检：--smoke / SSHW_SMOKE=1 启动 → 渲染完成后截图 → 写结果文件（userData + cwd 双落盘）→ 退出 */
export function createWindow(startupPrefs: StartupPrefs): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 812,
    minWidth: 1000,
    minHeight: 640,
    show: false,
    frame: false,
    backgroundColor: startupPrefs.darkBg ? '#000000' : '#FFFFFF',
    title: 'Portix',
    /*
     * 显式给窗口一个图标。
     *
     * 打包后 exe 自身带图标（electron-builder 从 build/icon.ico 生成），任务栏
     * 正常情况下读的是 exe 资源；但在 Windows 上「窗口图标」与「进程图标」是两套
     * 东西 —— 无边框窗口且未设置 icon 时，任务栏会退回进程默认图标（Electron 默认
     * 图标在浅色任务栏上是近乎全白的方块）。所以这里显式传一份，开发模式也走同一条路。
     *
     * 候选路径（打包版 → 开发版，ico 优先见 pickIconPath 的注释）：
     *   1. /resources/icon.ico     —— extraResources 拷到 asar 之外
     *   2. app.asar.unpacked/resources/icon.ico —— asarUnpack 的产物
     *   3. 仓库内 resources/icon.ico —— npm run dev
     * 逐个探测而不是写死一个，是因为「图标加载失败」在 Electron 里是静默的：
     * 路径不对不会报错，只会安静地回退到默认白图标，正是这次要修的现象。
     */
    icon: pickIconPath(),
    /*
     * contextIsolation / nodeIntegration 必须显式写出来，不能只靠 Electron 默认值。
     * 这两个开关一旦被某次升级或某段第三方代码改回默认以外的值，最坏的结局是渲染层
     * 拿到 require()（nodeIntegration:true）或者 preload 与页面共享同一个全局对象
     * （contextIsolation:false）—— 那时页面里的任意脚本都能直接调 window.api 背后的
     * 一切，而不只是走 preload 暴露的那几个方法。写死在这里，改它就必须改这行 diff。
     *
     * 已启用 sandbox:true：preload 仅依赖 electron 的 contextBridge / ipcRenderer / webUtils，
     * 产物由 electron.vite.config.ts 内联为单文件 CJS，满足 Electron 45 沙箱要求，
     * 并由 scripts/verify-sandbox.cjs 守卫，防止误回退或引入非 electron 依赖。
     */
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  setMainWindow(win)
  resetStoreNoticeDelivery()
  const smoke = process.argv.includes('--smoke') || process.env.SSHW_SMOKE === '1'
  bindCloseGuard(win, smoke)
  win.webContents.once('dom-ready', () => {
    flushStoreNoticesOnDomReady()
  })
  win.once('ready-to-show', () => {
    log('window ready-to-show')
    bootLog('window ready-to-show')
    win.show()
    log('window shown')
    bootLog('window shown')
  })
  win.on('closed', () => {
    resetStoreNoticeDelivery()
    setMainWindow(null)
  })

  /*
   * 外部链接交给系统浏览器 —— 但只放行 http/https。
   *
   * shell.openExternal 把任何协议交给 Windows ShellExecuteEx，等于「打开链接」
   * 变成任意程序/协议执行入口：file:、\\attacker\share\x.exe、ms-msdt: 都能被拖进来。
   * 终端里的链接点击（xterm WebLinks 走 window.open）也落到这里，所以白名单
   * 必须放行 http/https，否则终端链接会跟着一起失效。
   */
  win.webContents.setWindowOpenHandler((details) => {
    if (isWebUrl(details.url)) void shell.openExternal(details.url)
    return { action: 'deny' }
  })

  /*
   * 拦住「把主窗口本身导航走」。
   *
   * setWindowOpenHandler 只管新开窗口（target=_blank / window.open），
   * 而 location.href = '...' 或 <a href> 无 target 的点击是「当前文档被替换」，
   * 完全不经过上面那个 handler。窗口一旦换成外部页面，那个页面就在同一个
   * webContents 里，preload 依然注入，于是它能直接调 171 个 invoke 通道——
   * 文件读写、连任意主机、执行远端命令都在里面。
   *
   * 两层拦截都要有：
   *   1. will-navigate 只看主框架，页面内 iframe 导航不会命中；
   *   2. will-redirect 覆盖服务端 302（dev server 或将来任何 redirect）。
   * 允许的目标只有「本应用自己那一页」：生产态 file:// 的 index.html，
   * 开发态 ELECTRON_RENDERER_URL 的 origin（判据集中在 util/internalPage.ts）。
   */
  const blockForeignNavigation = (event: { preventDefault: () => void }, url: string): void => {
    if (isInternalPageUrl(url)) return
    event.preventDefault()
    bootLog('navigation blocked:', url)
  }
  win.webContents.on('will-navigate', (event, url) => blockForeignNavigation(event, url))
  win.webContents.on('will-redirect', (event, url) => blockForeignNavigation(event, url))

  // 开发期 F12 开关 DevTools（无边框窗口没有菜单栏，快捷键需要手动补）
  if (is.dev) {
    win.webContents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && input.key === 'F12') {
        getMainWindow()?.webContents.toggleDevTools()
      }
    })
    // 渲染层 console 转发到终端，方便在启动阶段定位渲染错误
    win.webContents.on('console-message', (_event, level, message) => {
      log(`renderer[${level}]:`, message)
    })
  }

  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[main] renderer process gone:', details)
    bootLog('render-process-gone:', JSON.stringify(details))
  })
  win.webContents.on('did-fail-load', (_event, code, desc, url) => {
    console.error(`[main] page load failed: ${code} ${desc} ${url}`)
    bootLog('did-fail-load:', code, desc, url)
  })
  win.webContents.on('did-finish-load', () => {
    log('renderer page loaded')
    bootLog('renderer page loaded')
  })

  /*
   * 先登记「自己那一页」，再加载。
   *
   * 登记而不是让 util/internalPage.ts 自己猜路径：脚本直接跑 out/main/index.js 时
   * app 路径不是仓库根，猜出来的 file:// 与真实加载地址对不上，会把正常 IPC 全拒。
   * 这里用 pathToFileURL 造出与 loadFile 内部完全相同的 URL，两侧永远一致。
   */
  const rendererUrl =
    is.dev && process.env['ELECTRON_RENDERER_URL']
      ? process.env['ELECTRON_RENDERER_URL']
      : pathToFileURL(join(__dirname, '../renderer/index.html')).href
  registerInternalPageUrl(rendererUrl)
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(rendererUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  if (smoke) {
    void import('../smoke').then((m) => m.runSmoke(win))
  }
  return win
}
