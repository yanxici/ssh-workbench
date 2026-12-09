import { IPC } from '@shared/ipc'
import type {
  ConnExportOptions,
  ConnExportResult,
  ConnImportMode,
  ConnImportPreview,
  ConnImportResult,
  Connection,
  ConnectionInput,
  ExternalImportMode,
  ExternalImportPreview,
  ExternalImportResult,
  ExternalImportSource,
  IpcResult,
  KnownHostInfo,
  KnownHostProbe,
  ParsedSshCommand,
  SerialPortInfo,
  TestConnectionInput,
  TestConnectionResult
} from '@shared/types'
import { invoke } from './ipc'

export const connApi = {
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
}


export const serialApi = {
  list: (): Promise<IpcResult<SerialPortInfo[]>> => invoke(IPC.SERIAL_LIST),
  /** 用户点「刷新」：返回最新列表，并同步主进程热插拔监听的指纹 */
  refresh: (): Promise<IpcResult<SerialPortInfo[]>> => invoke(IPC.SERIAL_REFRESH)
}

/**
 * 内置 TFTP 服务端：U-Boot 刷机时给板子供固件。
 *
 * 传的是一个本地文件绝对路径 —— 界面那边用固件升级助手的选文件对话框拿到，
 * 这里不再做目录浏览。
 */

export const knownHostsApi = {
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
}

/** 错误日志：用户在设置里能直接查看、复制、导出 */
