import type { LocalShellInfo } from '@shared/types'

/** 「自动检测」的哨兵值：与主进程 resolveShellId 的约定一致 */
export const AUTO_SHELL = 'auto'

/** 设置里的 defaultShell 归一化：缺省 / 空串都视为自动 */
export function normalizeDefaultShell(raw: string | undefined): string {
  const v = raw?.trim()
  return v ? v : AUTO_SHELL
}

export interface ShellOption {
  value: string
  /** 探测到的 Shell 用其 label；自动与失效项由调用方配文案 */
  label?: string
  /** 设置里保存的 Shell 这次没探测到（卸载 / 换机器同步过来的设置） */
  missing?: boolean
}

/**
 * 下拉选项：自动 + 探测列表；当前保存值不在列表里时追加一个「未检测到」项。
 *
 * 为什么不直接回退显示「自动」：那样用户一打开设置页看到的就和保存的值不一致，
 * 稍一操作还会把原值静默覆盖掉。保留原值、标明失效，让人自己决定换不换。
 */
export function buildShellOptions(shells: LocalShellInfo[], current: string): ShellOption[] {
  const opts: ShellOption[] = [{ value: AUTO_SHELL }]
  for (const s of shells) opts.push({ value: s.id, label: s.label })
  if (current !== AUTO_SHELL && !shells.some((s) => s.id === current)) {
    opts.push({ value: current, missing: true })
  }
  return opts
}
