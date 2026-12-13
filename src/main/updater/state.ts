import { app, autoUpdater, session, shell } from 'electron'
import { approveForceClose } from '../window/closeGuard'
import { getMainWindow } from '../windowRef'
import type { CancellationToken } from 'electron-updater'
import type { UpdatePhase, UpdateStatus } from '@shared/types'
import { recordError } from '../store/errorLog'
import { MIRROR_PAGE, RELEASE_PAGE, type UpdateCandidateSpec } from '../updaterChannel'
import {
  NET_SESSION_NAME,
  errorMessage,
  getAutoUpdater,
  isPortable,
  redactUrl
} from './helpers'

export interface ActiveUpdateAttempt {
  candidates: UpdateCandidateSpec[]
  activeIndex: number
  version: string
  /** 来自一跳官方源（Gitee / GitHub）的可信 sha512，供回退到第三方代理时交叉校验 */
  trustedSha512?: string
}

export interface UpdaterRuntime {
  log: (...args: unknown[]) => void
  broadcast: (status: UpdateStatus) => void
  state: UpdateStatus
  initialized: boolean
  checkTimer: NodeJS.Timeout | null
  dismissedVersion: string | undefined
  currentMirror: string
  currentProxyUrl: string
  autoDownloadPref: boolean
  autoCheckPref: boolean
  envOverrideUrl: string
  proxyReady: Promise<void>
  lastFailMessage: string
  lastFailAt: number
  downloadGen: number
  downloadToken: CancellationToken | undefined
  checkGen: number
  activeCheckGen: number | null
  probeAbort: AbortController | null
  suppressErrorCount: number
  silentResync: boolean
  probingContext: { label: string; fallbackNotes?: string } | null
  activeAttempt: ActiveUpdateAttempt | null
  deferredInitFn: (() => Promise<void>) | null
  deferredInitPromise: Promise<void> | null
}

export const rt: UpdaterRuntime = {
  log: () => {},
  broadcast: () => {},
  state: {
    phase: 'idle',
    currentVersion: app.getVersion(),
    releaseUrl: RELEASE_PAGE,
    mirrorUrl: MIRROR_PAGE
  },
  initialized: false,
  checkTimer: null,
  dismissedVersion: undefined,
  currentMirror: '',
  currentProxyUrl: '',
  autoDownloadPref: false,
  autoCheckPref: true,
  envOverrideUrl: '',
  proxyReady: Promise.resolve(),
  lastFailMessage: '',
  lastFailAt: 0,
  downloadGen: 0,
  downloadToken: undefined,
  checkGen: 0,
  activeCheckGen: null,
  probeAbort: null,
  suppressErrorCount: 0,
  silentResync: false,
  probingContext: null,
  activeAttempt: null,
  deferredInitFn: null,
  deferredInitPromise: null
}

/**
 * 登记延迟初始化器：启动时把 initUpdater 挪到窗口渲染完成之后，若用户在此期间
 * 主动点「检查更新」，checkForUpdates 会立刻触发并等待它完成初始化。
 */
export function registerDeferredUpdaterInit(fn: () => Promise<void>): void {
  rt.deferredInitFn = fn
}

export async function ensureDeferredInit(): Promise<void> {
  if (rt.initialized) return
  if (rt.deferredInitPromise) {
    await rt.deferredInitPromise
    return
  }
  if (!rt.deferredInitFn) return
  const fn = rt.deferredInitFn
  rt.deferredInitFn = null
  rt.deferredInitPromise = fn().finally(() => {
    rt.deferredInitPromise = null
  })
  await rt.deferredInitPromise
}

export function abortActiveProbe(): void {
  if (!rt.probeAbort) return
  try {
    rt.probeAbort.abort()
  } catch {
    /* 已中止的控制器忽略 */
  }
  rt.probeAbort = null
}

export function cancelDownload(): void {
  if (!rt.downloadToken) return
  try {
    rt.downloadToken.cancel()
  } catch {
    /* 已经结束的 token cancel 会抛，忽略 */
  }
  rt.downloadToken = undefined
  rt.downloadGen++
}

export function getUpdaterSession(): Electron.Session {
  return session.fromPartition(NET_SESSION_NAME, { cache: false })
}

export function setPhase(phase: UpdatePhase, patch: Partial<UpdateStatus> = {}): void {
  rt.state.phase = phase
  Object.assign(rt.state, patch)
  // 每次进入 available 都要重新判断 dismissed：换了新版本就该再提示
  if (
    phase === 'available' &&
    rt.state.latestVersion &&
    rt.state.latestVersion !== rt.dismissedVersion
  ) {
    rt.state.dismissed = false
  }
  rt.broadcast({ ...rt.state })
}

export function fail(err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  const now = Date.now()
  if (message === rt.lastFailMessage && now - rt.lastFailAt < 3000) {
    setPhase('error', { error: message })
    return
  }
  rt.lastFailMessage = message
  rt.lastFailAt = now
  // 更新失败是「预期内的常态」（离线/内网环境），
  // 记 warn 而不是 error，避免污染主错误日志。
  rt.log('[updater] failed:', message)
  setPhase('error', { error: message })
  void recordError({
    level: 'warn',
    source: 'updater',
    title: '检查更新失败',
    detail: message
  }).catch(() => undefined)
}

/** 把代理配置应用到 updater 专用的 net session 上 */
export function applyProxy(proxyUrl?: string): void {
  const trimmed = (proxyUrl ?? '').trim()
  rt.currentProxyUrl = trimmed
  if (!trimmed) {
    // 空值 = 跟随系统代理。显式 setProxy({mode:'system'}) 而不是不调用，
    // 是因为用户可能刚从「用代理」切回「自动」，不重置会一直走旧的。
    rt.log('[updater] proxy: system')
    rt.proxyReady = (async () => {
      try {
        const ses = getUpdaterSession()
        await ses.setProxy({ mode: 'system' })
      } catch (err) {
        rt.log('[updater] setProxy(system) failed:', errorMessage(err))
      }
    })()
    return
  }
  const safeUrl = redactUrl(trimmed)
  rt.log('[updater] proxy:', safeUrl)
  rt.proxyReady = (async () => {
    try {
      const ses = getUpdaterSession()
      await ses.setProxy({
        mode: 'fixed_servers',
        proxyRules: trimmed,
        proxyBypassRules: '<local>'
      })
    } catch (err) {
      rt.log('[updater] setProxy failed:', errorMessage(err))
      setPhase('error', { error: `更新代理地址无效：${safeUrl}` })
    }
  })()
}

/**
 * 切换更新源偏好。
 *
 * 换源必须取消在途下载并重置状态：旧源查出来的「有新版本」在新源上可能不同或路径失效，
 * 重置成 idle 后下一次检查会重新走新源。
 */
export function applyMirror(mirror?: string): void {
  if (rt.envOverrideUrl) return
  const next = (mirror ?? '').trim()
  if (next === rt.currentMirror) return
  // 换源时立即作废正在进行的检查与探测，避免旧源滞后结果/报错写回新源状态
  rt.checkGen++
  rt.activeCheckGen = null
  rt.probingContext = null
  abortActiveProbe()
  if (rt.state.phase === 'downloading') cancelDownload()
  rt.currentMirror = next
  rt.activeAttempt = null
  rt.log('[updater] mirror pref:', next || 'auto')
  if (
    rt.state.phase !== 'idle' ||
    rt.state.sourceLabel !== undefined ||
    rt.state.latestVersion !== undefined
  ) {
    setPhase('idle', {
      latestVersion: undefined,
      error: undefined,
      releaseNotes: undefined,
      sourceLabel: undefined,
      percent: undefined,
      transferred: undefined,
      total: undefined,
      bytesPerSecond: undefined
    })
  }
}

/** 当前是否有可用更新（渲染层据此决定要不要亮按钮） */
export function isUpdateAvailable(): boolean {
  return (
    rt.state.phase === 'available' ||
    rt.state.phase === 'downloading' ||
    rt.state.phase === 'downloaded'
  )
}

export function getUpdateStatus(): UpdateStatus {
  return { ...rt.state }
}

/** 便携版/免安装版按当前网络与通道偏好打开最可达的发布页（国内无代理优先 Gitee 镜像页） */
export async function openPortableDownloadPage(): Promise<void> {
  const pref = rt.currentMirror.toLowerCase()
  const preferMirror =
    Boolean(rt.state.sourceLabel?.includes('Gitee')) ||
    pref === 'gitee' ||
    ((!pref || pref === 'auto') && !rt.currentProxyUrl && rt.state.sourceLabel !== 'GitHub 官方')
  if (preferMirror) {
    await openMirrorPage()
  } else {
    await openReleasePage()
  }
}

/** 打开 Release 页面（App 内更新走不通时的兜底） */
export async function openReleasePage(): Promise<void> {
  await shell.openExternal(rt.state.releaseUrl ?? RELEASE_PAGE)
}

/** 打开国内镜像页（GitHub 打不开时的兜底下载入口） */
export async function openMirrorPage(): Promise<void> {
  await shell.openExternal(MIRROR_PAGE)
}

/** 用户点「稍后」：本会话内收起提示 */
export function dismiss(): UpdateStatus {
  rt.dismissedVersion = rt.state.latestVersion
  rt.state.dismissed = true
  rt.broadcast({ ...rt.state })
  return getUpdateStatus()
}

function approveInstallQuit(): void {
  approveForceClose(getMainWindow())
}

/**
 * 退出并安装。
 *
 * isSilent=false：NSIS 安装器会显示进度条。静默安装时 Electron 进程已退出、
 * 安装器在后台跑，用户会觉得「点了没反应」，反而更慌。
 * isForceRunAfter=true：装完自动把新版拉起来，符合「一键更新」的预期。
 */
export function quitAndInstall(): void {
  if (!rt.initialized) return
  if (isPortable()) {
    rt.log('[updater] portable build, open download page instead of installer')
    void openPortableDownloadPage()
    return
  }
  // 有正在跑的 SSH 会话时也照常退出：用户点的就是这个按钮，
  // 预期明确。会话日志已落盘，重连由应用重新打开时处理。
  try {
    // 安装器可能拒绝启动。只有它实际请求重启时才放行，避免后续普通关闭绕过保存。
    autoUpdater.removeListener('before-quit-for-update', approveInstallQuit)
    autoUpdater.once('before-quit-for-update', approveInstallQuit)
    getAutoUpdater().quitAndInstall(false, true)
  } catch (err) {
    autoUpdater.removeListener('before-quit-for-update', approveInstallQuit)
    fail(err)
  }
}

/** 运行期修改代理（设置面板改完立刻生效，不用重启） */
export function setUpdateProxy(proxyUrl?: string): void {
  applyProxy(proxyUrl)
}
