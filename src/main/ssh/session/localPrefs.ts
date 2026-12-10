import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'

/**
 * 解析生效的 Shell 配置（显式传入优先，回退到设置，再回退到系统默认）。
 */
export function resolveShellId(
  inputShellId: string | undefined,
  settingsDefaultShell: string | undefined,
  shells: Array<{ id: string }>
): string {
  // 1. 显式传入且有效：直接使用
  if (inputShellId && inputShellId !== 'auto') {
    const found = shells.find(({ id }) => id === inputShellId)
    if (found) return inputShellId
  }

  // 2. 设置里配置了具体 ID 且有效：使用
  if (settingsDefaultShell && settingsDefaultShell !== 'auto') {
    const found = shells.find(({ id }) => id === settingsDefaultShell)
    if (found) return settingsDefaultShell
  }

  // 3. 回退到第一个可用 Shell
  return shells[0]?.id ?? ''
}

function tryExistingAbsoluteDir(raw: string | undefined): string | null {
  const trimmed = raw?.trim()
  if (!trimmed || !isAbsolute(trimmed)) return null
  try {
    if (existsSync(trimmed) && statSync(trimmed).isDirectory()) return trimmed
  } catch {
    /* 无效路径回退 */
  }
  return null
}

/**
 * 解析生效的工作目录（显式传入优先，回退到设置，再回退到家目录；拒绝相对路径）。
 */
export function resolveCwd(
  inputCwd: string | undefined,
  settingsDefaultCwd: string | undefined
): string {
  return tryExistingAbsoluteDir(inputCwd) ?? tryExistingAbsoluteDir(settingsDefaultCwd) ?? homedir()
}
