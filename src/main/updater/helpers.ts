import { app } from 'electron'
import { readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { AppUpdater, UpdateInfo } from 'electron-updater'

export type ElectronUpdaterModule = typeof import('electron-updater')
let cachedUpdaterMod: ElectronUpdaterModule | null = null

/**
 * 懒加载 electron-updater。
 *
 * `electron-updater` 依赖链较重，冷启动同步 require 耗时约 730ms、常驻内存增加约 10MB。
 * 应用内更新检查本就在窗口就绪数秒后才触发，延迟到真正初始化时再 require 可将开销移出启动路径。
 */
export function loadElectronUpdater(): ElectronUpdaterModule {
  if (cachedUpdaterMod) return cachedUpdaterMod
  const req = createRequire(
    typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json')
  )
  const name = 'electron-updater'
  cachedUpdaterMod = req(name) as ElectronUpdaterModule
  return cachedUpdaterMod
}

export function getAutoUpdater(): AppUpdater {
  return loadElectronUpdater().autoUpdater
}

/**
 * electron-updater 内部用这个分区名建 net session（见其 electronHttpExecutor.js
 * 的 NET_SESSION_NAME）。这里不能 `import` 那个常量：它是 `out/` 内的实现细节，
 * 版本升级很容易换路径。硬写同名分区即可 —— 分区是全局命名空间，名字对上就行。
 */
export const NET_SESSION_NAME = 'electron-updater'

/** 单通道探测超时（毫秒）：国内连不上 GitHub 或镜像挂掉时快速切下一个，不干等 60 秒 */
export const PROBE_TIMEOUT_MS = 8000

/** 联调用的本机镜像允许明文 http，其余更新源一律要求 https */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

/**
 * 开发态是否允许跑更新检查。
 *
 * electron-updater 在未打包的 app 里会直接抛错（没有 app-update.yml）。
 * 调试这条链路时需要真跑一遍，所以给一个显式开关，而不是让 `is.dev`
 * 一刀切 —— 否则只能靠打包后试，改一版等三分钟，非常低效。
 */
export const DEV_ENABLED = process.env['SSHWB_UPDATE_DEV'] === '1'

/**
 * 更新源准入检查。
 *
 * electron-updater 会下载并执行更新源提供的安装包，latest.yml 与包体来自同一源，
 * 因此这里至少要拒绝非 http(s) 和非回环明文 http。自定义 https 镜像仍然保留，
 * 便于内网部署和用户主动配置加速源。
 */
export function assertFeedUrl(raw: string, log: (...args: unknown[]) => void): string | null {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return `更新源地址无效：${raw}`
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return `更新源必须使用 http(s)，当前是 ${url.protocol}`
  }
  const host = url.hostname.toLowerCase()
  if (url.protocol === 'http:' && !LOOPBACK_HOSTS.has(host)) {
    return `更新源必须使用 https（明文 http 下 latest.yml 与安装包可被同时替换），当前：${url.host}`
  }
  if (
    !host.endsWith('github.com') &&
    !host.endsWith('githubusercontent.com') &&
    !host.endsWith('gitee.com')
  ) {
    log('[updater] 非官方更新源，请确认来源可信:', url.host)
  }
  return null
}

/**
 * 当前是不是便携版/免安装版。
 *
 * electron-builder 的 portable 目标会注入 PORTABLE_EXECUTABLE_DIR/FILE；
 * .zip 解压版没有安装器，同目录下不存在 NSIS 卸载程序 Uninstall*.exe。
 * 这两类都不该走 NSIS 自动下载/安装流程，改为打开发布页手动覆盖。
 */
export function isPortable(): boolean {
  if (process.env['PORTABLE_EXECUTABLE_DIR'] || process.env['PORTABLE_EXECUTABLE_FILE']) return true
  if (!app.isPackaged || process.platform !== 'win32') return false
  try {
    const dir = dirname(process.execPath)
    return !readdirSync(dir).some((name) => /^Uninstall.*\.exe$/i.test(name))
  } catch {
    return false
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** 打日志/报错用的脱敏 URL：去掉 userinfo 避免代理密码明文落盘 */
export function redactUrl(raw: string): string {
  const head = raw.replace(/(^|\/\/|[=;\s])[^\s/=;]*@/g, '$1***@')
  if (!/^(https?|socks[45]?):\/\//i.test(head)) return head
  try {
    const u = new URL(head)
    if (u.username || u.password) {
      u.username = ''
      u.password = ''
      return u.toString()
    }
    return head
  } catch {
    return head
  }
}

function formatNotesText(text: string): string | undefined {
  if (!text) return undefined
  // Release notes 里常带完整 markdown（含图片表格），标题栏下拉框放不下。
  // 这里只取前几行纯文本，够用户判断「这次更了什么」即可。
  const cleaned = text
    .replace(/<[^>]+>/g, '')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)
    .join('\n')
  return cleaned || undefined
}

/** 从 UpdateInfo 里抽出可读的更新说明（GitHub release notes 可能是字符串或数组） */
export function readNotes(info: UpdateInfo, fallback?: string): string | undefined {
  const notes = info.releaseNotes
  const text = !notes
    ? ''
    : Array.isArray(notes)
      ? notes.map((n) => (typeof n === 'string' ? n : n.note)).join('\n\n')
      : notes
  return formatNotesText(text) ?? (fallback ? formatNotesText(fallback) : undefined)
}

export function extractSha512(info: UpdateInfo): string | undefined {
  const first = Array.isArray(info.files)
    ? info.files.find((f) => typeof f.sha512 === 'string' && f.sha512.trim().length > 0)
    : undefined
  if (first?.sha512) return first.sha512.trim()
  const raw = (info as unknown as { sha512?: unknown }).sha512
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}
