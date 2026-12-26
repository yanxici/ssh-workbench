import type { BrowserWindow } from 'electron'
import { IPC } from '@shared/ipc'
import { ensureSeeded, getSettings, listConnections } from '../store/repository'
import {
  onStoreNotice,
  onStoreWriteError,
  type StoreNoticePayload
} from '../store/jsonStore'
import { batchRunner } from '../ssh/batchExec'
import { diagnosticsRunner } from '../ssh/diagnostics'
import { firmwareOps } from '../ssh/firmware'
import { metricsSampler } from '../ssh/metrics'
import { netScanner } from '../ssh/netScan'
import { initUpdater, registerDeferredUpdaterInit } from '../updater'
import { tftpServer } from '../tftp/server'
import { sessionManager } from '../ssh/sessionManager'
import { loadSsh2 } from '../ssh/ssh2Loader'
import { SerialWatcher } from '../transport/serialWatcher'
import { setSerialWatcher } from '../transport/serialWatcherHolder'
import { sftpManager } from '../ssh/sftpManager'
import { tunnelManager } from '../ssh/portForward'
import { sendToMainWindow } from '../windowRef'
import { setRecordChangeHandler, sweepStale } from '../store/transferRecord'
import { refreshWindowsAppUserModelIdDeferred } from '../window/appUserModelId'
import { onTransferProgress } from '../window/taskbar'
import { bootLog, log } from './logging'

export interface DeferredServices {
  serialWatcher: SerialWatcher
  runUpdaterInit: () => Promise<void>
}

const MAX_BUFFERED_STORE_NOTICES = 64
let storeNoticeRendererReady = false
const bufferedStoreNotices: StoreNoticePayload[] = []

function emitStoreNotice(notice: StoreNoticePayload): void {
  sendToMainWindow(IPC.EVT_STORE_NOTICE, {
    kind: notice.kind,
    fileName: notice.fileName,
    code: notice.code
  })
}

export function enqueueOrEmitStoreNotice(notice: StoreNoticePayload): void {
  if (storeNoticeRendererReady) {
    emitStoreNotice(notice)
    return
  }
  if (bufferedStoreNotices.length < MAX_BUFFERED_STORE_NOTICES) {
    bufferedStoreNotices.push(notice)
  }
}

/** 窗口到达 dom-ready（preload 已挂载 IPC 监听）后一次性冲刷启动期缓存的存储通知 */
export function flushStoreNoticesOnDomReady(): void {
  storeNoticeRendererReady = true
  if (bufferedStoreNotices.length === 0) return
  const batch = bufferedStoreNotices.splice(0, bufferedStoreNotices.length)
  for (const notice of batch) emitStoreNotice(notice)
}

/** 窗口重建或关闭时恢复缓冲态，避免重载前丢通知 */
export function resetStoreNoticeDelivery(): void {
  storeNoticeRendererReady = false
}

/** 测试辅助：重置启动期存储通知缓冲状态 */
export function resetStoreNoticeBufferForTests(): void {
  storeNoticeRendererReady = false
  bufferedStoreNotices.length = 0
}

/** 接线各业务服务的事件广播与跨模块联动（不含 setProbeBusyChecker，保留在入口供静态守卫检查） */
export function wireServiceEvents(): void {
  sessionManager.setHandlers({
    onData: (sessionId, data) =>
      sendToMainWindow(IPC.EVT_SESSION_DATA, {
        sessionId,
        data
      }),
    onStatus: (sessionId, status, error, phase, cwd) =>
      sendToMainWindow(IPC.EVT_SESSION_STATUS, { sessionId, status, error, phase, cwd }),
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

  onStoreNotice((notice) => {
    enqueueOrEmitStoreNotice(notice)
  })

  onStoreWriteError((info) => {
    log('[store] debounced write failed:', info.fileName, info.code ?? '', info.error)
    bootLog('store write error:', info.fileName, info.code ?? '', info.error)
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
}

/** 挂好串口监听引用并登记延迟更新初始化器（均不阻塞首屏建窗） */
export function prepareDeferredServices(): DeferredServices {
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

  return { serialWatcher, runUpdaterInit }
}

/*
 * 非首屏后台初始化统一挪到渲染层首次加载完成后再延后执行，
 * 避免 electron-updater 与 serialport 的加载与首屏渲染争抢主线程与磁盘 I/O。
 */
export function scheduleDeferredServices(win: BrowserWindow, services: DeferredServices): void {
  win.webContents.once('did-finish-load', () => {
    const deferredTimer = setTimeout(() => {
      // 打包版 .lnk 磁盘扫描与首次命令种子延后到首屏加载完成后，避免抢占建窗与首屏 IPC
      void refreshWindowsAppUserModelIdDeferred()
        .then((resolved) => {
          log('aumid deferred:', resolved ?? 'skipped (unpacked/no matching Start Menu shortcut)')
          bootLog('aumid deferred:', resolved ?? 'skipped')
        })
        .catch((err) => {
          log(`aumid deferred failed: ${String(err)}`)
        })
      void ensureSeeded()
        .then(() => {
          log('seed commands done')
          bootLog('seed commands done')
        })
        .catch((err) => {
          console.error('[main] seed commands failed:', err)
        })
      /*
       * 首屏空闲时把 ssh2 的 ~270ms 冷加载提前吃掉，第一次点连接
       * 不再等。放在延迟定时器里，开窗路径本身仍是零拖慢。
       */
      try {
        loadSsh2()
      } catch (err) {
        log(`ssh2 preload failed: ${String(err)}`)
      }
      void services.runUpdaterInit()
      void listConnections()
        .then((conns) => {
          if (!conns.some((c) => c.kind === 'serial')) return
          return services.serialWatcher
            .start()
            .then((ports) => log(`serial watcher started, ${ports.length} port(s)`))
        })
        .catch((err) => log(`serial watcher failed: ${String(err)}`))
    }, 1500)
    deferredTimer.unref?.()
  })
}
