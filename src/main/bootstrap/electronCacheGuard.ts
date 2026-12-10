import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const ELECTRON_CACHE_MARKER_FILE = '.electron-major'

/**
 * 跨 Electron 主版本升级时需要清理的 Chromium 渲染/着色器/字节码缓存白名单。
 * 严禁加入 data/ 或任何用户配置目录。
 */
export const ELECTRON_CACHE_DIRS = [
  'GPUCache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GrShaderCache',
  'Code Cache'
] as const

export type ElectronCacheGuardAction =
  | 'skipped-invalid-version'
  | 'skipped-same-major'
  | 'initialized'
  | 'cleaned'

export interface ElectronCacheGuardResult {
  action: ElectronCacheGuardAction
  currentMajor: string | null
  previousMajor: string | null
  removedDirs: string[]
  failedDirs: string[]
  markerWritten: boolean
}

export type CacheGuardWarnLogger = (message: string, err?: unknown) => void

export interface ElectronCacheGuardOptions {
  onWarn?: CacheGuardWarnLogger
  removeDir?: (targetPath: string) => void
}

const defaultWarn: CacheGuardWarnLogger = (message, err) => {
  if (err !== undefined) console.warn(`[main] ${message}`, err)
  else console.warn(`[main] ${message}`)
}

const defaultRemoveDir = (targetPath: string): void => {
  rmSync(targetPath, { recursive: true, force: true })
}

/**
 * 提取 Electron 主版本号（如 '45.3.1' -> '45'）。
 * 无法解析有效正整数主版本时返回 null，供调用方安全跳过。
 */
export function parseElectronMajor(version: string | undefined): string | null {
  if (typeof version !== 'string') return null
  const match = /^\s*([1-9]\d*)(?:\.\d+)*(?:[-+].*)?\s*$/.exec(version)
  return match ? match[1] : null
}

function readRecordedMajor(markerPath: string, onWarn: CacheGuardWarnLogger): string | null {
  if (!existsSync(markerPath)) return null
  try {
    const raw = readFileSync(markerPath, 'utf-8')
    return parseElectronMajor(raw)
  } catch (err) {
    onWarn(`failed to read ${ELECTRON_CACHE_MARKER_FILE}:`, err)
    return null
  }
}

function writeRecordedMajor(
  userDataDir: string,
  markerPath: string,
  major: string,
  onWarn: CacheGuardWarnLogger
): boolean {
  try {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(markerPath, `${major}\n`, 'utf-8')
    return true
  } catch (err) {
    onWarn(`failed to write ${ELECTRON_CACHE_MARKER_FILE}:`, err)
    return false
  }
}

function hasAnyCacheDir(userDataDir: string): boolean {
  return ELECTRON_CACHE_DIRS.some((dir) => {
    try {
      return existsSync(join(userDataDir, dir))
    } catch {
      return false
    }
  })
}

/**
 * 跨 Electron 主版本缓存守卫（同步执行，供 app.whenReady() 之前调用）。
 *
 * 为什么同步执行：Chromium 在 app ready 阶段即会初始化 GPU/Shader/Code Cache，
 * 异步清理会与缓存加载竞态，无法避免 Electron 33 -> 45 升级后残留旧缓存导致的无窗口问题。
 */
export function ensureElectronCacheGuard(
  userDataDir: string,
  electronVersion: string | undefined = process.versions.electron,
  options?: ElectronCacheGuardOptions
): ElectronCacheGuardResult {
  const onWarn = options?.onWarn ?? defaultWarn
  const removeDir = options?.removeDir ?? defaultRemoveDir
  const currentMajor = parseElectronMajor(electronVersion)
  if (!userDataDir || !userDataDir.trim() || !currentMajor) {
    return {
      action: 'skipped-invalid-version',
      currentMajor: null,
      previousMajor: null,
      removedDirs: [],
      failedDirs: [],
      markerWritten: false
    }
  }

  const markerPath = join(userDataDir, ELECTRON_CACHE_MARKER_FILE)
  const previousMajor = readRecordedMajor(markerPath, onWarn)

  if (previousMajor === currentMajor) {
    return {
      action: 'skipped-same-major',
      currentMajor,
      previousMajor,
      removedDirs: [],
      failedDirs: [],
      markerWritten: false
    }
  }

  // 全新首次启动：无标记且 5 个缓存目录均不存在时直接写标记，不执行删除
  const needsClean = previousMajor !== null || hasAnyCacheDir(userDataDir)
  if (!needsClean) {
    const markerWritten = writeRecordedMajor(userDataDir, markerPath, currentMajor, onWarn)
    return {
      action: 'initialized',
      currentMajor,
      previousMajor: null,
      removedDirs: [],
      failedDirs: [],
      markerWritten
    }
  }

  const removedDirs: string[] = []
  const failedDirs: string[] = []
  for (const dir of ELECTRON_CACHE_DIRS) {
    const target = join(userDataDir, dir)
    try {
      if (!existsSync(target)) continue
      removeDir(target)
      removedDirs.push(dir)
    } catch (err) {
      failedDirs.push(dir)
      onWarn(`failed to remove stale cache dir "${dir}":`, err)
    }
  }

  // 仅在白名单缓存全部清理成功时更新标记，避免部分删除失败后被误判为已迁移
  const markerWritten =
    failedDirs.length === 0
      ? writeRecordedMajor(userDataDir, markerPath, currentMajor, onWarn)
      : false
  return {
    action: 'cleaned',
    currentMajor,
    previousMajor,
    removedDirs,
    failedDirs,
    markerWritten
  }
}
