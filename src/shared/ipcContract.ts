/**
 * IPC 契约唯一来源：每个 invoke 通道的入参元组与返回值、每个事件的载荷。
 *
 * 为什么单独一层：通道常量（ipc.ts）只保证「名字一致」，不保证「形状一致」。
 * 以前 preload 的 `invoke<T>(channel: string, ...args: unknown[])` 与主进程的
 * `handle<A = never[], R = unknown>` 各写各的泛型，参数类型改错也能过 tsc。
 *
 * 这里把「通道 → { args, result }」写成显式接口，并在文件末尾用
 * `Record<Missing, never>` 做双向覆盖断言：漏一个通道、或写了常量表里
 * 不存在的通道，都会直接编译失败。
 *
 * 约束：shared 不得依赖 Electron/Node 或任一端代码，所以这里只 import 类型。
 */
import type { IpcChannel, IpcEventChannel, IpcInvokeChannel } from './ipc'
import type {
  AppSettings,
  BackupDetail,
  BackupDiffResult,
  BackupMeta,
  BatchProgressEvent,
  BatchSessionResult,
  BundleOptions,
  BundlePreview,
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
  DeviceProfile,
  DeviceProfileInput,
  DiagProgressEvent,
  DiagReport,
  DiagReportMeta,
  DiagSection,
  DiagSectionInput,
  DiscoverHost,
  DiscoverProgressEvent,
  ErrorEntry,
  ErrorLogStats,
  ExportCommandsResult,
  ExportHighlightRulesResult,
  ExternalImportMode,
  ExternalImportPreview,
  ExternalImportResult,
  ExternalImportSource,
  FirmwareFileInfo,
  FirmwareLogEvent,
  FirmwareUpgradeResult,
  FirmwareVerifyResult,
  HighlightRule,
  HistoryFilter,
  ImportCommandsResult,
  ImportHighlightRulesResult,
  KnownHostInfo,
  KnownHostProbe,
  LatencyEvent,
  LocalFile,
  MdnsService,
  MetricsEvent,
  NetInterfaceInfo,
  NetProbeResult,
  ParsedSshCommand,
  ReconnectEvent,
  RemoteFile,
  RemoteListeningPort,
  RemoteText,
  RemoteTextRange,
  RemoteTextStreamChunk,
  RemoteTextStreamStart,
  NativeEditorSearchResult,
  SerialPortInfo,
  SessionDataEvent,
  SessionInfo,
  SessionLogFile,
  SessionLogChunk,
  SessionLogReadRequest,
  SessionLogSession,
  SessionStatusEvent,
  SftpBackendMode,
  SftpModeEvent,
  SshExecResult,
  StorePaths,
  TaskNotifyPayload,
  TestConnectionInput,
  TestConnectionResult,
  TextEncoding,
  TftpLogEvent,
  TftpServerState,
  TransferProgressEvent,
  TransferRecord,
  TrzszTransferState,
  TunnelConfig,
  TunnelInput,
  TunnelRuntimeInfo,
  UpdateStatus,
  UploadScanResult,
  ZmodemConfirmEvent,
  ZmodemStateEvent
} from './types'

/* ------------------------------------------------------------------ *
 *  复用的小结构
 * ------------------------------------------------------------------ */

export interface SessionOpenInput {
  sessionId: string
  connectionId: string
  cols: number
  rows: number
}

export interface SessionOpenShellInput extends SessionOpenInput {
  hostSessionId: string
}

export interface SessionExportBufferInput {
  suggestedName: string
  content: string
}

export type CanceledResult = { canceled: true }
export type SavedFileResult = { canceled: false; path: string; bytes: number }
export type SessionExportBufferResult = CanceledResult | SavedFileResult

export interface PickPrivateKeyResult {
  canceled: boolean
  path?: string
  type?: string
  encrypted?: boolean
}

export interface ImportPickResult {
  canceled: boolean
  path?: string
  encrypted?: boolean
}

export interface ExtImportPickResult {
  canceled: boolean
  paths?: string[]
  root?: string
  defaultPath?: string
}

export interface SftpListManyResult {
  dirs: Record<string, RemoteFile[]>
  errors: Record<string, string>
}

export interface SftpBootstrapResult {
  home: string
  files: RemoteFile[]
}

export interface SftpUploadOptions {
  keepRoot?: boolean
  force?: boolean
}

export interface SftpDialogResult {
  canceled: boolean
  count: number
}

export interface DownloadDirResult {
  canceled: boolean
  dir: string
}

export interface TransferRecordStats {
  total: number
  withDetail: number
}

export interface ZmChooseDirResult {
  canceled: boolean
  dir?: string
}

export interface TunnelQuickStartInput {
  targetHost: string
  targetPort: number
  process?: string
}

export interface TunnelPromoteResult {
  config: TunnelConfig
  runtime: TunnelRuntimeInfo
}

export interface BackupRestoreResult {
  restored: number
  failed: Array<{ path: string; error: string }>
}

export interface UpdateInstallOptions {
  later?: boolean
}

export interface NotifyClickEvent {
  sessionId: string
}

/* ------------------------------------------------------------------ *
 *  invoke 契约：177 个非 EVT_ 通道
 * ------------------------------------------------------------------ */

export interface IpcInvokeContract {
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
  'sftp:list': { args: [string, string]; result: RemoteFile[] }
  'sftp:list-many': { args: [string, string[]]; result: SftpListManyResult }
  'sftp:bootstrap': { args: [string]; result: SftpBootstrapResult }
  'sftp:home': { args: [string]; result: string }
  'sftp:mkdir': { args: [string, string]; result: void }
  'sftp:delete': { args: [string, string]; result: void }
  'sftp:rename': { args: [string, string, string]; result: void }
  'sftp:chmod': { args: [string, string, number]; result: void }
  'sftp:read': { args: [string, string]; result: RemoteText }
  'sftp:read-begin': { args: [string, string]; result: RemoteTextStreamStart }
  'sftp:read-next': { args: [string]; result: RemoteTextStreamChunk }
  'sftp:read-cancel': { args: [string]; result: void }
  'sftp:write': { args: [string, string, string, TextEncoding?]; result: void }
  'sftp:upload': { args: [string, string[], string, SftpUploadOptions?]; result: string[] }
  'sftp:download': { args: [string, string[], string]; result: string[] }
  'sftp:upload-dialog': { args: [string, string, boolean?]; result: SftpDialogResult }
  'sftp:upload-folder-dialog': {
    args: [string, string, boolean?, boolean?]
    result: SftpDialogResult
  }
  'sftp:scan-folders': { args: [string[]]; result: UploadScanResult }
  'sftp:download-dialog': { args: [string, string[]]; result: SftpDialogResult }
  'sftp:downloads-dir': { args: []; result: string }
  'sftp:pick-download-dir': { args: []; result: DownloadDirResult }
  'sftp:transfer-pause': { args: [string]; result: boolean }
  'sftp:transfer-resume': { args: [string]; result: boolean }
  'sftp:transfer-cancel': { args: [string]; result: boolean }
  'sftp:open-local': { args: [string, string]; result: void }
  'sftp:stat': {
    args: [string, string]
    result: { size: number; mtime: number; isDirectory: boolean }
  }
  'sftp:read-range': { args: [string, string, number, number]; result: RemoteTextRange }
  'sftp:mode': { args: [string]; result: SftpBackendMode }

  'editor:search-native': {
    args: [string, string | null, string, boolean, number]
    result: NativeEditorSearchResult
  }
  'editor:search-evict': { args: [string]; result: void }

  /* 传输记录 */
  'transfer:record-list': { args: []; result: TransferRecord[] }
  'transfer:record-upsert': { args: [TransferRecord]; result: void }
  'transfer:record-retried': { args: [string, string]; result: void }
  'transfer:record-stats': { args: []; result: TransferRecordStats }
  'transfer:record-sweep': { args: []; result: number }
  'transfer:reveal': { args: [string]; result: void }
  'transfer:open-dir': { args: [string]; result: void }

  /* ZMODEM */
  'zm:confirm': { args: [string, boolean, boolean?]; result: void }
  'zm:choose-dir': { args: [string]; result: ZmChooseDirResult }
  'zm:abort': { args: [string]; result: void }
  'zm:state': { args: [string]; result: ZmodemStateEvent | null }

  /* trzsz */
  'trzsz:upload': { args: [string, string[]?]; result: void }
  'trzsz:cancel': { args: [string]; result: void }

  /* 本地文件系统 */
  'local:home': { args: []; result: string }
  'local:drives': { args: []; result: string[] }
  'local:list': { args: [string]; result: LocalFile[] }
  'local:mkdir': { args: [string, string]; result: void }
  'local:delete': { args: [string[]]; result: void }
  'local:rename': { args: [string, string]; result: void }

  /* 会话日志 / 错误日志 */
  'log:list': { args: []; result: SessionLogFile[] }
  'log:read': { args: [string]; result: string }
  'log:open-index': { args: [string]; result: SessionLogSession }
  'log:replay-mode': { args: []; result: 'legacy' | 'indexed' }
  'log:read-index': { args: [SessionLogReadRequest]; result: SessionLogChunk }
  'log:close-index': { args: [string]; result: void }
  'log:delete': { args: [string]; result: void }
  'log:export': { args: [string]; result: { canceled: boolean; path?: string } }
  'log:open-dir': { args: []; result: void }
  'err:list': { args: []; result: ErrorEntry[] }
  'err:stats': { args: []; result: ErrorLogStats }
  'err:clear': { args: []; result: void }
  'err:delete': { args: [string]; result: void }
  'err:export': { args: []; result: SessionExportBufferResult }
  'err:report': {
    args: [{ source: string; title: string; detail?: string }]
    result: ErrorEntry | null
  }

  /* 隧道 */
  'tunnel:list': { args: []; result: TunnelConfig[] }
  'tunnel:save': { args: [TunnelInput]; result: TunnelConfig }
  'tunnel:delete': { args: [string]; result: void }
  'tunnel:start': { args: [string, string]; result: TunnelRuntimeInfo }
  'tunnel:stop': { args: [string]; result: void }
  'tunnel:states': { args: []; result: TunnelRuntimeInfo[] }
  'tunnel:discover-ports': { args: [string]; result: RemoteListeningPort[] }
  'tunnel:quick-start': { args: [string, TunnelQuickStartInput]; result: TunnelRuntimeInfo }
  'tunnel:promote': { args: [string, string?]; result: TunnelPromoteResult }
  'tunnel:open-local': { args: ['http' | 'https', number]; result: void }

  /* 诊断 / 批量 / 档案 / 指标 */
  'diag:sections': { args: []; result: DiagSection[] }
  'diag:section-save': { args: [DiagSectionInput]; result: DiagSection }
  'diag:section-delete': { args: [string]; result: void }
  'diag:run': { args: [string, string, string[]]; result: DiagReport }
  'diag:cancel': { args: [string]; result: void }
  'diag:reports': { args: []; result: DiagReportMeta[] }
  'diag:report-read': { args: [string]; result: DiagReport }
  'diag:report-delete': { args: [string]; result: void }
  'diag:report-export': {
    args: [string, 'md' | 'html']
    result: { canceled: boolean; path?: string }
  }
  'diag:report-text': { args: [string, 'md' | 'html']; result: string }
  'diag:reports-open-dir': { args: []; result: void }
  'diag:bundle-preview': { args: [string]; result: BundlePreview }
  'diag:bundle-export': {
    args: [string, BundleOptions]
    result: { canceled: boolean; path?: string; size?: number; entries?: number }
  }
  'diag:bundle-reveal': { args: [string]; result: void }
  'batch:run': { args: [string, string[], string, number]; result: BatchSessionResult[] }
  'batch:cancel': { args: [string]; result: void }
  'profile:list': { args: []; result: DeviceProfile[] }
  'profile:save': { args: [DeviceProfileInput]; result: DeviceProfile }
  'profile:delete': { args: [string]; result: void }
  'metrics:start': { args: [string, number?]; result: void }
  'metrics:stop': { args: [string]; result: void }
  'metrics:states': { args: []; result: string[] }

  /* 固件 / 网络 / 发现 */
  'fw:pick-file': { args: []; result: { canceled: boolean; file?: FirmwareFileInfo } }
  'fw:upload': { args: [string, string, string]; result: { taskId: string; remotePath: string } }
  'fw:verify': { args: [string, string, string]; result: FirmwareVerifyResult }
  'fw:upgrade': {
    args: [string, string, string, number]
    result: FirmwareUpgradeResult
  }
  'fw:cancel': { args: [string]; result: void }
  'fw:reboot': { args: [string, string]; result: void }
  'net:probe': { args: [string, number, number?]; result: NetProbeResult }
  'ssh:exec': { args: [string, string, number?]; result: SshExecResult }
  'discover:ifaces': { args: []; result: NetInterfaceInfo[] }
  'discover:scan': { args: [string, string, number[], number?]; result: DiscoverHost[] }
  'discover:cancel': { args: [string]; result: void }
  'discover:mdns': { args: [number?]; result: MdnsService[] }

  /* 备份 */
  'backup:list': { args: []; result: BackupMeta[] }
  'backup:create': { args: [string, string, string[]]; result: BackupDetail }
  'backup:delete': { args: [string]; result: void }
  'backup:detail': { args: [string]; result: BackupDetail }
  'backup:diff': { args: [string, string, string]; result: BackupDiffResult }
  'backup:restore': { args: [string, string, string[]]; result: BackupRestoreResult }
  'backup:cancel': { args: [string]; result: void }
  'backup:open-dir': { args: []; result: void }

  /* 窗口 / 通知 / 更新 */
  'win:minimize': { args: []; result: void }
  'win:toggle-max': { args: []; result: void }
  'win:close': { args: []; result: void }
  'win:focus': { args: []; result: void }
  'win:is-focused': { args: []; result: boolean }
  'notify:show': { args: [TaskNotifyPayload]; result: boolean }
  'update:state': { args: []; result: UpdateStatus }
  'update:check': { args: [boolean?]; result: UpdateStatus }
  'update:download': { args: []; result: UpdateStatus }
  'update:install': { args: [UpdateInstallOptions?]; result: UpdateStatus }
  'update:open-release': { args: []; result: void }
  'update:open-mirror': { args: []; result: void }
  'support:bundle': { args: []; result: SessionExportBufferResult }
}

/* ------------------------------------------------------------------ *
 *  event 契约：20 个 EVT_ 通道
 * ------------------------------------------------------------------ */

export interface IpcEventContract {
  'evt:update-status': UpdateStatus
  'evt:session-data': SessionDataEvent
  'evt:zmodem-state': ZmodemStateEvent
  'evt:zmodem-confirm': ZmodemConfirmEvent
  'evt:session-status': SessionStatusEvent
  'evt:session-latency': LatencyEvent
  'evt:reconnect': ReconnectEvent
  'evt:transfer-progress': TransferProgressEvent
  'evt:tunnel-status': TunnelRuntimeInfo
  'evt:diag-progress': DiagProgressEvent
  'evt:batch-progress': BatchProgressEvent
  'evt:metrics': MetricsEvent
  'evt:fw-log': FirmwareLogEvent
  'evt:discover-progress': DiscoverProgressEvent
  'evt:serial-ports': SerialPortInfo[]
  'evt:tftp-log': TftpLogEvent
  'evt:notify-click': NotifyClickEvent
  'evt:trzsz-state': { sessionId: string } & TrzszTransferState
  'evt:transfer-record-changed': void
  'evt:sftp-mode': SftpModeEvent
}

/* ------------------------------------------------------------------ *
 *  双向覆盖断言：漏通道 / 多通道都编译失败
 * ------------------------------------------------------------------ */

export type IpcInvokeMissing = Exclude<IpcInvokeChannel, keyof IpcInvokeContract>
export type IpcInvokeExtra = Exclude<keyof IpcInvokeContract, IpcInvokeChannel>
export type IpcEventMissing = Exclude<IpcEventChannel, keyof IpcEventContract>
export type IpcEventExtra = Exclude<keyof IpcEventContract, IpcEventChannel>

export const __ipcInvokeCoverage: Record<IpcInvokeMissing, never> = {}
export const __ipcInvokeNoExtra: Record<IpcInvokeExtra, never> = {}
export const __ipcEventCoverage: Record<IpcEventMissing, never> = {}
export const __ipcEventNoExtra: Record<IpcEventExtra, never> = {}

/** 任意 IpcChannel 的类型集合（供外部做穷尽检查） */
export type ContractedChannel = IpcChannel
