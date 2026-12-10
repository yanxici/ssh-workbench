/*
 * 会话 store 薄门面：实现按职责拆在 stores/session/ 下（类型 / 终端注册表 /
 * 建连 slice / 标签生命周期 slice / store 本体 / selector hooks）。
 * 这里只做再导出，保持拆分前的对外导出面完全不变；子模块不得反向 import 本文件。
 */
export { terminalRegistry, type TerminalEntry } from './session/terminalRegistry'
export type { SessionUi, SidebarView } from './session/types'
export { useSessionStore } from './session/store'
export {
  activeSession,
  canMultiShell,
  getSessionById,
  hasRemoteShell,
  isLocalSession,
  isSshSession,
  pickSshSession,
  useActiveEnv,
  useSessionById,
  useSessionIndex,
  useSshSessions
} from './session/selectors'
