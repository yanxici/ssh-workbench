import { IPC } from '@shared/ipc'
import type {
  BackupDetail,
  BackupDiffResult,
  BackupMeta,
  BatchSessionResult,
  BundleOptions,
  BundlePreview,
  DeviceProfile,
  DeviceProfileInput,
  DiagReport,
  DiagReportMeta,
  DiagSection,
  DiagSectionInput,
  DiscoverHost,
  FirmwareFileInfo,
  FirmwareUpgradeResult,
  FirmwareVerifyResult,
  IpcResult,
  MdnsService,
  NetInterfaceInfo,
  NetProbeResult,
  RemoteListeningPort,
  SshExecResult,
  TunnelConfig,
  TunnelInput,
  TunnelRuntimeInfo
} from '@shared/types'
import { invoke } from './ipc'

export const tunnelApi = {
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
}


export const diagApi = {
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
}


export const batchApi = {
  run: (
    runId: string,
    sessionIds: string[],
    command: string,
    timeoutMs: number
  ): Promise<IpcResult<BatchSessionResult[]>> =>
    invoke(IPC.BATCH_RUN, runId, sessionIds, command, timeoutMs),
  cancel: (runId: string): Promise<IpcResult<void>> => invoke(IPC.BATCH_CANCEL, runId)
}


export const profilesApi = {
  list: (): Promise<IpcResult<DeviceProfile[]>> => invoke(IPC.PROFILE_LIST),
  save: (input: DeviceProfileInput): Promise<IpcResult<DeviceProfile>> =>
    invoke(IPC.PROFILE_SAVE, input),
  remove: (id: string): Promise<IpcResult<void>> => invoke(IPC.PROFILE_DELETE, id)
}


export const metricsApi = {
  start: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.METRICS_START, sessionId),
  stop: (sessionId: string): Promise<IpcResult<void>> => invoke(IPC.METRICS_STOP, sessionId),
  suspend: (): Promise<IpcResult<void>> => invoke(IPC.METRICS_SUSPEND),
  resume: (): Promise<IpcResult<void>> => invoke(IPC.METRICS_RESUME),
  states: (): Promise<IpcResult<string[]>> => invoke(IPC.METRICS_STATES)
}


export const firmwareApi = {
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
}


export const discoveryApi = {
  interfaces: (): Promise<IpcResult<NetInterfaceInfo[]>> => invoke(IPC.NET_IFACES),
  scan: (
    runId: string,
    cidr: string,
    ports: number[],
    timeoutMs?: number
  ): Promise<IpcResult<DiscoverHost[]>> => invoke(IPC.NET_SCAN, runId, cidr, ports, timeoutMs),
  cancel: (runId: string): Promise<IpcResult<void>> => invoke(IPC.NET_SCAN_CANCEL, runId),
  mdns: (timeoutMs?: number): Promise<IpcResult<MdnsService[]>> => invoke(IPC.NET_MDNS, timeoutMs)
}


export const execApi = {
  run: (sessionId: string, command: string, timeoutMs?: number): Promise<IpcResult<SshExecResult>> =>
    invoke(IPC.SSH_EXEC, sessionId, command, timeoutMs)
}


export const backupsApi = {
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
}

