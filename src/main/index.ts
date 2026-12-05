import { app, BrowserWindow, Menu, shell } from 'electron'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { is, optimizer } from '@electron-toolkit/utils'
import { IPC } from '@shared/ipc'
import type { TerminalRenderer } from '@shared/types'
import { registerAllIpc } from './ipc'
import { getSettings, listConnections, seedCommandsIfNeeded } from './store/repository'
import { updateSettings } from './app/settingsService'
import { batchRunner } from './ssh/batchExec'
import { diagnosticsRunner } from './ssh/diagnostics'
import { firmwareOps } from './ssh/firmware'
import { metricsSampler } from './ssh/metrics'
import { netScanner } from './ssh/netScan'
import { initUpdater, registerDeferredUpdaterInit } from './updater'
import { tftpServer } from './tftp/server'
import { sessionManager } from './ssh/sessionManager'
import { loadSsh2 } from './ssh/ssh2Loader'
import { recorder } from './ssh/recorder'
import { JsonStore } from './store/jsonStore'
import { SerialWatcher } from './transport/serialWatcher'
import { setSerialWatcher, getSerialWatcher } from './transport/serialWatcherHolder'
import { sftpManager } from './ssh/sftpManager'
import { tunnelManager } from './ssh/portForward'
import { getMainWindow, sendToMainWindow, setMainWindow } from './windowRef'
import { setRecordChangeHandler, sweepStale } from './store/transferRecord'
import { closeAllCastLogs } from './store/castLogStore'
import { onTransferProgress } from './window/taskbar'
import { pickIconPath } from './window/icon'
import { configureWindowsAppUserModelId } from './window/appUserModelId'
import { isWebUrl } from './util/urlGuard'
import { isInternalPageUrl, registerInternalPageUrl } from './util/internalPage'

/* ------------------------------------------------------------------ *
 *  启动日志与全局异常 —— 排查"静默退出"的关键抓手
 * ------------------------------------------------------------------ */

function log(...args: unknown[]): void {
  process.stdout.write(`[main] ${args.map(String).join(' ')}\n`)
}

/** 启动诊断日志（仅冒烟模式写文件，避免正常使用时累积；也用于无人工验证启动流程） */
function bootLog(...args: unknown[]): void {
  if (process.env.SSHW_SMOKE !== '1' && !process.argv.includes('--smoke')) return
  const line = `[${new Date().toISOString()}] ${args.map(String).join(' ')}\n`
  try {
    appendFileSync(join(app.getPath('userData'), 'boot.log'), line)
  } catch {
    /* ignore */
  }
  try {
    appendFileSync(join(process.cwd(), 'boot.log'), line)
  } catch {
    /* ignore */
  }
}

process.on('uncaughtException', (err) => {
  console.error('[main] uncaughtException:', err)
  bootLog('uncaughtException:', String(err))
})
process.on('unhandledRejection', (reason) => {
  console.error('[main] unhandledRejection:', reason)
  bootLog('unhandledRejection:', String(reason))
})

log('boot: module loaded')
bootLog('boot: module loaded')

// 性能基准探针：只有显式设置 PORTIX_BENCH_PROBE=1 才动态加载，
// 正常启动不引入 perf_hooks / 额外定时器。
if (process.env.PORTIX_BENCH_PROBE === '1') {
  void import('./perfProbe').then((m) => m.startPerfProbe())
}

// 终端工具用 canvas 渲染，无需 GPU 加速；禁用可避免远程桌面/虚拟机/老机器上的
// GPU 进程崩溃（GPU 崩溃会导致整个应用退出），对技术支持场景的稳定性至关重要。
/*
 * 是否强制软件渲染。
 *
 * 关键约束：`disableHardwareAcceleration()` 必须在 whenReady 之前**同步**调用，
 * 而 getGPUInfo 是异步的 —— 所以这里只能同步读一次 settings.json。
 * 读文件失败（首次启动/文件损坏）一律当 false，保持硬件加速。
 *
 * 为什么不改成异步：Electron 在 app ready 之后再调用该 API 会抛错且不生效。
 */
function readStartupPrefsSync(): {
  softwareRender: boolean
  darkBg: boolean
  terminalRenderer: TerminalRenderer
} {
  try {
    const p = join(app.getPath('userData'), 'data', 'settings.json')
    const raw = readFileSync(p, 'utf-8')
    const parsed = JSON.parse(raw) as {
      theme?: string
      experimental?: { softwareRender?: boolean; terminalRenderer?: TerminalRenderer }
    }
    const rawRenderer = parsed?.experimental?.terminalRenderer
    const terminalRenderer: TerminalRenderer =
      rawRenderer === 'webgl' || rawRenderer === 'auto' ? rawRenderer : 'dom'
    return {
      softwareRender: parsed?.experimental?.softwareRender === true,
      darkBg: parsed?.theme === 'dark',
      terminalRenderer
    }
  } catch {
    return { softwareRender: false, darkBg: false, terminalRenderer: 'dom' }
  }
}

const startupPrefs = readStartupPrefsSync()
const softwareRender = startupPrefs.softwareRender
// 默认 DOM 渲染不拉起空转 GPU 进程（可省 ~50-90 MB 内存）；选择 WebGL 或自动且未强制软渲染时保留硬件加速
if (softwareRender || startupPrefs.terminalRenderer === 'dom') {
  app.disableHardwareAcceleration()
  if (softwareRender) bootLog('software render forced by settings.experimental.softwareRender')
  else bootLog('hardware acceleration disabled for default DOM renderer')
}

// 禁用桌面单页应用无需的浏览器特性与磁盘 HTTP 缓存，压低常驻进程与内存开销
app.commandLine.appendSwitch(
  'disable-features',
  'SpareRendererForSitePerProcess,BackForwardCache,Translate,OptimizationHints'
)
app.commandLine.appendSwitch('disk-cache-size', '1')

/* ------------------------------------------------------------------ *
 *  窗口
 * ------------------------------------------------------------------ */


/** 冒烟自检：--smoke / SSHW_SMOKE=1 启动 → 渲染完成后截图 → 写结果文件（userData + cwd 双落盘）→ 退出 */


function createWindow(): BrowserWindow {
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
     * sandbox:false 是既定决策（preload 需要 Node API），保持不变。
     */
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  setMainWindow(win)
  win.on('ready-to-show', () => win.show())
  win.on('closed', () => setMainWindow(null))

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

  if (process.argv.includes('--smoke') || process.env.SSHW_SMOKE === '1') {
    void import('./smoke').then((m) => m.runSmoke(win))
  }
  return win
}

/* ------------------------------------------------------------------ *
 *  生命周期
 * ------------------------------------------------------------------ */

const gotLock = app.requestSingleInstanceLock()
bootLog('requestSingleInstanceLock:', String(gotLock))
if (!gotLock) {
  log('another instance holds the lock, exiting')
  bootLog('no lock, exiting')
  app.quit()
} else {
  app.on('second-instance', () => {
    const existing = getMainWindow()
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.focus()
    }
  })

  void app.whenReady().then(() => {
    log('app ready')
    bootLog('app ready')
    const appliedAumid = configureWindowsAppUserModelId()
    log('aumid:', appliedAumid ?? 'skipped (unpacked/no matching Start Menu shortcut)')
    app.on('browser-window-created', (_, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    app.on('child-process-gone', (_event, details) => {
      console.error('[main] child process gone:', details)
      /*
       * 自愈式降级：GPU 进程连续崩说明这台机器的显卡/驱动不可靠（远程桌面、老显卡、
       * 虚拟机的半虚拟化驱动都常见）。这时继续用硬件加速只会反复崩。
       *
       * 做法：把 settings.experimental.softwareRender 置 true 并落盘 —— 下次启动
       * 在 whenReady 之前就关掉硬件加速，终端自动回落到 DOM 渲染。
       *
       * 为什么只认 type === 'GPU'：渲染进程崩溃（OOM、页面异常）与显卡无关，
       * 不该由它触发全局降级。
       */
      // clean-exit 是窗口关闭时 GPU 进程的正常退出，不是崩溃；
      // 把它当成崩溃会把 softwareRender 永久置 true，之后所有用户都掉进
      // DOM 渲染（终端在大量输出时明显卡顿），而且再也不会自动恢复。
      if (details.type !== 'GPU' || details.reason === 'clean-exit') return
      void (async () => {
        try {
          const cur = await getSettings()
          if (cur.experimental?.softwareRender === true) return
          await updateSettings({ experimental: { ...cur.experimental, softwareRender: true } })
          console.error('[main] GPU crashed; software rendering will be used on next launch')
        } catch (e) {
          console.error('[main] failed to persist software render flag:', e)
        }
      })()
    })

    // 无边框自绘标题栏：去掉默认菜单（菜单的加速键也一并不存在，属预期）
    Menu.setApplicationMenu(null)

    // 首次运行的命令种子改为并发执行、不阻塞建窗；listCommands() 会等待在途种子完成，无竞态
    void seedCommandsIfNeeded()
      .then(() => {
        log('seed commands done')
        bootLog('seed commands done')
      })
      .catch((err) => {
        console.error('[main] seed commands failed:', err)
      })

    sessionManager.setHandlers({
      onData: (sessionId, data) =>
        sendToMainWindow(IPC.EVT_SESSION_DATA, {
          sessionId,
          data
        }),
      onStatus: (sessionId, status, error, phase) =>
        sendToMainWindow(IPC.EVT_SESSION_STATUS, { sessionId, status, error, phase }),
      onLatency: (sessionId, ms) =>
        sendToMainWindow(IPC.EVT_SESSION_LATENCY, { sessionId, ms }),
      /*
       * trzsz 传输状态。
       *
       * 只发状态条需要的那几个字段，不发进度条文本 —— 进度条本身是普通终端输出，
       * 已经在 onData 里下发了。两条路分开的好处是重绘频率互不影响。
       */
      onTrzszState: (sessionId, state) =>
        sendToMainWindow(IPC.EVT_TRZSZ_STATE, { sessionId, ...state }),
      /*
       * ZMODEM 协议已经在主进程里跑完，渲染层只拿状态与确认请求。
       * 不把协议字节再塞回 IPC —— 这正是本次要移除的每帧 base64 冗余。
       */
      onZmodemState: (state) => sendToMainWindow(IPC.EVT_ZMODEM_STATE, state),
      onZmodemConfirm: (event) => sendToMainWindow(IPC.EVT_ZMODEM_CONFIRM, event)
    })

    /*
     * 注入 SFTP 预挂载：SSH 一连接就在后台把 SFTP 子系统挂好。
     * 放在这里是因为 sessionManager 与 sftpManager 互相 import，
     * 只有在两者都完成模块初始化之后才能安全地建立这条引用。
     */
    sessionManager.setSftpPrewarm((sessionId) => sftpManager.prewarm(sessionId))
    sessionManager.setProbeBusyChecker((sessionId) => sftpManager.hasActiveReadStream(sessionId))

    // 自动重连进度转发到渲染层（标签栏显示倒计时/重试次数）
    sessionManager.setReconnectHandler((event) => {
      sendToMainWindow(IPC.EVT_RECONNECT, event)
    })

    sftpManager.setProgressHandler((event) => {
      sendToMainWindow(IPC.EVT_TRANSFER_PROGRESS, event)
      // 聚合逻辑（进/出 Map、算进度）全在 window/taskbar.ts，
      // 这里只负责把事件转发给渲染层再喂给它。
      onTransferProgress(event)
    })

    /*
     * 文件通道降级通知。
     *
     * 会话确认走 shell 兼容通道时推给渲染层落一个角标 —— 用户至少要知道
     * 此刻的「上传/下载」不是 SFTP 语义（没有远端跳过判断、没有 mtime 保留）。
     */
    sftpManager.setModeHandler((event) => {
      sendToMainWindow(IPC.EVT_SFTP_MODE, event)
    })

    tunnelManager.setStatusHandler((info) => {
      sendToMainWindow(IPC.EVT_TUNNEL_STATUS, info)
    })

    diagnosticsRunner.setProgressHandler((event) => {
      sendToMainWindow(IPC.EVT_DIAG_PROGRESS, event)
    })

    batchRunner.setProgressHandler((event) => {
      sendToMainWindow(IPC.EVT_BATCH_PROGRESS, event)
    })

    metricsSampler.setEventHandler((event) => {
      sendToMainWindow(IPC.EVT_METRICS, event)
    })

    firmwareOps.setLogHandler((event) => {
      sendToMainWindow(IPC.EVT_FW_LOG, event)
    })

    // 内置 TFTP 服务端：刷 7628 时 U-Boot 的 RRQ / 重传 / 完成都从这里出去，
    // 串口引导条靠它显示现场排错信息
    tftpServer.setLogHandler((event) => {
      sendToMainWindow(IPC.EVT_TFTP_LOG, event)
    })

    netScanner.setProgressHandler((event) => {
      sendToMainWindow(IPC.EVT_DISCOVER_PROGRESS, event)
    })

    /*
     * 会话关闭：清理其上的 SFTP 通道、运行中的隧道与监控。
     *
     * reason 由 sessionManager 同步判定（byUser / willReconnect）后传进来 ——
     * 隧道的去留完全取决于这两值：还能重连就挂起等恢复，用户自己关了就停止。
     * 下游拿不到 record，也没法事后从重连状态反推（那条记录已经删了）。
     */
    sessionManager.setOnClosed((sessionId, reason) => {
      /*
       * 这里是「瞬时断网」与「真的关了」的分水岭。
       *
       * teardown 每次掉线都会触发本钩子，包括开了自动重连的闪断。
       * 之前一律 closeSession()，等于把正在续传的大文件当场 cancelTransfer ——
       * .part 被删、任务落 canceled，断点续传 100% 失效。
       * 还能重连就只丢通道缓存（clearSession），传输任务留着等 recoverChannel 续上；
       * 真的不重连了才关掉它们。
       */
      if (reason.willReconnect) sftpManager.clearSession(sessionId)
      else sftpManager.closeSession(sessionId)
      tunnelManager.onSessionClosed(sessionId, reason)
      metricsSampler.onSessionClosed(sessionId)
    })

    /*
     * 会话连上（含自动重连成功）：恢复挂起的隧道 + 拉起绑定该连接的 autoStart 隧道。
     * 放在下一个事件循环里跑：这条钩子处在建连路径的同步段，
     * 里面要等 waitUntilReady / 拉隧道配置，同步执行会把建连卡住。
     */
    sessionManager.setOnConnected((sessionId, connectionId, isReconnect) => {
      void tunnelManager.onSessionConnected(sessionId, connectionId, isReconnect)
    })

    // 重连彻底放弃（次数用尽 / 配置关闭 / 用户取消）：给挂起的隧道一个结局
    sessionManager.setOnReconnectGaveUp((sessionId) => {
      // 重连彻底放弃才是「这活不干了」：暂停中的传输必须收到终态，
      // 否则任务栏进度条永远卡在中间值（没有别人会再发终态事件）
      sftpManager.closeSession(sessionId)
      tunnelManager.onReconnectGaveUp(sessionId)
    })

    /*
     * 传输记录变更信号。
     *
     * 主进程落盘后只发一条「变了」的信号（300ms 节流在 store 里做），
     * 面板收到就重拉列表 —— 不广播内容，避免渲染层维护一份
     * 与磁盘可能不同步的镜像。
     */
    setRecordChangeHandler(() => {
      sendToMainWindow(IPC.EVT_TRANSFER_RECORD_CHANGED)
    })

    /*
     * 清理上一次运行遗留的僵尸记录。
     *
     * 入队时写一条 running，只在状态跃迁时更新。进程被强杀/崩溃时那条记录
     * 就永远停在 running —— 面板上会显示成「还在传」，实际什么都没在传。
     * 启动时统一改判为 interrupted（可重试），是唯一一个「事后可确定」的时刻。
     */
    void sweepStale().catch((e) => {
      console.error('[main] sweep transfer records failed:', e)
    })

    registerAllIpc()
    log('ipc registered')
    bootLog('ipc registered')

    /*
     * 串口热插拔监听：只先挂好实例引用，不把 serialport 的原生加载（~290ms）堵在 createWindow() 之前。
     *
     * 实际启动时机分两条路：
     *   1. 窗口加载完成并空闲 1.5s 后，若用户配置表里存在串口连接，再自动启动后台热插拔轮询；
     *   2. 纯 SSH 用户在点开连接编辑器 / 刷新串口列表时由 ipc/serial.ts 按需拉起。
     * 这样既不耽误串口设备的自动恢复，也不让纯 SSH 用户承担 ~290ms 冷启动与常驻轮询开销。
     */
    const serialWatcher = new SerialWatcher({
      onPorts: (ports) => {
        sendToMainWindow(IPC.EVT_SERIAL_PORTS, ports)
        // 设备插回来了：让挂起的串口会话自己恢复（内部按 USB 身份匹配端口）
        void sessionManager.resumeSerialSessions()
      }
    })
    setSerialWatcher(serialWatcher)

    const runUpdaterInit = async (): Promise<void> => {
      try {
        const settings = await getSettings()
        initUpdater({
          log,
          broadcast: (status) => {
            sendToMainWindow(IPC.EVT_UPDATE_STATUS, status)
          },
          autoCheck: settings.update?.autoCheck !== false,
          autoDownload: settings.update?.autoDownload === true,
          proxyUrl: settings.update?.proxyUrl,
          mirror: settings.update?.mirror,
          // 窗口就绪后再延迟 1.5s 初始化，把剩余等待对齐到约 8s 首次检查
          initialDelayMs: 6500
        })
        bootLog('updater initialized')
      } catch (err) {
        log('[updater] init failed:', err instanceof Error ? err.message : String(err))
        bootLog('updater init failed')
      }
    }
    registerDeferredUpdaterInit(runUpdaterInit)

    const win = createWindow()
    log('window created')
    bootLog('window created')

    /*
     * 非首屏后台初始化统一挪到渲染层首次加载完成后再延后执行，
     * 避免 electron-updater 与 serialport 的加载与首屏渲染争抢主线程与磁盘 I/O。
     */
    win.webContents.once('did-finish-load', () => {
      const deferredTimer = setTimeout(() => {
        /*
         * 首屏空闲时把 ssh2 的 ~270ms 冷加载提前吃掉，第一次点连接
         * 不再等。放在延迟定时器里，开窗路径本身仍是零拖慢。
         */
        try {
          loadSsh2()
        } catch (err) {
          log(`ssh2 preload failed: ${String(err)}`)
        }
        void runUpdaterInit()
        void listConnections()
          .then((conns) => {
            if (!conns.some((c) => c.kind === 'serial')) return
            return serialWatcher
              .start()
              .then((ports) => log(`serial watcher started, ${ports.length} port(s)`))
          })
          .catch((err) => log(`serial watcher failed: ${String(err)}`))
      }, 1500)
      deferredTimer.unref?.()
    })

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  /*
   * 退出清理。
   *
   * 原来只在 window-all-closed 里停串口轮询和 TFTP，会话一条都没关：
   *   - recorder 的 .cast/.log 文件流没 flush 也没 close，内容可能缺尾巴，
   *     且 Windows 上进程退出时文件锁要靠系统回收；
   *   - SSH 连接、SFTP 通道、-L/-D 端口监听、远端 forwardIn 全都随进程消失，
   *     远端那侧要等 TCP 超时才知道对端没了；
   *   - 资源监控的 setInterval 一直在跑，退出过程中还会去 exec 命令。
   * 关会话走 sessionManager.close()，它内部会依次停 recorder、SFTP、
   * 隧道与监控，和用户手动关标签是同一条路径。
   *
   * 放在 before-quit 而不是 window-all-closed：macOS 上关窗不退出应用，
   * 那时把所有会话掐掉是行为改变；只有真要退出时才清理。
   * 用一次性标志兜住 —— before-quit 在退出被取消后还能再次触发。
   */
  let runtimeCleaned = false
  const cleanupRuntime = (): void => {
    if (runtimeCleaned) return
    runtimeCleaned = true
    // closeAll 而不是遍历 list()：重连中的标签、等设备插回的串口、还在读配置的
    // open() 都不在 sessions 里，list() 看不到它们
    sessionManager.closeAll(true)
    // 停掉串口轮询：它的 timer 已 unref，但显式停一次能让退出路径更干净，
    // 也避免退出过程中还去枚举设备（Windows 上会短暂占用句柄）
    getSerialWatcher()?.stop()
    // TFTP 持有 69 端口和文件句柄，退出必须关；否则下次启动会报端口被占用
    tftpServer.stop()
    // 回放索引持有文件句柄与 Rust 堆；退出前显式归还，不依赖 GC
    closeAllCastLogs()
  }

  /*
   * 退出前必须等写盘落地：JsonStore 的 rename、录屏流、文本日志都在异步缓冲里。
   * 同步 cleanupRuntime() 之后立刻 app.quit()，最后几秒的终端输出与刚改的
   * 设置会直接丢掉。这里 preventDefault 一次 → 等收尾（最多 1.5s，卡住的
   * 流不能把应用挂住）→ 再次 quit。
   *
   * 三态而不是一个布尔：旧的 2 态在刷盘还没结束时就置了 true，此时
   * window-all-closed 会再触发一次 before-quit，那一次不 preventDefault，
   * 进程被直接强杀 —— 刷盘白等，cleanupRuntime 也没跑。只有 'ready'
   * 才放行真正的退出。
   */
  type QuitPhase = 'idle' | 'flushing' | 'ready'
  let quitPhase: QuitPhase = 'idle'
  app.on('before-quit', (event) => {
    bootLog('before-quit fired')
    if (quitPhase === 'ready') return
    event.preventDefault()
    if (quitPhase === 'flushing') return
    quitPhase = 'flushing'

    // 先起录屏收尾：stopAllAndFlush 内部要等 stream 的 close，不能排在超时之后
    const recFlush = recorder.stopAllAndFlush().catch((e) => {
      console.error('[main] recorder flush on quit failed:', e)
    })
    // 然后才关会话：关会话会写 transfer-records.json 之类的新数据，
    // 这些写入必须落在下面的 JsonStore.flushAll() 里，顺序反了就丢
    cleanupRuntime()
    void (async () => {
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.all([recFlush, JsonStore.flushAll()]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 1500)
          })
        ])
      } catch (e) {
        console.error('[main] flush on quit failed:', e)
      }
      // 收尾先完成时把超时定时器拆掉，否则它会把事件循环多挂 1.5 秒
      if (timer) clearTimeout(timer)
      quitPhase = 'ready'
      app.quit()
    })()
  })

  app.on('window-all-closed', () => {
    bootLog('window-all-closed fired')
    if (process.platform !== 'darwin') app.quit()
  })
}
