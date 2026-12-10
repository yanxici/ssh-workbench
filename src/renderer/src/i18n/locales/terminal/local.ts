// 本地终端（本机 PTY）词典分片：单独成文件，避免 terminal.ts 逼近 20 KB 体积门禁
// 由 terminal.ts 合并重导出

export const zhTerminalLocal = {
  'term.local.title': '本地终端',
  'term.local.openFailed': '打开本地终端失败',
  'term.local.exited': '本地 Shell 已退出',
  'term.local.exitedHint': 'Shell 进程已结束，可以重新打开一个本地终端。',
  'term.local.reopen': '重新打开',
  'term.local.openDefault': '打开本地终端',
  'term.local.selectShell': '选择 Shell',
  'term.local.listFailed': '获取本地 Shell 列表失败',
  'term.local.loading': '正在探测 Shell...',
  'term.local.noShells': '未检测到可用 Shell'
} as const

export const enTerminalLocal: Record<keyof typeof zhTerminalLocal, string> = {
  'term.local.title': 'Local terminal',
  'term.local.openFailed': 'Failed to open local terminal',
  'term.local.exited': 'Local shell exited',
  'term.local.exitedHint': 'The shell process has ended. You can open a new local terminal.',
  'term.local.reopen': 'Reopen',
  'term.local.openDefault': 'Open local terminal',
  'term.local.selectShell': 'Select shell',
  'term.local.listFailed': 'Failed to list local shells',
  'term.local.loading': 'Detecting shells...',
  'term.local.noShells': 'No shells available'
}
