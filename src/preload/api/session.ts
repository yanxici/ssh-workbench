import { IPC } from '@shared/ipc'
import type {
  Command,
  CommandHistoryEntry,
  CommandInput,
  ExportCommandsResult,
  HistoryFilter,
  ImportCommandsResult,
  IpcResult,
  LocalShellInfo,
  OpenLocalSessionInput,
  SessionInfo,
  TftpServerState
} from '@shared/types'
import { invoke } from './ipc'

export const sessionApi = {
  listLocalShells: (): Promise<IpcResult<LocalShellInfo[]>> => invoke(IPC.LOCAL_LIST_SHELLS),
  openLocal: (input: OpenLocalSessionInput): Promise<IpcResult<SessionInfo>> =>
    invoke(IPC.SESSION_OPEN_LOCAL, input),
  open: (input: {
    sessionId: string
    connectionId: string
    cols: number
    rows: number
  }): Promise<IpcResult<void>> => invoke(IPC.SESSION_OPEN, input),
  openShell: (input: {
    sessionId: string
    connectionId: string
    hostSessionId: string
    cols: number
    rows: number
  }): Promise<IpcResult<void>> => invoke(IPC.SESSION_OPEN_SHELL, input),
  close: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.SESSION_CLOSE, sessionId),
  /** 取消该会话正在进行的自动重连 */
  reconnectCancel: (sessionId: string): Promise<IpcResult<void>> =>
    invoke(IPC.SESSION_RECONNECT_CANCEL, sessionId),
  write: (sessionId: string, data: string): Promise<IpcResult<void>> =>
    invoke(IPC.SESSION_WRITE, sessionId, data),
  resize: (sessionId: string, cols: number, rows: number): Promise<IpcResult<void>> =>
    invoke(IPC.SESSION_RESIZE, sessionId, cols, rows),
  broadcast: (sessionIds: string[], data: string): Promise<IpcResult<void>> =>
    invoke(IPC.SESSION_BROADCAST, sessionIds, data),
  list: (): Promise<IpcResult<SessionInfo[]>> => invoke(IPC.SESSION_LIST),
  /**
   * 在线切换串口波特率，返回实际生效的值（主进程会把非法值收敛回旧速率）。
   * 返回 number 而不是 void：输入框要按真实生效值回填，否则用户会以为
   * 填的 3000000 生效了，而驱动其实还跑在 115200。
   */
  setBaud: (sessionId: string, baudRate: number): Promise<IpcResult<number>> =>
    invoke(IPC.SESSION_SET_BAUD, sessionId, baudRate),
  /** 发 BREAK；durationMs 缺省 250，主进程夹到 50..2000 */
  break: (sessionId: string, durationMs?: number): Promise<IpcResult<void>> =>
    invoke(IPC.SESSION_BREAK, sessionId, durationMs),
  /** 导出当前终端缓冲纯文本 */
  exportBuffer: (
    suggestedName: string,
    content: string
  ): Promise<IpcResult<{ canceled: true } | { canceled: false; path: string; bytes: number }>> =>
    invoke(IPC.SESSION_EXPORT_BUFFER, { suggestedName, content })
}

/**
 * 串口设备枚举。
 *
 * 渲染层不缓存这份列表：USB 转串口可以在任意时刻插拔，连接编辑器
 * 每次打开都该拿最新的。插拔变化走 on.serialPorts 主动推送。
 */

export const tftpApi = {
  start: (filePath: string, port?: number): Promise<IpcResult<TftpServerState>> =>
    invoke(IPC.TFTP_START, filePath, port),
  stop: (): Promise<IpcResult<TftpServerState>> => invoke(IPC.TFTP_STOP),
  state: (): Promise<IpcResult<TftpServerState>> => invoke(IPC.TFTP_STATE)
}


export const commandApi = {
  list: (): Promise<IpcResult<Command[]>> => invoke(IPC.CMD_LIST),    save: (input: CommandInput): Promise<IpcResult<Command>> => invoke(IPC.CMD_SAVE, input),
  remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.CMD_DELETE, id),
  reorder: (ids: string[]): Promise<IpcResult<void>> => invoke(IPC.CMD_REORDER, ids),
  renameGroup: (from: string, to: string): Promise<IpcResult<number>> =>
    invoke(IPC.CMD_RENAME_GROUP, from, to),
  deleteGroup: (group: string): Promise<IpcResult<number>> =>
    invoke(IPC.CMD_DELETE_GROUP, group),
  import: (mode: 'merge' | 'replace'): Promise<IpcResult<ImportCommandsResult>> =>
    invoke(IPC.CMD_IMPORT, mode),
  export: (): Promise<IpcResult<ExportCommandsResult>> => invoke(IPC.CMD_EXPORT),
  /** 执行成功后打点：useCount+1 / lastUsedAt，驱动「最近 / 最常用」 */
  touch: (id: string): Promise<IpcResult<Command | null>> => invoke(IPC.CMD_TOUCH, id)
}


export const historyApi = {
  list: (filter?: HistoryFilter): Promise<IpcResult<CommandHistoryEntry[]>> =>
    invoke(IPC.HIST_LIST, filter),
  add: (entry: Omit<CommandHistoryEntry, 'id'>): Promise<IpcResult<CommandHistoryEntry>> =>
    invoke(IPC.HIST_ADD, entry),
  clear: (connectionId?: string): Promise<IpcResult<void>> => invoke(IPC.HIST_CLEAR, connectionId)
}

