import { app } from 'electron'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TerminalRenderer } from '@shared/types'
import { ensureElectronCacheGuard } from './electronCacheGuard'

export interface StartupPrefs {
  softwareRender: boolean
  darkBg: boolean
  terminalRenderer: TerminalRenderer
}

/* ------------------------------------------------------------------ *
 *  启动日志与全局异常 —— 排查"静默退出"的关键抓手
 * ------------------------------------------------------------------ */

export function log(...args: unknown[]): void {
  process.stdout.write(`[main] ${args.map(String).join(' ')}\n`)
}

/** 启动诊断日志（仅冒烟模式写文件，避免正常使用时累积；也用于无人工验证启动流程） */
export function bootLog(...args: unknown[]): void {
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

export function installGlobalErrorHandlers(): void {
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
    void import('../perfProbe').then((m) => m.startPerfProbe())
  }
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
export function readStartupPrefsSync(): StartupPrefs {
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

export function applyPreReadyFlags(): StartupPrefs {
  // 跨 Electron 主版本升级时需在 app.whenReady() 之前同步清掉旧渲染缓存，避免无窗口启动
  try {
    const cacheGuard = ensureElectronCacheGuard(app.getPath('userData'))
    if (cacheGuard.removedDirs.length > 0) {
      bootLog(
        `electron cache guard cleaned (${cacheGuard.previousMajor ?? 'legacy'} -> ${cacheGuard.currentMajor ?? 'unknown'}):`,
        cacheGuard.removedDirs.join(', ')
      )
    }
  } catch (err) {
    // 守卫容错：绝不阻断应用启动
    console.warn('[main] electron cache guard unexpected error:', err)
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
  return startupPrefs
}
