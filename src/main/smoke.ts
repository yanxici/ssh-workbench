import { app, BrowserWindow } from 'electron'
import { approveForceClose } from './window/closeGuard'
import { collectIconProbe, createSmokeContext, reportSmoke } from './smoke/context'
import { runCommandCenterProbes } from './smoke/commandCenter'
import { runShellTabsProbes } from './smoke/shellTabs'
import { runActivityLayoutProbes } from './smoke/activityLayout'
import { runRailAndStressProbes } from './smoke/railAndStress'

/**
 * 冒烟自检：--smoke / SSHW_SMOKE=1 启动 → 渲染完成后截图与 DOM 断言 →
 * 写结果文件（userData + cwd 双落盘）→ 退出。
 *
 * 从 main/index.ts 原样搬出后，按探针阶段拆至 src/main/smoke/*.ts，
 * 本文件仅保留入口编排、生命周期监听与超时兜底，不改变执行顺序与上报结构。
 */

export function runSmoke(win: BrowserWindow): void {
  let finished = false
  const finish = (fn: () => void): void => {
    if (finished) return
    finished = true
    fn()
    approveForceClose(win)
    app.quit()
  }

  const ctx = createSmokeContext(win)

  win.webContents.once('did-finish-load', () => {
    setTimeout(() => {
      void (async () => {
        try {
          const commandCenterResults = await runCommandCenterProbes(ctx)
          const shellTabsResults = await runShellTabsProbes(ctx)
          const activityLayoutResults = await runActivityLayoutProbes(ctx)
          const railAndStressResults = await runRailAndStressProbes(ctx)
          const iconProbe = collectIconProbe()

          await ctx.clickActivity('连接')
          await ctx.settle(250)

          finish(() =>
            reportSmoke('ok', {
              ...commandCenterResults,
              ...shellTabsResults,
              ...activityLayoutResults,
              ...railAndStressResults,
              iconProbe
            })
          )
        } catch (err) {
          finish(() => reportSmoke('capture-failed', { error: String(err) }))
        }
      })()
    }, 2500)
  })

  win.webContents.on('did-fail-load', (_e, code, desc) => {
    finish(() => reportSmoke('load-failed', { code, desc }))
  })

  // 兜底：整条交互回归（含多次截图与拖拽等待）约 20s，留足余量
  /*
   * 兜底超时。原来是 60s —— 加上压测（约 3s）之后不够用了，偶尔会打 timeout
   * 而不是真正的失败。放宽到 150s：这个值只需要「明显大于正常流程耗时」，
   * 卡死时仍然能在两分半内退出，不至于让 CI 无限等。
   */
  setTimeout(
    () => finish(() => reportSmoke('timeout', { reason: '冒烟流程未在 150s 内完成' })),
    150000
  )
}
