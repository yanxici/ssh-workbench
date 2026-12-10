import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { resolveCwd, resolveShellId } from '../../src/main/ssh/session/localPrefs'

describe('本地终端偏好设置（生产函数单测）', () => {
  describe('resolveShellId', () => {
    const shells = [
      { id: 'pwsh', label: 'PowerShell 7' },
      { id: 'cmd', label: 'Command Prompt' },
      { id: 'git-bash', label: 'Git Bash' }
    ]

    it('显式传入有效 Shell ID 应优先使用', () => {
      expect(resolveShellId('git-bash', 'pwsh', shells)).toBe('git-bash')
    })

    it('显式传入 auto 应使用设置中的配置', () => {
      expect(resolveShellId('auto', 'cmd', shells)).toBe('cmd')
    })

    it('显式传入无效 Shell ID 应回退到设置', () => {
      expect(resolveShellId('invalid-shell', 'pwsh', shells)).toBe('pwsh')
    })

    it('设置中配置有效 Shell ID 应生效', () => {
      expect(resolveShellId(undefined, 'cmd', shells)).toBe('cmd')
    })

    it('设置中配置 auto 或无效 ID 应回退到第一个可用 Shell', () => {
      expect(resolveShellId(undefined, 'auto', shells)).toBe('pwsh')
      expect(resolveShellId(undefined, 'invalid-shell', shells)).toBe('pwsh')
      expect(resolveShellId(undefined, undefined, shells)).toBe('pwsh')
    })

    it('空 Shell 列表应返回空字符串', () => {
      expect(resolveShellId(undefined, undefined, [])).toBe('')
    })
  })

  describe('resolveCwd', () => {
    const testDir = join(tmpdir(), `test-local-terminal-${Date.now()}`)
    const testFile = join(testDir, 'not-a-dir.txt')

    beforeAll(() => {
      if (!existsSync(testDir)) mkdirSync(testDir, { recursive: true })
      writeFileSync(testFile, 'hello', 'utf-8')
    })

    afterAll(() => {
      if (existsSync(testDir)) rmSync(testDir, { recursive: true, force: true })
    })

    it('显式传入有效绝对目录应优先使用', () => {
      expect(resolveCwd(testDir, tmpdir())).toBe(testDir)
    })

    it('显式传入不存在路径、文件路径或相对路径应回退到设置', () => {
      expect(resolveCwd(join(testDir, 'nonexistent'), tmpdir())).toBe(tmpdir())
      expect(resolveCwd(testFile, tmpdir())).toBe(tmpdir())
      expect(resolveCwd('./relative/path', tmpdir())).toBe(tmpdir())
      expect(resolveCwd('   ', tmpdir())).toBe(tmpdir())
    })

    it('设置中配置有效绝对目录应生效，无效配置回退到家目录', () => {
      expect(resolveCwd(undefined, tmpdir())).toBe(tmpdir())
      expect(resolveCwd(undefined, join(testDir, 'nonexistent'))).toBe(homedir())
      expect(resolveCwd(undefined, testFile)).toBe(homedir())
      expect(resolveCwd(undefined, './rel')).toBe(homedir())
      expect(resolveCwd(undefined, '')).toBe(homedir())
      expect(resolveCwd(undefined, undefined)).toBe(homedir())
    })
  })
})
