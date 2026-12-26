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
  MdnsService,
  NetInterfaceInfo,
  NetProbeResult,
  RemoteListeningPort,
  SshExecResult,
  TaskNotifyPayload,
  TunnelConfig,
  TunnelInput,
  TunnelRuntimeInfo,
  UpdateStatus,
  WinCloseReplyInput
} from '../types'
import type {
  TunnelQuickStartInput,
  TunnelPromoteResult,
  BackupRestoreResult,
  UpdateInstallOptions,
  SessionExportBufferResult
} from './types'

export interface IpcInvokeOpsContract {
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
  'metrics:suspend': { args: [], result: void }
  'metrics:resume': { args: [], result: void }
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
  'win:close-reply': { args: [WinCloseReplyInput]; result: void }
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
