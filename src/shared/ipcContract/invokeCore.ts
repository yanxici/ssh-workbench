import type {
  AppSettings,
  Command,
  CommandHistoryEntry,
  CommandInput,
  ConnExportOptions,
  ConnExportResult,
  ConnImportMode,
  ConnImportPreview,
  ConnImportResult,
  Connection,
  ConnectionInput,
  ExportCommandsResult,
  ExportHighlightRulesResult,
  ExternalImportMode,
  ExternalImportPreview,
  ExternalImportResult,
  ExternalImportSource,
  HighlightRule,
  HistoryFilter,
  ImportCommandsResult,
  ImportHighlightRulesResult,
  KnownHostInfo,
  KnownHostProbe,
  LocalShellInfo,
  OpenLocalSessionInput,
  ParsedSshCommand,
  SerialPortInfo,
  SessionInfo,
  StorePaths,
  TestConnectionInput,
  TestConnectionResult,
  TftpServerState
} from '../types'
import type {
  SessionOpenInput,
  SessionOpenShellInput,
  SessionExportBufferInput,
  CanceledResult,
  SessionExportBufferResult,
  PickPrivateKeyResult,
  ImportPickResult,
  ExtImportPickResult
} from './types'

export interface IpcInvokeCoreContract {
  /* 连接管理 */
  'conn:list': { args: []; result: Connection[] }
  'conn:save': { args: [ConnectionInput]; result: Connection }
  'conn:delete': { args: [string]; result: void }
  'conn:test': { args: [TestConnectionInput]; result: TestConnectionResult }
  'conn:has-secret': { args: [string]; result: boolean }
  'conn:parse-ssh-cmd': { args: [string?]; result: ParsedSshCommand }
  'conn:pick-key': { args: []; result: PickPrivateKeyResult }
  'conn:export': { args: [ConnExportOptions]; result: ConnExportResult | CanceledResult }
  'conn:import-pick': { args: []; result: ImportPickResult }
  'conn:import-preview': { args: [string, string?]; result: ConnImportPreview }
  'conn:import-apply': {
    args: [string, string | undefined, ConnImportMode]
    result: ConnImportResult
  }
  'conn:ext-import-pick': { args: [ExternalImportSource]; result: ExtImportPickResult }
  'conn:ext-import-preview': {
    args: [ExternalImportSource, string[]]
    result: ExternalImportPreview
  }
  'conn:ext-import-apply': {
    args: [ExternalImportSource, string[], ExternalImportMode]
    result: ExternalImportResult
  }
  'conn:rename-group': { args: [string, string]; result: number }
  'conn:delete-group': { args: [string]; result: number }
  'conn:delete-many': { args: [string[]]; result: number }
  'conn:update-tags': {
    args: [string[], string[], ('add' | 'remove' | 'replace')?]
    result: number
  }

  /* 会话 / 终端 */
  'session:open': { args: [SessionOpenInput]; result: void }
  'session:openLocal': { args: [OpenLocalSessionInput]; result: SessionInfo }
  'local:listShells': { args: []; result: LocalShellInfo[] }
  'session:openShell': { args: [SessionOpenShellInput]; result: void }
  'session:close': { args: [string]; result: void }
  'session:write': { args: [string, string]; result: void }
  'session:resize': { args: [string, number, number]; result: void }
  'session:broadcast': { args: [string[], string]; result: void }
  'session:list': { args: []; result: SessionInfo[] }
  'session:setBaud': { args: [string, number]; result: number }
  'session:break': { args: [string, number?]; result: void }
  'session:export-buffer': { args: [SessionExportBufferInput]; result: SessionExportBufferResult }
  'session:reconnect-cancel': { args: [string]; result: void }

  /* 串口 */
  'serial:list': { args: []; result: SerialPortInfo[] }
  'serial:refresh': { args: []; result: SerialPortInfo[] }

  /* TFTP */
  'tftp:start': { args: [string, number?]; result: TftpServerState }
  'tftp:stop': { args: []; result: TftpServerState }
  'tftp:state': { args: []; result: TftpServerState }

  /* 常用命令 / 历史 */
  'cmd:list': { args: []; result: Command[] }
  'cmd:save': { args: [CommandInput]; result: Command }
  'cmd:delete': { args: [string]; result: void }
  'cmd:reorder': { args: [string[]]; result: void }
  'cmd:renameGroup': { args: [string, string]; result: number }
  'cmd:deleteGroup': { args: [string]; result: number }
  'cmd:import': { args: ['merge' | 'replace']; result: ImportCommandsResult }
  'cmd:export': { args: []; result: ExportCommandsResult }
  'cmd:touch': { args: [string]; result: Command | null }
  'hist:list': { args: [HistoryFilter?]; result: CommandHistoryEntry[] }
  'hist:add': { args: [Omit<CommandHistoryEntry, 'id'>]; result: CommandHistoryEntry }
  'hist:clear': { args: [string?]; result: void }

  /* 设置 / 主机指纹 / 剪贴板 */
  'settings:get': { args: []; result: AppSettings }
  'settings:set': { args: [Partial<AppSettings>]; result: AppSettings }
  'store:paths': { args: []; result: StorePaths }
  'highlight:export': { args: [HighlightRule[]]; result: ExportHighlightRulesResult }
  'highlight:import': { args: []; result: ImportHighlightRulesResult }
  'known:list': { args: []; result: KnownHostInfo[] }
  'known:delete': { args: [string]; result: void }
  'known:probe': { args: [string, number]; result: KnownHostProbe }
  'known:refresh': { args: [string, number, string?, boolean?]; result: KnownHostInfo }
  'clip:read': { args: []; result: string }
  'clip:write': { args: [string]; result: void }

  /* SFTP */
}
