import type { LocalShellInfo, LocalShellKind } from '@shared/types'
import { getNative, nativeEnabled, nativeStatus } from './loader'
import type { NativePtyHandle, NativePtyOptions } from './types'

const VALID_SHELL_KINDS = new Set<LocalShellKind>([
  'pwsh',
  'powershell',
  'cmd',
  'git-bash',
  'wsl',
  'sh'
])

function normalizeShellKind(kind: string): LocalShellKind {
  return VALID_SHELL_KINDS.has(kind as LocalShellKind) ? (kind as LocalShellKind) : 'sh'
}

/** 枚举本机可用终端 Shell；原生核心未加载或被禁用时返回空数组 */
export function listLocalShells(): LocalShellInfo[] {
  const native = getNative()
  if (!native || typeof native.listLocalShells !== 'function') return []
  try {
    return native.listLocalShells().map(({ id, kind, label, path, args }) => ({
      id,
      kind: normalizeShellKind(kind),
      label,
      path,
      args: Array.isArray(args) && args.length > 0 ? args : undefined
    }))
  } catch {
    return []
  }
}

/** 打开原生本地 PTY；原生核心未加载或被禁用时抛出清晰中文错误 */
export function openNativePty(
  options: NativePtyOptions,
  onData: (chunk: Buffer) => void,
  onExit?: (exitCode: number | null) => void
): NativePtyHandle {
  if (!nativeEnabled()) {
    throw new Error('原生核心已禁用（PORTIX_NATIVE=0），无法启动本地终端')
  }
  const native = getNative()
  if (!native || typeof native.NativePty?.open !== 'function') {
    const reason = nativeStatus().reason
    throw new Error(
      reason
        ? `Portix 原生核心不可用，无法启动本地终端：${reason}`
        : 'Portix 原生核心未加载，无法启动本地终端'
    )
  }
  return native.NativePty['open'](options, onData, onExit)
}
