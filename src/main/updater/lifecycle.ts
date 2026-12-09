import { app } from 'electron'
import type { AppUpdater, UpdateInfo } from 'electron-updater'
import type { UpdateStatus } from '@shared/types'
import { DEV_ENABLED, assertFeedUrl, getAutoUpdater, isPortable, readNotes } from './helpers'
import { checkForUpdates } from './operations'
import {
  abortActiveProbe,
  applyMirror,
  applyProxy,
  cancelDownload,
  fail,
  rt,
  setPhase
} from './state'

export interface InitUpdaterOptions {
  log: (...args: unknown[]) => void
  broadcast: (status: UpdateStatus) => void
  /** 启动后延迟多久做第一次检查（毫秒），默认 8 秒 */
  initialDelayMs?: number
  /** 自动检查的偏好 */
  autoCheck?: boolean
  /** 检查到更新是否自动下载 */
  autoDownload?: boolean
  /** 更新专用代理 */
  proxyUrl?: string
  /** 更新通道 / 镜像源（见 UpdatePrefs.mirror）；留空走自动多通道 */
  mirror?: string
}

/**
 * 初始化更新器。必须在 app ready 之后调用。
 *
 * 返回的 teardown 用于测试/重载时解绑，正常生命周期里不需要调用。
 */
export function initUpdater(options: InitUpdaterOptions): () => void {
  rt.log = options.log
  rt.broadcast = options.broadcast
  rt.state.currentVersion = app.getVersion()

  const enabled = app.isPackaged || DEV_ENABLED
  if (!enabled) {
    // 源码态直接跑 `electron .`：没有 app-update.yml，也没有可升级的目标。
    // 保留 idle 状态，渲染层就不显示任何更新相关 UI。
    rt.log('[updater] disabled (not packaged). set SSHWB_UPDATE_DEV=1 to force')
    return () => undefined
  }

  if (rt.initialized) return () => undefined
  rt.initialized = true
  const autoUpdater = getAutoUpdater()
  type UpdateEvent = Parameters<AppUpdater['on']>[0]
  const bound: Array<[UpdateEvent, (...args: never[]) => void]> = []

  if (DEV_ENABLED && !app.isPackaged) {
    autoUpdater.forceDevUpdateConfig = true
  }

  // 始终由本模块自己触发 downloadUpdate()，确保走多通道回退逻辑
  rt.autoDownloadPref = options.autoDownload === true
  rt.autoCheckPref = options.autoCheck !== false
  autoUpdater.autoDownload = false
  autoUpdater.autoInstallOnAppQuit = !isPortable()
  autoUpdater.allowPrerelease = false
  autoUpdater.allowDowngrade = false
  autoUpdater.disableWebInstaller = true

  // logger 默认往文件写，这里接到主进程日志里，排障时一个日志面板能看到全部
  autoUpdater.logger = {
    info: (...args: unknown[]) => rt.log('[updater]', ...args),
    warn: (...args: unknown[]) => rt.log('[updater][warn]', ...args),
    error: (...args: unknown[]) => rt.log('[updater][error]', ...args),
    debug: () => undefined
  }

  const bind = <A extends unknown[]>(event: UpdateEvent, fn: (...args: A) => void): void => {
    autoUpdater.on(event, fn)
    bound.push([event, fn as never])
  }

  bind('checking-for-update', () => {
    if (rt.silentResync || rt.activeCheckGen !== rt.checkGen) return
    setPhase('checking', { error: undefined })
  })

  bind('update-available', (info: UpdateInfo) => {
    if (rt.silentResync || rt.activeCheckGen !== rt.checkGen) return
    const ctx = rt.probingContext
    rt.log('[updater] available:', info.version, ctx ? `(${ctx.label})` : '')
    setPhase('available', {
      latestVersion: info.version,
      releaseNotes: readNotes(info, ctx?.fallbackNotes),
      sourceLabel: ctx?.label ?? rt.state.sourceLabel,
      error: undefined,
      percent: undefined,
      transferred: undefined,
      total: undefined
    })
  })

  bind('update-not-available', (info: UpdateInfo) => {
    if (rt.silentResync || rt.activeCheckGen !== rt.checkGen) return
    const ctx = rt.probingContext
    rt.log('[updater] up to date:', info.version, ctx ? `(${ctx.label})` : '')
    setPhase('idle', {
      latestVersion: info.version,
      sourceLabel: ctx?.label ?? rt.state.sourceLabel,
      error: undefined,
      percent: undefined,
      transferred: undefined,
      total: undefined
    })
  })

  bind(
    'download-progress',
    (p: { percent: number; transferred: number; total: number; bytesPerSecond: number }) => {
      if (rt.silentResync || !rt.downloadToken) return
      setPhase('downloading', {
        percent: Math.max(0, Math.min(100, p.percent)),
        transferred: p.transferred,
        total: p.total,
        bytesPerSecond: p.bytesPerSecond
      })
    }
  )

  bind('update-downloaded', (info: UpdateInfo) => {
    if (rt.silentResync || !rt.downloadToken) return
    rt.log('[updater] downloaded:', info.version)
    setPhase('downloaded', {
      latestVersion: info.version,
      percent: 100,
      releaseNotes: readNotes(info) ?? rt.state.releaseNotes,
      error: undefined
    })
  })

  bind('error', (err: Error) => {
    if (rt.suppressErrorCount > 0 || rt.silentResync) return
    if (rt.activeCheckGen !== rt.checkGen && !rt.downloadToken) return
    fail(err)
  })

  /* 发布源放在事件注册之后设置，非法地址也要落到可见的错误状态。 */
  rt.envOverrideUrl = (process.env['SSHWB_UPDATE_URL'] ?? '').trim()
  if (rt.envOverrideUrl) {
    const rejected = assertFeedUrl(rt.envOverrideUrl, rt.log)
    if (rejected !== null) {
      rt.log('[updater] env feed rejected:', rt.envOverrideUrl)
      setPhase('error', { error: rejected })
    } else {
      rt.log('[updater] feed overridden:', rt.envOverrideUrl)
    }
  } else {
    rt.currentMirror = (options.mirror ?? '').trim()
    rt.log('[updater] mirror pref:', rt.currentMirror || 'auto')
  }

  applyProxy(options.proxyUrl)

  // 首次检查延后：启动瞬间窗口还在建、渲染层还没订阅事件，
  // 立刻检查的话状态推送会全部丢掉，用户看不到「有新版」。
  if (rt.autoCheckPref) {
    const delay = options.initialDelayMs ?? 8000
    rt.checkTimer = setTimeout(() => {
      rt.checkTimer = null
      void checkForUpdates()
    }, delay)
    // 定时器不该阻止进程退出
    rt.checkTimer.unref?.()
  }

  return () => {
    if (rt.checkTimer) {
      clearTimeout(rt.checkTimer)
      rt.checkTimer = null
    }
    for (const [event, fn] of bound) autoUpdater.removeListener(event, fn)
    bound.length = 0
    rt.currentMirror = ''
    rt.currentProxyUrl = ''
    rt.envOverrideUrl = ''
    rt.autoCheckPref = true
    rt.autoDownloadPref = false
    rt.proxyReady = Promise.resolve()
    rt.activeAttempt = null
    rt.checkGen++
    rt.activeCheckGen = null
    rt.probingContext = null
    rt.suppressErrorCount = 0
    abortActiveProbe()
    cancelDownload()
    rt.downloadToken = undefined
    rt.initialized = false
  }
}

/**
 * 运行期应用偏好改动。
 *
 * 用户在设置里把「启动时自动检查」从关改成开，或切换了更新通道，
 * 如果只写进配置文件、等下次启动才生效，当下这一会话就永远停在旧结果 ——
 * 这里立刻补一次检查（延后 2 秒，避开设置面板刚关的动画）。
 */
export function applyUpdatePrefs(prefs: {
  autoCheck?: boolean
  autoDownload?: boolean
  proxyUrl?: string
  mirror?: string
}): void {
  if (prefs.proxyUrl !== undefined) applyProxy(prefs.proxyUrl)
  if (!rt.initialized) return

  // 换源要在「是否已有结果」的判断之前：换源会把状态重置成 idle，
  // 顺序反了就会出现「换了镜像但这一会话再也不检查」。
  if (prefs.mirror !== undefined) applyMirror(prefs.mirror)

  if (prefs.autoDownload !== undefined) {
    rt.autoDownloadPref = prefs.autoDownload === true
  }
  if (prefs.autoCheck !== undefined) {
    rt.autoCheckPref = prefs.autoCheck !== false
  }

  if (rt.checkTimer) {
    clearTimeout(rt.checkTimer)
    rt.checkTimer = null
  }
  if (!rt.autoCheckPref) {
    rt.log('[updater] auto check disabled')
    return
  }
  // 已经查过（有结果）就不重复查：用户改开关的时刻不该再打一次网络请求
  if (rt.state.phase !== 'idle') {
    rt.log('[updater] auto check enabled, already has result:', rt.state.phase)
    return
  }
  rt.checkTimer = setTimeout(() => {
    rt.checkTimer = null
    void checkForUpdates()
  }, 2000)
  rt.checkTimer.unref?.()
}
