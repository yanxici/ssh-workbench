import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron'
import { IPC, type IpcEventChannel, type IpcInvokeChannel } from '@shared/ipc'
import type { IpcEventContract, IpcInvokeContract } from '@shared/ipcContract'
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
  IpcResult,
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
} from '@shared/types'

/*
 * 这 6 个类型原先定义在本文件。为了让 shared/ipcContract.ts 能引用，
 * 已上移到 @shared/types；这里保留 re-export，外部历史 import 不断。
 */
export type {
  ExportCommandsResult,
  ImportCommandsResult,
  KnownHostInfo,
  KnownHostProbe,
  LatencyEvent,
  StorePaths
} from '@shared/types'

/**
 * 预加载桥 —— 渲染进程与主进程之间的唯一通道。
 *
 * 渲染层通过 window.api.* 调用全部能力；所有方法返回统一的 IpcResult<T>，
 * 渲染层不会接触到主进程异常。这一层是刻意收窄的边界：
 * 将来若替换底层（如迁移 Tauri），只需重写本文件与主进程，渲染层不动。
 */

type InvokeArgs<C extends IpcInvokeChannel> =
  IpcInvokeContract[C] extends { args: infer A extends unknown[] } ? A : never
type InvokeResult<C extends IpcInvokeChannel> = IpcInvokeContract[C]['result']

/**
 * 强类型 invoke：参数元组与返回类型都来自 IpcInvokeContract。
 *
 * 注意这里没有把 `channel` 放宽成 string —— 放宽会让契约覆盖断言形同虚设。
 */
function invoke<C extends IpcInvokeChannel>(
  channel: C,
  ...args: InvokeArgs<C>
): Promise<IpcResult<InvokeResult<C>>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<IpcResult<InvokeResult<C>>>
}

/** 少数窗口控制通道不包 IpcResult（返回值就是裸的 void/boolean）。 */
function invokeRaw<C extends IpcInvokeChannel>(
  channel: C,
  ...args: InvokeArgs<C>
): Promise<InvokeResult<C>> {
  return ipcRenderer.invoke(channel, ...args) as Promise<InvokeResult<C>>
}

function subscribe<C extends IpcEventChannel>(
  channel: C,
  cb: (payload: IpcEventContract[C]) => void
): () => void {
  const listener = (_event: IpcRendererEvent, payload: IpcEventContract[C]): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => {
    ipcRenderer.removeListener(channel, listener)
  }
}

export const api = {
  conn: {
    list: (): Promise<IpcResult<Connection[]>> => invoke(IPC.CONN_LIST),
    save: (input: ConnectionInput): Promise<IpcResult<Connection>> => invoke(IPC.CONN_SAVE, input),
    remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.CONN_DELETE, id),
    pickPrivateKey: (): Promise<
      IpcResult<{ canceled: boolean; path?: string; type?: string; encrypted?: boolean }>
    > => invoke(IPC.CONN_PICK_KEY),
    exportToFile: (
      opts: ConnExportOptions
    ): Promise<IpcResult<ConnExportResult | { canceled: true }>> => invoke(IPC.CONN_EXPORT, opts),
    importPick: (): Promise<IpcResult<{ canceled: boolean; path?: string; encrypted?: boolean }>> =>
      invoke(IPC.CONN_IMPORT_PICK),
    importPreview: (path: string, passphrase?: string): Promise<IpcResult<ConnImportPreview>> =>
      invoke(IPC.CONN_IMPORT_PREVIEW, path, passphrase),
    importApply: (
      path: string,
      passphrase: string | undefined,
      mode: ConnImportMode
    ): Promise<IpcResult<ConnImportResult>> =>
      invoke(IPC.CONN_IMPORT_APPLY, path, passphrase, mode),
    /**
     * 选择外部客户端的配置目录 / 文件，返回可直接交给 preview 的路径数组。
     *
     * 目录（MobaXterm / SecureCRT 的 Sessions、FinalShell 的 conn 目录）由主进程
     * 递归扫描并登记进白名单，渲染层拿到的只是路径字符串。
     */
    extImportPick: (
      source: ExternalImportSource
    ): Promise<
      IpcResult<{ canceled: boolean; paths?: string[]; root?: string; defaultPath?: string }>
    > => invoke(IPC.CONN_EXT_IMPORT_PICK, source),
    extImportPreview: (
      source: ExternalImportSource,
      paths: string[]
    ): Promise<IpcResult<ExternalImportPreview>> =>
      invoke(IPC.CONN_EXT_IMPORT_PREVIEW, source, paths),
    extImportApply: (
      source: ExternalImportSource,
      paths: string[],
      mode: ExternalImportMode
    ): Promise<IpcResult<ExternalImportResult>> =>
      invoke(IPC.CONN_EXT_IMPORT_APPLY, source, paths, mode),
    test: (input: TestConnectionInput): Promise<IpcResult<TestConnectionResult>> =>
      invoke(IPC.CONN_TEST, input),
    /** 连接分组重命名：返回整组迁移的连接数 */
    renameGroup: (from: string, to: string): Promise<IpcResult<number>> =>
      invoke(IPC.CONN_RENAME_GROUP, from, to),
    /** 连接分组删除：返回连带删除的连接数 */
    deleteGroup: (group: string): Promise<IpcResult<number>> =>
      invoke(IPC.CONN_DELETE_GROUP, group),
    /** 批量删除：一次读改写，返回实际删除条数 */
    removeMany: (ids: string[]): Promise<IpcResult<number>> =>
      invoke(IPC.CONN_DELETE_MANY, ids),
    /** 批量改标签：一次读改写落盘，返回实际改动条数 */
    updateTags: (
      ids: string[],
      tags: string[],
      mode?: 'add' | 'remove' | 'replace'
    ): Promise<IpcResult<number>> => invoke(IPC.CONN_UPDATE_TAGS, ids, tags, mode),
    hasSecret: (id: string): Promise<IpcResult<boolean>> => invoke(IPC.CONN_HAS_SECRET, id),
    parseSshCommand: (text?: string): Promise<IpcResult<ParsedSshCommand>> =>
      invoke(IPC.CONN_PARSE_SSH_CMD, text)
  },

  session: {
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
  },

  /**
   * 串口设备枚举。
   *
   * 渲染层不缓存这份列表：USB 转串口可以在任意时刻插拔，连接编辑器
   * 每次打开都该拿最新的。插拔变化走 on.serialPorts 主动推送。
   */
  serial: {
    list: (): Promise<IpcResult<SerialPortInfo[]>> => invoke(IPC.SERIAL_LIST),
    /** 用户点「刷新」：返回最新列表，并同步主进程热插拔监听的指纹 */
    refresh: (): Promise<IpcResult<SerialPortInfo[]>> => invoke(IPC.SERIAL_REFRESH)
  },

  /**
   * 内置 TFTP 服务端：U-Boot 刷机时给板子供固件。
   *
   * 传的是一个本地文件绝对路径 —— 界面那边用固件升级助手的选文件对话框拿到，
   * 这里不再做目录浏览。
   */
  tftp: {
    start: (filePath: string, port?: number): Promise<IpcResult<TftpServerState>> =>
      invoke(IPC.TFTP_START, filePath, port),
    stop: (): Promise<IpcResult<TftpServerState>> => invoke(IPC.TFTP_STOP),
    state: (): Promise<IpcResult<TftpServerState>> => invoke(IPC.TFTP_STATE)
  },

  command: {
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
  },

  history: {
    list: (filter?: HistoryFilter): Promise<IpcResult<CommandHistoryEntry[]>> =>
      invoke(IPC.HIST_LIST, filter),
    add: (entry: Omit<CommandHistoryEntry, 'id'>): Promise<IpcResult<CommandHistoryEntry>> =>
      invoke(IPC.HIST_ADD, entry),
    clear: (connectionId?: string): Promise<IpcResult<void>> => invoke(IPC.HIST_CLEAR, connectionId)
  },

  settings: {
    get: (): Promise<IpcResult<AppSettings>> => invoke(IPC.SETTINGS_GET),
    set: (patch: Partial<AppSettings>): Promise<IpcResult<AppSettings>> =>
      invoke(IPC.SETTINGS_SET, patch),
    paths: (): Promise<IpcResult<StorePaths>> => invoke(IPC.STORE_PATHS),
    exportHighlight: (rules: HighlightRule[]): Promise<IpcResult<ExportHighlightRulesResult>> =>
      invoke(IPC.HIGHLIGHT_EXPORT, rules),
    importHighlight: (): Promise<IpcResult<ImportHighlightRulesResult>> =>
      invoke(IPC.HIGHLIGHT_IMPORT)
  },

  knownHosts: {
    list: (): Promise<IpcResult<KnownHostInfo[]>> => invoke(IPC.KNOWN_HOSTS_LIST),
    remove: (key: string): Promise<IpcResult<void>> => invoke(IPC.KNOWN_HOSTS_DELETE, key),
    /** 探测设备当前的主机指纹（只握手，不认证、不写库） */
    probe: (host: string, port: number): Promise<IpcResult<KnownHostProbe>> =>
      invoke(IPC.KNOWN_HOSTS_PROBE, host, port),
    /**
     * 更新指纹：不传 fingerprint 时由主进程现场探测一次再写入。
     *
     * confirm 表示「用户已经看过新旧指纹对比、明确同意覆盖」。仅当覆盖值与
     * 记录不同才需要它，主进程会拒绝没有确认的静默覆盖。
     */
    refresh: (
      host: string,
      port: number,
      fingerprint?: string,
      confirm?: boolean
    ): Promise<IpcResult<KnownHostInfo>> =>
      invoke(IPC.KNOWN_HOSTS_REFRESH, host, port, fingerprint, confirm)
  },

  /** 错误日志：用户在设置里能直接查看、复制、导出 */
  errors: {
    list: (): Promise<IpcResult<ErrorEntry[]>> => invoke(IPC.ERR_LIST),
    stats: (): Promise<IpcResult<ErrorLogStats>> => invoke(IPC.ERR_STATS),
    clear: (): Promise<IpcResult<void>> => invoke(IPC.ERR_CLEAR),
    remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.ERR_DELETE, id),
    export: (): Promise<
      IpcResult<{ canceled: true } | { canceled: false; path: string; bytes: number }>
    > => invoke(IPC.ERR_EXPORT),
    /** 渲染层异常上报：窗口崩溃、React 渲染错误、未捕获 Promise 等 */
    report: (input: { source: string; title: string; detail?: string }): Promise<IpcResult<unknown>> =>
      invoke(IPC.ERR_REPORT, input)
  },

  /** 一键诊断包：应用信息 + 错误日志 + 设置 + 启动日志打成 zip（给研发排障） */
  support: {
    exportBundle: (): Promise<
      IpcResult<{ canceled: true } | { canceled: false; path: string; bytes: number }>
    > => invoke(IPC.SUPPORT_BUNDLE)
  },

  /** 内嵌编辑器：主进程原生查找（大文档），Web Worker 是回退 */
  editor: {
    searchNative: (
      key: string,
      text: string | null,
      query: string,
      caseSensitive: boolean,
      limit: number
    ): Promise<IpcResult<NativeEditorSearchResult>> =>
      invoke(IPC.EDITOR_SEARCH_NATIVE, key, text, query, caseSensitive, limit),
    evict: (key: string): Promise<IpcResult<void>> =>
      invoke(IPC.EDITOR_SEARCH_EVICT, key)
  },

  sftp: {
    list: (sessionId: string, path: string): Promise<IpcResult<RemoteFile[]>> =>
      invoke(IPC.SFTP_LIST, sessionId, path),
    /** 批量列多个目录：一次 IPC 拿回整批（展开目录树时省掉 N 次调度往返） */
    listMany: (
      sessionId: string,
      dirs: string[]
    ): Promise<IpcResult<{ dirs: Record<string, RemoteFile[]>; errors: Record<string, string> }>> =>
      invoke(IPC.SFTP_LIST_MANY, sessionId, dirs),
    /** 首次打开文件面板：一次往返拿回 home + 该目录内容 */
    bootstrap: (
      sessionId: string
    ): Promise<IpcResult<{ home: string; files: RemoteFile[] }>> =>
      invoke(IPC.SFTP_BOOTSTRAP, sessionId),
    home: (sessionId: string): Promise<IpcResult<string>> => invoke(IPC.SFTP_HOME, sessionId),
    /**
     * 当前会话的文件通道后端。
     *
     * 打开文件面板时先问一次，避免「降级已经发生但角标要等下一次事件才出现」
     * 的首帧错位：事件只推未来，当前状态只能主动拿。
     */
    mode: (sessionId: string): Promise<IpcResult<SftpBackendMode>> =>
      invoke(IPC.SFTP_MODE, sessionId),
    mkdir: (sessionId: string, path: string): Promise<IpcResult<void>> =>
      invoke(IPC.SFTP_MKDIR, sessionId, path),
    remove: (sessionId: string, path: string): Promise<IpcResult<void>> =>
      invoke(IPC.SFTP_DELETE, sessionId, path),
    rename: (sessionId: string, from: string, to: string): Promise<IpcResult<void>> =>
      invoke(IPC.SFTP_RENAME, sessionId, from, to),
    chmod: (sessionId: string, path: string, mode: number): Promise<IpcResult<void>> =>
      invoke(IPC.SFTP_CHMOD, sessionId, path, mode),
    readText: (sessionId: string, path: string): Promise<IpcResult<RemoteText>> =>
      invoke(IPC.SFTP_READ, sessionId, path),
    beginReadText: (
      sessionId: string,
      path: string
    ): Promise<IpcResult<RemoteTextStreamStart>> =>
      invoke(IPC.SFTP_READ_BEGIN, sessionId, path),
    readTextChunk: (streamId: string): Promise<IpcResult<RemoteTextStreamChunk>> =>
      invoke(IPC.SFTP_READ_NEXT, streamId),
    cancelReadText: (streamId: string): Promise<IpcResult<void>> =>
      invoke(IPC.SFTP_READ_CANCEL, streamId),
    writeText: (
      sessionId: string,
      path: string,
      content: string,
      encoding?: TextEncoding
    ): Promise<IpcResult<void>> => invoke(IPC.SFTP_WRITE, sessionId, path, content, encoding),
    upload: (
      sessionId: string,
      localPaths: string[],
      remoteDir: string,
      options?: { keepRoot?: boolean; force?: boolean }
    ): Promise<IpcResult<string[]>> =>
      invoke(IPC.SFTP_UPLOAD, sessionId, localPaths, remoteDir, options),
    download: (
      sessionId: string,
      remotePaths: string[],
      localDir: string
    ): Promise<IpcResult<string[]>> => invoke(IPC.SFTP_DOWNLOAD, sessionId, remotePaths, localDir),
    /** force=true 表示不做「大小+修改时间一致就跳过」，整份重传 */
    uploadDialog: (
      sessionId: string,
      remoteDir: string,
      force?: boolean
    ): Promise<IpcResult<{ canceled: boolean; count: number }>> =>
      invoke(IPC.SFTP_UPLOAD_DIALOG, sessionId, remoteDir, force),
    /** 上传文件夹（系统目录对话框；keepRoot 默认 true = 远端保留同名目录） */
    uploadFolderDialog: (
      sessionId: string,
      remoteDir: string,
      keepRoot?: boolean,
      force?: boolean
    ): Promise<IpcResult<{ canceled: boolean; count: number }>> =>
      invoke(IPC.SFTP_UPLOAD_FOLDER_DIALOG, sessionId, remoteDir, keepRoot, force),
    /** 扫描本地目录：文件数 / 总字节数（上传前预览用） */
    scanFolders: (localPaths: string[]): Promise<IpcResult<UploadScanResult>> =>
      invoke(IPC.SFTP_SCAN_FOLDERS, localPaths),
    downloadDialog: (
      sessionId: string,
      remotePaths: string[]
    ): Promise<IpcResult<{ canceled: boolean; count: number }>> =>
      invoke(IPC.SFTP_DOWNLOAD_DIALOG, sessionId, remotePaths),
    downloadsDir: (): Promise<IpcResult<string>> => invoke(IPC.SFTP_DOWNLOADS_DIR),
    /** 选下载目录并写进设置（canceled 时 dir 为空） */
    pickDownloadDir: (): Promise<IpcResult<{ canceled: boolean; dir: string }>> =>
      invoke(IPC.SFTP_PICK_DOWNLOAD_DIR),
    pauseTransfer: (taskId: string): Promise<IpcResult<boolean>> =>
      invoke(IPC.SFTP_TRANSFER_PAUSE, taskId),
    resumeTransfer: (taskId: string): Promise<IpcResult<boolean>> =>
      invoke(IPC.SFTP_TRANSFER_RESUME, taskId),
    cancelTransfer: (taskId: string): Promise<IpcResult<boolean>> =>
      invoke(IPC.SFTP_TRANSFER_CANCEL, taskId),
    openWithLocal: (sessionId: string, path: string): Promise<IpcResult<void>> =>
      invoke(IPC.SFTP_OPEN_LOCAL, sessionId, path),
    stat: (
      sessionId: string,
      path: string
    ): Promise<IpcResult<{ size: number; mtime: number; isDirectory: boolean }>> =>
      invoke(IPC.SFTP_STAT, sessionId, path),
    readRange: (
      sessionId: string,
      path: string,
      offset: number,
      length: number
    ): Promise<IpcResult<RemoteTextRange>> =>
      invoke(IPC.SFTP_READ_RANGE, sessionId, path, offset, length)
  },

  local: {
    home: (): Promise<IpcResult<string>> => invoke(IPC.LOCAL_HOME),
    drives: (): Promise<IpcResult<string[]>> => invoke(IPC.LOCAL_DRIVES),
    list: (dir: string): Promise<IpcResult<LocalFile[]>> => invoke(IPC.LOCAL_LIST, dir),
    mkdir: (dir: string, name: string): Promise<IpcResult<void>> => invoke(IPC.LOCAL_MKDIR, dir, name),
    remove: (paths: string[]): Promise<IpcResult<void>> => invoke(IPC.LOCAL_DELETE, paths),
    rename: (from: string, to: string): Promise<IpcResult<void>> =>
      invoke(IPC.LOCAL_RENAME, from, to)
  },

  logs: {
    list: (): Promise<IpcResult<SessionLogFile[]>> => invoke(IPC.LOG_LIST),
    read: (path: string): Promise<IpcResult<string>> => invoke(IPC.LOG_READ, path),
    openIndex: (path: string): Promise<IpcResult<SessionLogSession>> =>
      invoke(IPC.LOG_OPEN_INDEX, path),
    replayMode: (): Promise<IpcResult<'legacy' | 'indexed'>> => invoke(IPC.LOG_REPLAY_MODE),
    readIndex: (request: SessionLogReadRequest): Promise<IpcResult<SessionLogChunk>> =>
      invoke(IPC.LOG_READ_INDEX, request),
    closeIndex: (handleId: string): Promise<IpcResult<void>> =>
      invoke(IPC.LOG_CLOSE_INDEX, handleId),
    remove: (path: string): Promise<IpcResult<void>> => invoke(IPC.LOG_DELETE, path),
    exportOne: (path: string): Promise<IpcResult<{ canceled: boolean; path?: string }>> =>
      invoke(IPC.LOG_EXPORT, path),
    openDir: (): Promise<IpcResult<void>> => invoke(IPC.LOG_OPEN_DIR)
  },

  tunnel: {
    list: (): Promise<IpcResult<TunnelConfig[]>> => invoke(IPC.TUNNEL_LIST),
    save: (input: TunnelInput): Promise<IpcResult<TunnelConfig>> => invoke(IPC.TUNNEL_SAVE, input),
    remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.TUNNEL_DELETE, id),
    start: (tunnelId: string, sessionId: string): Promise<IpcResult<TunnelRuntimeInfo>> =>
      invoke(IPC.TUNNEL_START, tunnelId, sessionId),
    stop: (tunnelId: string): Promise<IpcResult<void>> => invoke(IPC.TUNNEL_STOP, tunnelId),
    states: (): Promise<IpcResult<TunnelRuntimeInfo[]>> => invoke(IPC.TUNNEL_STATES),
    /** 探测当前会话远端在监听的 TCP 端口（串口会话会安静失败） */
    discoverPorts: (sessionId: string): Promise<IpcResult<RemoteListeningPort[]>> =>
      invoke(IPC.TUNNEL_DISCOVER_PORTS, sessionId),
    /** 一键把某个远端端口临时映射到本机（不进 tunnels.json） */
    quickStart: (
      sessionId: string,
      input: { targetHost: string; targetPort: number; process?: string }
    ): Promise<IpcResult<TunnelRuntimeInfo>> => invoke(IPC.TUNNEL_QUICK_START, sessionId, input),
    /** 把临时转发原地转成持久隧道（复用现有监听，不留幽灵端口） */
    promote: (
      ephemeralId: string,
      customName?: string
    ): Promise<IpcResult<{ config: TunnelConfig; runtime: TunnelRuntimeInfo }>> =>
      invoke(IPC.TUNNEL_PROMOTE, ephemeralId, customName),
    /** 用默认浏览器打开本机映射端口（URL 由主进程按白名单拼） */
    openLocal: (protocol: 'http' | 'https', port: number): Promise<IpcResult<void>> =>
      invoke(IPC.TUNNEL_OPEN_LOCAL, protocol, port)
  },

  clip: {
    read: (): Promise<IpcResult<string>> => invoke(IPC.CLIP_READ),
    write: (text: string): Promise<IpcResult<void>> => invoke(IPC.CLIP_WRITE, text)
  },

  /**
   * 取拖进窗口的 File 的真实路径。
   *
   * Electron 32 起 File.path 已被移除，官方给的替代就是 webUtils.getPathForFile，
   * 而且它必须在渲染进程侧调用（拿到的是渲染进程那个 File 对象）。
   * 文件名和内容都不出主进程：trzsz 上传走路径，主进程自己 readFile。
   */
  filePathOf: (file: unknown): string =>
    webUtils.getPathForFile(file as Parameters<typeof webUtils.getPathForFile>[0]),

  zmodem: {
    /** 答复主进程的接管请求；skipExisting 只对接收方向有意义 */
    confirm: (
      requestId: string,
      accepted: boolean,
      skipExisting?: boolean
    ): Promise<IpcResult<void>> => invoke(IPC.ZM_CONFIRM, requestId, accepted, skipExisting),
    /** 传输中重新选择接收目录 */
    chooseDir: (
      sessionId: string
    ): Promise<IpcResult<{ canceled: boolean; dir?: string }>> =>
      invoke(IPC.ZM_CHOOSE_DIR, sessionId),
    /** 用户主动中断（进度面板 / Esc / Ctrl-C） */
    abort: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.ZM_ABORT, sessionId),
    /** 切回标签时取一次当前状态快照 */
    state: (sessionId: string): Promise<IpcResult<ZmodemStateEvent | null>> =>
      invoke(IPC.ZM_STATE, sessionId)
  },

  trzsz: {
    /**
     * 主动上传。
     *
     * paths 省略 = 由主进程弹原生文件对话框；传了就是拖进来的真实路径
     * （渲染层用 webUtils.getPathForFile(file) 取，Electron 32+ 起 File.path 已移除）。
     */
    upload: (sessionId: string, paths?: string[]): Promise<IpcResult<void>> =>
      invoke(IPC.TRZSZ_UPLOAD, sessionId, paths),
    cancel: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.TRZSZ_CANCEL, sessionId)
  },

  /**
   * 传输记录（历史账本）。
   *
   * 主进程是唯一写者：SFTP 与 trzsz 在引擎里直接落盘，只有 ZMODEM
   * 跑在渲染进程、经 upsert 回报。面板只读 list，变更靠 on.recordChanged 通知。
   */
  transfer: {
    list: (): Promise<IpcResult<TransferRecord[]>> => invoke(IPC.TRANSFER_RECORD_LIST),
    /** 渲染层回报一条记录（ZMODEM 用） */
    upsert: (record: TransferRecord): Promise<IpcResult<void>> =>
      invoke(IPC.TRANSFER_RECORD_UPSERT, record),
    /** 旧记录被重试：写 retriedBy 指针，不删旧行 */
    markRetried: (oldId: string, newId: string): Promise<IpcResult<void>> =>
      invoke(IPC.TRANSFER_RECORD_RETRIED, oldId, newId),
    stats: (): Promise<IpcResult<{ total: number; withDetail: number }>> =>
      invoke(IPC.TRANSFER_RECORD_STATS),
    sweep: (): Promise<IpcResult<number>> => invoke(IPC.TRANSFER_RECORD_SWEEP),
    /** 在系统文件管理器中定位文件（不存在会明确报错，不是静默无反应） */
    reveal: (path: string): Promise<IpcResult<void>> => invoke(IPC.TRANSFER_REVEAL, path),
    openDir: (path: string): Promise<IpcResult<void>> => invoke(IPC.TRANSFER_OPEN_DIR, path)
  },

  diag: {
    sections: (): Promise<IpcResult<DiagSection[]>> => invoke(IPC.DIAG_SECTIONS_LIST),
    saveSection: (input: DiagSectionInput): Promise<IpcResult<DiagSection>> =>
      invoke(IPC.DIAG_SECTION_SAVE, input),
    removeSection: (id: string): Promise<IpcResult<void>> => invoke(IPC.DIAG_SECTION_DELETE, id),
    run: (runId: string, sessionId: string, sectionIds: string[]): Promise<IpcResult<DiagReport>> =>
      invoke(IPC.DIAG_RUN, runId, sessionId, sectionIds),
    cancel: (runId: string): Promise<IpcResult<void>> => invoke(IPC.DIAG_CANCEL, runId),
    reports: (): Promise<IpcResult<DiagReportMeta[]>> => invoke(IPC.DIAG_REPORTS_LIST),
    readReport: (id: string): Promise<IpcResult<DiagReport>> =>
      invoke(IPC.DIAG_REPORT_READ, id),
    removeReport: (id: string): Promise<IpcResult<void>> => invoke(IPC.DIAG_REPORT_DELETE, id),
    exportReport: (
      id: string,
      format: 'md' | 'html'
    ): Promise<IpcResult<{ canceled: boolean; path?: string }>> =>
      invoke(IPC.DIAG_REPORT_EXPORT, id, format),
    reportText: (id: string, format: 'md' | 'html'): Promise<IpcResult<string>> =>
      invoke(IPC.DIAG_REPORT_TEXT, id, format),
    openDir: (): Promise<IpcResult<void>> => invoke(IPC.DIAG_REPORTS_OPEN_DIR),
    bundlePreview: (reportId: string): Promise<IpcResult<BundlePreview>> =>
      invoke(IPC.DIAG_BUNDLE_PREVIEW, reportId),
    bundleExport: (
      reportId: string,
      options: BundleOptions
    ): Promise<IpcResult<{ canceled: boolean; path?: string; size?: number; entries?: number }>> =>
      invoke(IPC.DIAG_BUNDLE_EXPORT, reportId, options),
    bundleReveal: (filePath: string): Promise<IpcResult<void>> =>
      invoke(IPC.DIAG_BUNDLE_REVEAL, filePath)
  },

  batch: {
    run: (
      runId: string,
      sessionIds: string[],
      command: string,
      timeoutMs: number
    ): Promise<IpcResult<BatchSessionResult[]>> =>
      invoke(IPC.BATCH_RUN, runId, sessionIds, command, timeoutMs),
    cancel: (runId: string): Promise<IpcResult<void>> => invoke(IPC.BATCH_CANCEL, runId)
  },

  profiles: {
    list: (): Promise<IpcResult<DeviceProfile[]>> => invoke(IPC.PROFILE_LIST),
    save: (input: DeviceProfileInput): Promise<IpcResult<DeviceProfile>> =>
      invoke(IPC.PROFILE_SAVE, input),
    remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.PROFILE_DELETE, id)
  },

  metrics: {
    start: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.METRICS_START, sessionId),
    stop: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.METRICS_STOP, sessionId),
    states: (): Promise<IpcResult<string[]>> => invoke(IPC.METRICS_STATES)
  },

  firmware: {
    pickFile: (): Promise<IpcResult<{ canceled: boolean; file?: FirmwareFileInfo }>> =>
      invoke(IPC.FW_PICK_FILE),
    upload: (
      sessionId: string,
      localPath: string,
      remoteDir: string
    ): Promise<IpcResult<{ taskId: string; remotePath: string }>> =>
      invoke(IPC.FW_UPLOAD, sessionId, localPath, remoteDir),
    verify: (
      sessionId: string,
      localPath: string,
      remotePath: string
    ): Promise<IpcResult<FirmwareVerifyResult>> =>
      invoke(IPC.FW_VERIFY, sessionId, localPath, remotePath),
    upgrade: (
      runId: string,
      sessionId: string,
      command: string,
      timeoutMs: number
    ): Promise<IpcResult<FirmwareUpgradeResult>> =>
      invoke(IPC.FW_UPGRADE, runId, sessionId, command, timeoutMs),
    cancel: (runId: string): Promise<IpcResult<void>> => invoke(IPC.FW_CANCEL, runId),
    reboot: (sessionId: string, command: string): Promise<IpcResult<void>> =>
      invoke(IPC.FW_REBOOT, sessionId, command),
    probe: (host: string, port: number, timeoutMs?: number): Promise<IpcResult<NetProbeResult>> =>
      invoke(IPC.NET_PROBE, host, port, timeoutMs)
  },

  discovery: {
    interfaces: (): Promise<IpcResult<NetInterfaceInfo[]>> => invoke(IPC.NET_IFACES),
    scan: (
      runId: string,
      cidr: string,
      ports: number[],
      timeoutMs?: number
    ): Promise<IpcResult<DiscoverHost[]>> => invoke(IPC.NET_SCAN, runId, cidr, ports, timeoutMs),
    cancel: (runId: string): Promise<IpcResult<void>> => invoke(IPC.NET_SCAN_CANCEL, runId),
    mdns: (timeoutMs?: number): Promise<IpcResult<MdnsService[]>> => invoke(IPC.NET_MDNS, timeoutMs)
  },

  exec: {
    run: (sessionId: string, command: string, timeoutMs?: number): Promise<IpcResult<SshExecResult>> =>
      invoke(IPC.SSH_EXEC, sessionId, command, timeoutMs)
  },

  backups: {
    list: (): Promise<IpcResult<BackupMeta[]>> => invoke(IPC.BACKUP_LIST),
    create: (
      sessionId: string,
      name: string,
      paths: string[]
    ): Promise<IpcResult<BackupDetail>> => invoke(IPC.BACKUP_CREATE, sessionId, name, paths),
    remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.BACKUP_DELETE, id),
    detail: (id: string): Promise<IpcResult<BackupDetail>> => invoke(IPC.BACKUP_DETAIL, id),
    diff: (id: string, path: string, sessionId: string): Promise<IpcResult<BackupDiffResult>> =>
      invoke(IPC.BACKUP_DIFF, id, path, sessionId),
    restore: (
      id: string,
      sessionId: string,
      paths: string[]
    ): Promise<IpcResult<{ restored: number; failed: Array<{ path: string; error: string }> }>> =>
      invoke(IPC.BACKUP_RESTORE, id, sessionId, paths),
    /** 取消该会话正在进行的配置采集；没有在采集时是空操作 */
    cancel: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.BACKUP_CANCEL, sessionId),
    openDir: (): Promise<IpcResult<void>> => invoke(IPC.BACKUP_OPEN_DIR)
  },

  win: {
    minimize: (): Promise<void> => invokeRaw(IPC.WIN_MINIMIZE),
    toggleMax: (): Promise<void> => invokeRaw(IPC.WIN_TOGGLE_MAX),
    close: (): Promise<void> => invokeRaw(IPC.WIN_CLOSE),
    /** 提到前台并聚焦（点系统通知时主进程也会自己调，这里是手动入口） */
    focus: (): Promise<void> => invokeRaw(IPC.WIN_FOCUS),
    /**
     * 窗口当前是否聚焦。
     *
     * 为什么问主进程而不是渲染层的 document.hasFocus()：
     * 渲染层在窗口被遮挡、但 webContents 仍持有焦点的场景下 hasFocus() 会返回
     * false（Chromium 按"页面可见性"算），而我们要判断的是"用户是不是在看别的
     * 应用"—— 那是窗口级语义，只有主进程的 BrowserWindow.isFocused() 说得准。
     */
    isFocused: (): Promise<boolean> => invokeRaw(IPC.WIN_IS_FOCUSED)
  },

  /**
   * 系统级任务完成通知（Windows 操作中心）。
   *
   * 走 invoke 而不是裸 send：调用方要知道这次到底弹没弹（被去重、被系统关掉
   * 都不算弹了），好在必要时退回应用内 toast。
   */
  notify: {
    show: (payload: TaskNotifyPayload): Promise<IpcResult<boolean>> =>
      invoke(IPC.NOTIFY_SHOW, payload)
  },

  /**
   * 应用内更新。
   *
   * 全部走统一的 IpcResult 包装（与其它模块一致），失败原因由主进程
   * 翻成人话，渲染层直接展示，不需要自己解析 electron-updater 的错误码。
   */
  update: {
    /** 拉当前状态（渲染层首帧对齐，避免错过启动时的检测结果） */
    state: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_STATE),
    /** 检查更新；force=true 时忽略「已是最新」的结论重查 */
    check: (force?: boolean): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_CHECK, force),
    /** 下载已发现的更新包 */
    download: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_DOWNLOAD),
    /** 退出并安装 */
    install: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_INSTALL),
    /** 「稍后」：本会话内收起提示，不安装 */
    later: (): Promise<IpcResult<UpdateStatus>> => invoke(IPC.UPDATE_INSTALL, { later: true }),
    /** 打开发布页（想手动下载时） */
    openRelease: (): Promise<IpcResult<void>> => invoke(IPC.UPDATE_OPEN_RELEASE),
    openMirror: (): Promise<IpcResult<void>> => invoke(IPC.UPDATE_OPEN_MIRROR)
  },

  on: {
    sessionData: (cb: (e: SessionDataEvent) => void): (() => void) =>
      subscribe(IPC.EVT_SESSION_DATA, cb),
    sessionStatus: (cb: (e: SessionStatusEvent) => void): (() => void) =>
      subscribe(IPC.EVT_SESSION_STATUS, cb),
    sessionLatency: (cb: (e: LatencyEvent) => void): (() => void) =>
      subscribe(IPC.EVT_SESSION_LATENCY, cb),
    transferProgress: (cb: (e: TransferProgressEvent) => void): (() => void) =>
      subscribe(IPC.EVT_TRANSFER_PROGRESS, cb),
    tunnelStatus: (cb: (e: TunnelRuntimeInfo) => void): (() => void) =>
      subscribe(IPC.EVT_TUNNEL_STATUS, cb),
    reconnect: (cb: (e: ReconnectEvent) => void): (() => void) =>
      subscribe(IPC.EVT_RECONNECT, cb),
    diagProgress: (cb: (e: DiagProgressEvent) => void): (() => void) =>
      subscribe(IPC.EVT_DIAG_PROGRESS, cb),
    batchProgress: (cb: (e: BatchProgressEvent) => void): (() => void) =>
      subscribe(IPC.EVT_BATCH_PROGRESS, cb),
    metrics: (cb: (e: MetricsEvent) => void): (() => void) => subscribe(IPC.EVT_METRICS, cb),
    fwLog: (cb: (e: FirmwareLogEvent) => void): (() => void) => subscribe(IPC.EVT_FW_LOG, cb),
    discoverProgress: (cb: (e: DiscoverProgressEvent) => void): (() => void) =>
      subscribe(IPC.EVT_DISCOVER_PROGRESS, cb),
    /** 串口端口插拔：只有指纹真的变了才推 */
    serialPorts: (cb: (e: SerialPortInfo[]) => void): (() => void) =>
      subscribe(IPC.EVT_SERIAL_PORTS, cb),
    /** 内置 TFTP 服务端日志：U-Boot 发起 RRQ、重传、完成、失败 */
    tftpLog: (cb: (e: TftpLogEvent) => void): (() => void) => subscribe(IPC.EVT_TFTP_LOG, cb),
    updateStatus: (cb: (e: UpdateStatus) => void): (() => void) =>
      subscribe(IPC.EVT_UPDATE_STATUS, cb),
    /** 用户点了系统通知（主进程已把窗口提到前台，这里只负责切标签 + 闪一下） */
    notifyClick: (cb: (e: { sessionId: string }) => void): (() => void) =>
      subscribe(IPC.EVT_NOTIFY_CLICK, cb),
    /**
     * trzsz 传输状态（状态条用）。
     *
     * 注意载荷是「sessionId 打平进来的」：主进程 send 的是 { sessionId, ...state }，
     * 所以这里用交叉类型声明，而不是再包一层。
     */
    trzszState: (cb: (e: { sessionId: string } & TrzszTransferState) => void): (() => void) =>
      subscribe(IPC.EVT_TRZSZ_STATE, cb),
    zmodemState: (cb: (e: ZmodemStateEvent) => void): (() => void) =>
      subscribe(IPC.EVT_ZMODEM_STATE, cb),
    zmodemConfirm: (cb: (e: ZmodemConfirmEvent) => void): (() => void) =>
      subscribe(IPC.EVT_ZMODEM_CONFIRM, cb),
    /**
     * 传输记录已变更（只有信号，没有内容）。
     *
     * 面板收到就重拉列表 —— 主进程不广播整条记录，否则渲染层要维护
     * 一份与磁盘可能不同步的镜像。主进程侧 300ms 节流。
     */
    recordChanged: (cb: () => void): (() => void) => subscribe(IPC.EVT_TRANSFER_RECORD_CHANGED, cb),
    /** 文件通道后端切换（SFTP 子系统缺失 → shell 兼容通道），一次会话只推一次 */
    sftpMode: (cb: (e: SftpModeEvent) => void): (() => void) => subscribe(IPC.EVT_SFTP_MODE, cb)
  }
}

export type WorkbenchApi = typeof api

contextBridge.exposeInMainWorld('api', api)
