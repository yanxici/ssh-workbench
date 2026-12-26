import { app } from 'electron'
import { getSettings } from '../store/repository'
import { updateSettings } from '../app/settingsService'
import { tftpServer } from '../tftp/server'
import { sessionManager } from '../ssh/sessionManager'
import { recorder } from '../ssh/recorder'
import { JsonStore } from '../store/jsonStore'
import { flushRuntimeLog } from '../store/runtimeLog'
import { getSerialWatcher } from '../transport/serialWatcherHolder'
import { needsCloseApproval } from '../window/closeGuard'
import { getMainWindow } from '../windowRef'
import { closeAllCastLogs } from '../store/castLogStore'
import { bootLog } from './logging'

export function registerSecondInstanceHandler(): void {
  app.on('second-instance', () => {
    const existing = getMainWindow()
    if (existing) {
      if (existing.isMinimized()) existing.restore()
      existing.focus()
    }
  })
}

export function registerChildProcessGuard(): void {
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
}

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
export function registerQuitLifecycle(): void {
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
  let quitRequested = false
  const cancelQuit = (): void => {
    quitRequested = false
  }
  app.on('before-quit', (event) => {
    bootLog('before-quit fired')
    if (quitPhase === 'ready') return
    event.preventDefault()
    if (quitPhase === 'flushing') return
    const win = getMainWindow()
    if (win && needsCloseApproval(win, cancelQuit)) {
      quitRequested = true
      win.close()
      return
    }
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
          Promise.all([recFlush, JsonStore.flushAll(), flushRuntimeLog().catch(() => undefined)]),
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
    if (quitRequested || process.platform !== 'darwin') app.quit()
  })
}
