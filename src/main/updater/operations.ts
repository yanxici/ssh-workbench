import type { UpdateInfo } from 'electron-updater'
import type { UpdateStatus } from '@shared/types'
import { buildCandidateSpecs, isFallbackShaAllowed } from '../updaterChannel'
import { applyResolvedChannel, resolveChannel } from './channelProbe'
import {
  errorMessage,
  extractSha512,
  getAutoUpdater,
  isPortable,
  loadElectronUpdater
} from './helpers'
import {
  cancelDownload,
  ensureDeferredInit,
  fail,
  getUpdateStatus,
  openPortableDownloadPage,
  rt,
  setPhase
} from './state'

/** 主动检查（force=true 时即便之前已判定「最新」也重查一次） */
export async function checkForUpdates(force = false): Promise<UpdateStatus> {
  await ensureDeferredInit()
  if (!rt.initialized) {
    rt.log('[updater] not initialized, skip check')
    return getUpdateStatus()
  }
  if (rt.state.phase === 'checking' || rt.state.phase === 'downloading') {
    // 已有检查/下载在跑，直接返回当前状态，不叠加请求
    return getUpdateStatus()
  }
  if (rt.state.phase === 'downloaded') {
    return getUpdateStatus()
  }
  if (!force && rt.state.phase === 'available') {
    return getUpdateStatus()
  }

  await rt.proxyReady
  const recheck = getUpdateStatus()
  if (
    !rt.initialized ||
    recheck.phase === 'checking' ||
    recheck.phase === 'downloading' ||
    recheck.phase === 'downloaded'
  ) {
    return recheck
  }

  const myGen = ++rt.checkGen
  setPhase('checking', {
    error: undefined,
    percent: undefined,
    transferred: undefined,
    total: undefined
  })

  const candidates = buildCandidateSpecs(rt.currentMirror, rt.currentProxyUrl, rt.envOverrideUrl)
  const failures: string[] = []
  rt.activeAttempt = null

  rt.suppressErrorCount++
  try {
    for (let i = 0; i < candidates.length; i++) {
      if (!rt.initialized || myGen !== rt.checkGen) return getUpdateStatus()
      const spec = candidates[i]
      try {
        const resolved = await resolveChannel(spec)
        if (!rt.initialized || myGen !== rt.checkGen) return getUpdateStatus()
        applyResolvedChannel(resolved)
        rt.probingContext = { label: spec.label, fallbackNotes: resolved.fallbackNotes }
        rt.activeCheckGen = myGen

        const result = await getAutoUpdater().checkForUpdates()
        if (!rt.initialized || myGen !== rt.checkGen) return getUpdateStatus()
        if (!result) {
          // updater 在「已禁用」时返回 null（如未打包且没开 forceDevUpdateConfig）
          setPhase('idle')
          return getUpdateStatus()
        }

        const latest = result.updateInfo.version
        const sha512 = extractSha512(result.updateInfo) ?? resolved.meta.sha512
        const snap = getUpdateStatus()
        if (snap.phase === 'available') {
          rt.activeAttempt = {
            candidates,
            activeIndex: i,
            version: latest,
            trustedSha512: spec.isFirstParty ? sha512 : undefined
          }
          if (rt.autoDownloadPref && !isPortable()) {
            void downloadUpdate()
          }
        } else if (latest === snap.latestVersion && snap.phase === 'checking') {
          // checkForUpdates 会触发 update-available / update-not-available 事件，
          // 正常流程上面两个监听已经把 phase 改掉了。走到这里说明事件没来
          // （某些 provider 的边界情况），兜底成「已是最新」。
          setPhase('idle', { latestVersion: latest, sourceLabel: spec.label })
        }
        return getUpdateStatus()
      } catch (err) {
        if (!rt.initialized || myGen !== rt.checkGen) return getUpdateStatus()
        const reason = errorMessage(err)
        failures.push(`${spec.label}: ${reason}`)
        rt.log(`[updater] channel failed (${spec.label}):`, reason)
      } finally {
        if (rt.activeCheckGen === myGen) {
          rt.activeCheckGen = null
          rt.probingContext = null
        }
      }
    }

    if (rt.initialized && myGen === rt.checkGen) {
      fail(
        new Error(
          failures.length === 1 ? failures[0] : `全部通道均不可用（${failures.join('；')}）`
        )
      )
    }
    return getUpdateStatus()
  } finally {
    rt.suppressErrorCount = Math.max(0, rt.suppressErrorCount - 1)
    if (rt.activeCheckGen === myGen) {
      rt.activeCheckGen = null
      rt.probingContext = null
    }
  }
}

/**
 * 开始下载已发现的更新包。
 *
 * 先走检查命中的主通道；若中途断链、限流或被拦截，自动按候选队列切换下一个通道，
 * 静默重拉元数据并校验版本与官方 sha512（如有）后再继续下载。
 */
export async function downloadUpdate(): Promise<UpdateStatus> {
  if (!rt.initialized) return getUpdateStatus()
  if (rt.state.phase === 'downloading' || rt.state.phase === 'downloaded') {
    return getUpdateStatus()
  }
  if (rt.state.phase !== 'available' || !rt.state.latestVersion) {
    rt.log('[updater] no available update to download, skip')
    return getUpdateStatus()
  }
  if (isPortable()) {
    rt.log('[updater] portable build, skip download and open download page')
    await openPortableDownloadPage()
    return getUpdateStatus()
  }

  cancelDownload()
  const gen = rt.downloadGen
  const { autoUpdater, CancellationToken } = loadElectronUpdater()
  rt.downloadToken = new CancellationToken()
  const token = rt.downloadToken
  setPhase('downloading', { percent: 0, transferred: 0, total: undefined, error: undefined })

  await rt.proxyReady
  if (!rt.initialized || gen !== rt.downloadGen || token.cancelled) {
    if (rt.downloadToken === token) rt.downloadToken = undefined
    return getUpdateStatus()
  }

  const attempt = rt.activeAttempt
  const fallbackOrder = attempt
    ? attempt.candidates
        .map((spec, idx) => ({ spec, idx }))
        .filter((item) => item.idx !== attempt.activeIndex)
    : []

  const failures: string[] = []
  rt.suppressErrorCount++
  try {
    // 第 1 轮：直接使用检查阶段已经就绪的 updateInfoAndProvider，不重复查 latest.yml
    try {
      await autoUpdater.downloadUpdate(token)
      return getUpdateStatus()
    } catch (err) {
      if (!rt.initialized || gen !== rt.downloadGen || token.cancelled) {
        return getUpdateStatus()
      }
      const activeLabel =
        attempt?.candidates[attempt.activeIndex]?.label ?? rt.state.sourceLabel ?? '当前源'
      const reason = errorMessage(err)
      failures.push(`${activeLabel}: ${reason}`)
      rt.log(`[updater] download failed on ${activeLabel}:`, reason)
    }

    // 后续轮：切到剩余候选通道，重新绑定 updateInfoAndProvider 后重试下载
    if (attempt && fallbackOrder.length > 0) {
      for (const { spec, idx } of fallbackOrder) {
        if (!rt.initialized || gen !== rt.downloadGen || token.cancelled) {
          return getUpdateStatus()
        }
        try {
          rt.log(`[updater] switching download channel → ${spec.label}`)
          const resolved = await resolveChannel(spec)
          if (!rt.initialized || gen !== rt.downloadGen || token.cancelled) {
            return getUpdateStatus()
          }
          if (resolved.meta.version !== attempt.version) {
            throw new Error(`版本不一致（期望 ${attempt.version}，该通道为 ${resolved.meta.version}）`)
          }
          if (!isFallbackShaAllowed(attempt.trustedSha512, resolved.meta.sha512, spec.isThirdPartyProxy)) {
            throw new Error('sha512 与官方源不一致，拒绝使用第三方代理')
          }

          applyResolvedChannel(resolved)
          rt.silentResync = true
          let resyncInfo: UpdateInfo | undefined
          try {
            const checkRes = await autoUpdater.checkForUpdates()
            resyncInfo = checkRes?.updateInfo
          } finally {
            rt.silentResync = false
          }
          if (!rt.initialized || gen !== rt.downloadGen || token.cancelled) {
            return getUpdateStatus()
          }
          if (!resyncInfo || resyncInfo.version !== attempt.version) {
            throw new Error(`切换通道后版本不匹配（${resyncInfo?.version ?? 'none'}）`)
          }
          const resyncSha = extractSha512(resyncInfo) ?? resolved.meta.sha512
          if (!isFallbackShaAllowed(attempt.trustedSha512, resyncSha, spec.isThirdPartyProxy)) {
            throw new Error('切换通道后 sha512 与官方源不一致，拒绝下载')
          }

          setPhase('downloading', {
            sourceLabel: spec.label,
            percent: 0,
            transferred: 0,
            total: undefined,
            bytesPerSecond: undefined,
            error: undefined
          })

          await autoUpdater.downloadUpdate(token)
          attempt.activeIndex = idx
          return getUpdateStatus()
        } catch (err) {
          if (!rt.initialized || gen !== rt.downloadGen || token.cancelled) {
            return getUpdateStatus()
          }
          const reason = errorMessage(err)
          failures.push(`${spec.label}: ${reason}`)
          rt.log(`[updater] fallback download failed (${spec.label}):`, reason)
        }
      }
    }

    if (gen === rt.downloadGen && !token.cancelled) {
      fail(new Error(failures.length === 1 ? failures[0] : `下载失败（${failures.join('；')}）`))
    }
    return getUpdateStatus()
  } finally {
    if (rt.downloadToken === token) rt.downloadToken = undefined
    rt.silentResync = false
    rt.suppressErrorCount = Math.max(0, rt.suppressErrorCount - 1)
  }
}
