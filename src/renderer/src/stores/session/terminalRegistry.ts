import type { Terminal } from '@xterm/xterm'
import type { FitAddon } from '@xterm/addon-fit'
import type { SearchAddon } from '@xterm/addon-search'

/**
 * 终端实例注册表：TerminalView 挂载时注册，卸载时注销。
 * 会话事件（EVT_SESSION_DATA）到达时按 sessionId 直接写入对应 xterm。
 */
export interface TerminalEntry {
  term: Terminal
  fit: FitAddon
  search: SearchAddon
}

export const terminalRegistry = new Map<string, TerminalEntry>()
