import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ELECTRON_CACHE_DIRS,
  ELECTRON_CACHE_MARKER_FILE,
  ensureElectronCacheGuard,
  parseElectronMajor
} from '../../src/main/bootstrap/electronCacheGuard'

const tempDirs: string[] = []

function makeTempUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sw-electron-cache-guard-'))
  tempDirs.push(dir)
  return dir
}

function seedUserData(userDataDir: string): { settingsPath: string; customFilePath: string } {
  const dataDir = join(userDataDir, 'data')
  mkdirSync(dataDir, { recursive: true })
  const settingsPath = join(dataDir, 'settings.json')
  writeFileSync(settingsPath, '{"theme":"dark"}', 'utf-8')
  const customFilePath = join(userDataDir, 'user-keys.json')
  writeFileSync(customFilePath, '{"keys":[]}', 'utf-8')
  return { settingsPath, customFilePath }
}

function seedAllCacheDirs(userDataDir: string): void {
  for (const dir of ELECTRON_CACHE_DIRS) {
    const full = join(userDataDir, dir)
    mkdirSync(full, { recursive: true })
    writeFileSync(join(full, 'index'), 'cached-data', 'utf-8')
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('electronCacheGuard', () => {
  it('parseElectronMajor 正确解析常见版本号并拒绝非法输入', () => {
    expect(parseElectronMajor('45.3.1')).toBe('45')
    expect(parseElectronMajor('33.0.0-beta.2')).toBe('33')
    expect(parseElectronMajor('45')).toBe('45')
    expect(parseElectronMajor(' 45.1.0 ')).toBe('45')
    expect(parseElectronMajor('')).toBeNull()
    expect(parseElectronMajor(undefined)).toBeNull()
    expect(parseElectronMajor('0.0.0')).toBeNull()
    expect(parseElectronMajor('invalid')).toBeNull()
    expect(parseElectronMajor('45abc')).toBeNull()
    expect(parseElectronMajor('45.')).toBeNull()
  })

  it('首次全新启动：写入主版本标记，不误删 data/ 等用户数据', () => {
    const userData = makeTempUserData()
    const { settingsPath, customFilePath } = seedUserData(userData)

    const result = ensureElectronCacheGuard(userData, '45.3.1')

    expect(result.action).toBe('initialized')
    expect(result.currentMajor).toBe('45')
    expect(result.previousMajor).toBeNull()
    expect(result.removedDirs).toEqual([])
    expect(result.failedDirs).toEqual([])
    expect(result.markerWritten).toBe(true)
    expect(readFileSync(join(userData, ELECTRON_CACHE_MARKER_FILE), 'utf-8').trim()).toBe('45')
    expect(existsSync(settingsPath)).toBe(true)
    expect(existsSync(customFilePath)).toBe(true)
  })

  it('老版本升级（无标记但存在旧缓存，模拟 Electron 33 -> 45）：清理 5 个白名单目录并保留用户数据', () => {
    const userData = makeTempUserData()
    const { settingsPath, customFilePath } = seedUserData(userData)
    seedAllCacheDirs(userData)
    const extraDir = join(userData, 'Local Storage')
    mkdirSync(extraDir, { recursive: true })
    writeFileSync(join(extraDir, 'keep.txt'), 'keep', 'utf-8')

    const result = ensureElectronCacheGuard(userData, '45.3.1')

    expect(result.action).toBe('cleaned')
    expect(result.currentMajor).toBe('45')
    expect(result.previousMajor).toBeNull()
    expect(result.removedDirs).toEqual([...ELECTRON_CACHE_DIRS])
    expect(result.failedDirs).toEqual([])
    expect(result.markerWritten).toBe(true)
    for (const dir of ELECTRON_CACHE_DIRS) {
      expect(existsSync(join(userData, dir))).toBe(false)
    }
    expect(readFileSync(join(userData, ELECTRON_CACHE_MARKER_FILE), 'utf-8').trim()).toBe('45')
    expect(existsSync(settingsPath)).toBe(true)
    expect(existsSync(customFilePath)).toBe(true)
    expect(existsSync(join(extraDir, 'keep.txt'))).toBe(true)
  })

  it('老版本升级（无标记且仅存在单个旧缓存目录）：同样触发清理并写入标记', () => {
    const userData = makeTempUserData()
    const { settingsPath } = seedUserData(userData)
    const codeCache = join(userData, 'Code Cache')
    mkdirSync(codeCache, { recursive: true })
    writeFileSync(join(codeCache, 'js'), 'stale', 'utf-8')

    const result = ensureElectronCacheGuard(userData, '45.3.1')

    expect(result.action).toBe('cleaned')
    expect(result.removedDirs).toEqual(['Code Cache'])
    expect(result.failedDirs).toEqual([])
    expect(result.markerWritten).toBe(true)
    expect(existsSync(codeCache)).toBe(false)
    expect(readFileSync(join(userData, ELECTRON_CACHE_MARKER_FILE), 'utf-8').trim()).toBe('45')
    expect(existsSync(settingsPath)).toBe(true)
  })

  it('同主版本再次启动：跳过清理并完整保留缓存目录', () => {
    const userData = makeTempUserData()
    seedUserData(userData)
    writeFileSync(join(userData, ELECTRON_CACHE_MARKER_FILE), '45\n', 'utf-8')
    seedAllCacheDirs(userData)

    const result = ensureElectronCacheGuard(userData, '45.9.0')

    expect(result.action).toBe('skipped-same-major')
    expect(result.currentMajor).toBe('45')
    expect(result.previousMajor).toBe('45')
    expect(result.removedDirs).toEqual([])
    expect(result.markerWritten).toBe(false)
    for (const dir of ELECTRON_CACHE_DIRS) {
      expect(existsSync(join(userData, dir, 'index'))).toBe(true)
    }
  })

  it('跨主版本启动：清理 5 个白名单缓存目录、保留 data/ 并更新标记为新主版本', () => {
    const userData = makeTempUserData()
    const { settingsPath, customFilePath } = seedUserData(userData)
    writeFileSync(join(userData, ELECTRON_CACHE_MARKER_FILE), '45\n', 'utf-8')
    seedAllCacheDirs(userData)

    const result = ensureElectronCacheGuard(userData, '46.0.0')

    expect(result.action).toBe('cleaned')
    expect(result.currentMajor).toBe('46')
    expect(result.previousMajor).toBe('45')
    expect(result.removedDirs).toEqual([...ELECTRON_CACHE_DIRS])
    expect(result.failedDirs).toEqual([])
    expect(result.markerWritten).toBe(true)
    for (const dir of ELECTRON_CACHE_DIRS) {
      expect(existsSync(join(userData, dir))).toBe(false)
    }
    expect(readFileSync(join(userData, ELECTRON_CACHE_MARKER_FILE), 'utf-8').trim()).toBe('46')
    expect(existsSync(settingsPath)).toBe(true)
    expect(existsSync(customFilePath)).toBe(true)
  })

  it('异常容错：非法版本、目录删除失败、标记写入失败均不抛错', () => {
    const userData = makeTempUserData()
    seedAllCacheDirs(userData)

    const invalidRes = ensureElectronCacheGuard(userData, 'not-a-version')
    expect(invalidRes.action).toBe('skipped-invalid-version')
    expect(invalidRes.removedDirs).toEqual([])
    for (const dir of ELECTRON_CACHE_DIRS) {
      expect(existsSync(join(userData, dir))).toBe(true)
    }

    const emptyDirRes = ensureElectronCacheGuard('   ', '45.3.1')
    expect(emptyDirRes.action).toBe('skipped-invalid-version')

    // 单个目录删除失败时记录 warn、继续清理其余目录，且暂不覆写标记以便下次重试
    const warnOnRemove = vi.fn()
    const partialUserData = makeTempUserData()
    seedUserData(partialUserData)
    seedAllCacheDirs(partialUserData)
    const partialRes = ensureElectronCacheGuard(partialUserData, '45.3.1', {
      onWarn: warnOnRemove,
      removeDir: (targetPath) => {
        if (targetPath === join(partialUserData, 'GPUCache')) throw new Error('EBUSY')
        rmSync(targetPath, { recursive: true, force: true })
      }
    })
    expect(partialRes.action).toBe('cleaned')
    expect(partialRes.failedDirs).toEqual(['GPUCache'])
    expect(partialRes.removedDirs).toEqual(ELECTRON_CACHE_DIRS.filter((d) => d !== 'GPUCache'))
    expect(partialRes.markerWritten).toBe(false)
    expect(existsSync(join(partialUserData, ELECTRON_CACHE_MARKER_FILE))).toBe(false)
    expect(existsSync(join(partialUserData, 'GPUCache'))).toBe(true)
    expect(warnOnRemove).toHaveBeenCalledTimes(1)

    // 标记文件位置被目录占用，模拟标记写入失败：记录 warn 且不抛错
    const warnOnMarker = vi.fn()
    const blockedDir = makeTempUserData()
    mkdirSync(join(blockedDir, ELECTRON_CACHE_MARKER_FILE), { recursive: true })
    const blockedRes = ensureElectronCacheGuard(blockedDir, '45.3.1', { onWarn: warnOnMarker })
    expect(blockedRes.action).toBe('initialized')
    expect(blockedRes.markerWritten).toBe(false)
    expect(warnOnMarker).toHaveBeenCalled()
  })
})
