import { app } from 'electron'
import {
  GITHUB_OWNER,
  GITHUB_REPO,
  GITEE_LATEST_API,
  OFFICIAL_FEED,
  feedUrlFor,
  isGiteeUrl,
  parseGiteeLatestRelease,
  parseLatestYmlMeta,
  type LatestYmlMeta,
  type UpdateCandidateSpec
} from '../updaterChannel'
import { PROBE_TIMEOUT_MS, assertFeedUrl, getAutoUpdater } from './helpers'
import { getUpdaterSession, rt } from './state'

export interface ResolvedChannel {
  spec: UpdateCandidateSpec
  feed:
    | { provider: 'github'; owner: string; repo: string; releaseType: 'release' }
    | { provider: 'generic'; url: string }
  disableDifferentialDownload: boolean
  meta: LatestYmlMeta
  fallbackNotes?: string
}

/** 带 8 秒超时的会话级 fetch（走与 electron-updater 相同的代理分区，换源或卸载时可立即中止） */
async function fetchWithTimeout(url: string, accept: string): Promise<Response> {
  const ac = new AbortController()
  rt.probeAbort = ac
  await rt.proxyReady
  if (ac.signal.aborted) {
    if (rt.probeAbort === ac) rt.probeAbort = null
    throw new Error('aborted')
  }
  const ses = getUpdaterSession()
  const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS)
  try {
    return await ses.fetch(url, {
      method: 'GET',
      headers: {
        Accept: accept,
        'User-Agent': `ssh-workbench/${app.getVersion()}`
      },
      signal: ac.signal
    })
  } finally {
    clearTimeout(timer)
    if (rt.probeAbort === ac) rt.probeAbort = null
  }
}

/** 探测指定 feed 目录下的 latest.yml，过滤 404/超时的同时挡住返回 HTML 验证页的坏镜像 */
async function probeLatestYml(feedBaseUrl: string): Promise<LatestYmlMeta> {
  const rejected = assertFeedUrl(feedBaseUrl, rt.log)
  if (rejected !== null) throw new Error(rejected)
  const ymlUrl = `${feedBaseUrl.replace(/\/+$/, '')}/latest.yml?noCache=${Date.now().toString(32)}`
  const res = await fetchWithTimeout(ymlUrl, 'text/yaml, text/plain, */*')
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`)
  }
  const text = await res.text()
  const meta = parseLatestYmlMeta(text)
  if (!meta) {
    throw new Error('返回的 latest.yml 格式无效（可能被拦截或重定向到登录/验证页）')
  }
  return meta
}

/**
 * 把一条候选通道解析成可直接交给 electron-updater 的配置，并完成快速可达性探测。
 */
export async function resolveChannel(spec: UpdateCandidateSpec): Promise<ResolvedChannel> {
  if (spec.kind === 'gitee') {
    const apiRes = await fetchWithTimeout(GITEE_LATEST_API, 'application/json')
    if (!apiRes.ok) {
      throw new Error(`Gitee API HTTP ${apiRes.status}`)
    }
    const json: unknown = await apiRes.json()
    const resolved = parseGiteeLatestRelease(json)
    if (!resolved) {
      throw new Error('Gitee 最新发行版缺少 latest.yml 或为预发布版')
    }
    const meta = await probeLatestYml(resolved.feedUrl)
    return {
      spec,
      feed: { provider: 'generic', url: resolved.feedUrl },
      // Gitee 附件 CDN 对 Range 返回 200 全量而非 206，关掉差量避免无意义的二次下载
      disableDifferentialDownload: true,
      meta,
      fallbackNotes: resolved.notes
    }
  }

  if (spec.kind === 'github') {
    const meta = await probeLatestYml(OFFICIAL_FEED)
    return {
      spec,
      feed: {
        provider: 'github',
        owner: GITHUB_OWNER,
        repo: GITHUB_REPO,
        releaseType: 'release'
      },
      disableDifferentialDownload: false,
      meta
    }
  }

  const targetUrl =
    spec.kind === 'env' ? (spec.rawUrl ?? '').replace(/\/+$/, '') : feedUrlFor(spec.rawUrl)
  const meta = await probeLatestYml(targetUrl)
  return {
    spec,
    feed: { provider: 'generic', url: targetUrl },
    disableDifferentialDownload: isGiteeUrl(targetUrl),
    meta
  }
}

export function applyResolvedChannel(resolved: ResolvedChannel): void {
  const autoUpdater = getAutoUpdater()
  if (resolved.feed.provider === 'generic') {
    const rejected = assertFeedUrl(resolved.feed.url, rt.log)
    if (rejected !== null) throw new Error(rejected)
  }
  autoUpdater.disableDifferentialDownload = resolved.disableDifferentialDownload
  autoUpdater.setFeedURL(resolved.feed)
  rt.log(
    '[updater] feed:',
    resolved.spec.label,
    resolved.feed.provider === 'generic' ? resolved.feed.url : 'github',
    resolved.disableDifferentialDownload ? '(full)' : '(differential)'
  )
}
