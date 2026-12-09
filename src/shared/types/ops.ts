import type { TextEncoding } from './common'

/* ------------------------------------------------------------------ *
 *  设备档案（P2 使用，类型先行）
 * ------------------------------------------------------------------ */

export interface DeviceProfile {
  id: string
  customerName: string
  project?: string
  deviceModel?: string
  sn?: string
  firmwareVersion?: string
  contact?: string
  ticketNo?: string
  connectionIds: string[]
  /** 常用命令分组名（与命令面板 group 对应，一个档案一键筛选该客户在用命令） */
  commandGroup?: string
  remark?: string
  createdAt: number
  updatedAt: number
}

export interface DeviceProfileInput {
  id?: string
  customerName: string
  project?: string
  deviceModel?: string
  sn?: string
  firmwareVersion?: string
  contact?: string
  ticketNo?: string
  connectionIds: string[]
  commandGroup?: string
  remark?: string
}

/* ------------------------------------------------------------------ *
 *  一键诊断巡检 + 报告
 * ------------------------------------------------------------------ */

/** 诊断项（内置或自定义）：一条在设备侧执行的采集命令 */
export interface DiagSection {
  id: string
  name: string
  group: string
  command: string
  /** 单节执行超时 ms */
  timeoutMs: number
  description?: string
  /** 内置节不可删除/改名，可复制为自定义 */
  builtin: boolean
  createdAt?: number
  updatedAt?: number
}

export interface DiagSectionInput {
  id?: string
  name: string
  group: string
  command: string
  timeoutMs: number
  description?: string
}

export type DiagSectionStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'error'
  | 'timeout'
  | 'skipped'

export interface DiagSectionResult {
  sectionId: string
  name: string
  group: string
  command: string
  status: DiagSectionStatus
  /** stdout（超长已截断） */
  output: string
  /** stderr 或错误说明 */
  error?: string
  exitCode: number | null
  durationMs: number
}

export interface DiagReportMeta {
  id: string
  title: string
  connectionName: string
  host: string
  username: string
  startedAt: number
  finishedAt: number
  sectionCount: number
  /** 正常完成的节数 */
  okCount: number
  /** 异常/超时/跳过的节数 */
  problemCount: number
  size: number
}

export interface DiagReport extends DiagReportMeta {
  sections: DiagSectionResult[]
}

/** 诊断进度推送（主进程 -> 渲染进程，逐节推送） */
export interface DiagProgressEvent {
  runId: string
  sectionId: string
  status: DiagSectionStatus
  index: number
  total: number
  result?: DiagSectionResult
}

/** 诊断打包（zip）选项与预览 */
export interface BundleOptions {
  includeLogs: boolean
  includeHistory: boolean
  includeBackups: boolean
}

export interface BundlePreview {
  reportTitle: string
  connectionName: string
  host: string
  logFiles: number
  logBytes: number
  historyCount: number
  backups: number
  profileName?: string
}

/* ------------------------------------------------------------------ *
 *  多设备批量执行
 * ------------------------------------------------------------------ */

export type BatchStatus = 'running' | 'done' | 'error' | 'timeout' | 'cancelled'

export interface BatchSessionResult {
  sessionId: string
  sessionTitle: string
  host: string
  username: string
  /** 统一显示名（同 SessionInfo.target），批量结果列表直接展示它 */
  target: string
  status: BatchStatus
  stdout: string
  stderr: string
  exitCode: number | null
  durationMs: number
  /** 执行框架层面的错误（如会话不可用） */
  error?: string
}

export interface BatchProgressEvent {
  runId: string
  sessionId: string
  status: BatchStatus
  result?: BatchSessionResult
}

/* ------------------------------------------------------------------ *
 *  固件升级助手
 * ------------------------------------------------------------------ */

export interface FirmwareFileInfo {
  path: string
  name: string
  size: number
}

export interface FirmwareVerifyResult {
  algo: 'sha256' | 'md5'
  localHash: string
  remoteHash: string
  match: boolean
  remotePath: string
}

export interface FirmwareUpgradeResult {
  runId: string
  status: 'done' | 'timeout' | 'cancelled' | 'error'
  exitCode: number | null
  output: string
  error?: string
  durationMs: number
}

/** 升级过程的实时输出（主进程 -> 渲染进程） */
export interface FirmwareLogEvent {
  runId: string
  stream: 'out' | 'err'
  chunk: string
}

/** 一次性命令执行结果（抓启动日志等通用场景） */
export interface SshExecResult {
  status: 'done' | 'timeout' | 'cancelled' | 'error'
  exitCode: number | null
  stdout: string
  stderr: string
  error?: string
}

export interface NetProbeResult {
  reachable: boolean
  latencyMs?: number
}

/* ------------------------------------------------------------------ *
 *  设备发现（局域网扫描 / mDNS）
 * ------------------------------------------------------------------ */

export interface NetInterfaceInfo {
  name: string
  address: string
  netmask: string
  /** 可直接用于扫描的网段，如 192.168.1.0/24 */
  cidr: string
  hostCount: number
}

export interface DiscoverHost {
  ip: string
  openPorts: number[]
  latencyMs?: number
  hostname?: string
  mac?: string
}

export interface DiscoverProgressEvent {
  runId: string
  scanned: number
  total: number
  found: DiscoverHost[]
  done: boolean
}

export interface MdnsService {
  /** 服务类型，如 _http._tcp.local */
  type: string
  /** 实例名（去掉类型后缀） */
  name: string
  host?: string
  address?: string
  port?: number
}

/* ------------------------------------------------------------------ *
 *  配置备份对比
 * ------------------------------------------------------------------ */

export interface BackupFileEntry {
  path: string
  size: number
  mtime?: number
  content?: string
  /**
   * 原文件编码。回写时必须用同一种，否则一份 GBK 的配置备份还原回去
   * 就变成满屏乱码 —— 备份等于把配置毁了。
   */
  encoding?: TextEncoding
  /** 备份时读取失败的原因 */
  error?: string
}

export interface BackupMeta {
  id: string
  name: string
  connectionName: string
  host: string
  createdAt: number
  fileCount: number
  totalSize: number
  paths: string[]
}

export interface BackupDetail extends BackupMeta {
  files: BackupFileEntry[]
}

export type BackupDiffStatus = 'same' | 'changed' | 'remote-missing' | 'error'

export interface DiffLine {
  type: 'same' | 'add' | 'del'
  text: string
}

export interface BackupDiffResult {
  status: BackupDiffStatus
  lines: DiffLine[]
  added: number
  removed: number
  error?: string
}

/* ------------------------------------------------------------------ *
 *  应用内更新（electron-updater）
 * ------------------------------------------------------------------ */

/**
 * 更新状态机的阶段。
 *
 * 刻意做成单值枚举而不是多个布尔（如 `isChecking` / `isDownloading`）：
 * 这些阶段天然互斥，用多个布尔会出现「既在检查又在下载」这种不可能状态，
 * 渲染层还得自己拼 if 链才能决定显示什么。
 */
export type UpdatePhase =
  /** 空闲：没检查过，或检查完确认是最新 */
  | 'idle'
  /** 正在向发布源查询 latest.yml */
  | 'checking'
  /** 查到新版本，等用户点「更新」 */
  | 'available'
  /** 正在下载安装包 */
  | 'downloading'
  /** 下载完成，等用户点「重启安装」 */
  | 'downloaded'
  /** 出错（网络不通 / 发布源缺文件 / 校验失败） */
  | 'error'

/** 主进程推给渲染层的更新状态快照（每次都推全量，渲染层无需自己合并） */
export interface UpdateStatus {
  phase: UpdatePhase
  /** 当前运行版本，如 1.4.4 */
  currentVersion: string
  /** 发布源上的最新版本，未检查到时为 undefined */
  latestVersion?: string
  /** 下载进度百分比 0-100；phase=downloading 时有效 */
  percent?: number
  /** 已下载字节 / 总字节，用于「12.3 MB / 78.6 MB」这类文案 */
  transferred?: number
  total?: number
  /** 每秒字节数，用于显示剩余时间 */
  bytesPerSecond?: number
  /** phase=error 时的用户可读原因 */
  error?: string
  /** 更新说明（Release notes / CHANGELOG 片段），可能为空 */
  releaseNotes?: string
  /** 发布页地址，供「打开发布页」使用 */
  releaseUrl?: string
  /** 国内镜像地址（Gitee），GitHub 连不上时的替代下载入口 */
  mirrorUrl?: string
  /** 本次检查或下载实际命中的更新通道名（如「Gitee 国内源」「GitHub 官方」「gh-proxy.com」） */
  sourceLabel?: string
  /**
   * 本次会话里用户是否点过「稍后」。
   * 点过后标题栏收起成一个小圆点，不再强提示；重启应用会重置。
   */
  dismissed?: boolean
}
/* ------------------------------------------------------------------ *
 *  TFTP：给 U-Boot 刷机用的内置服务端
 * ------------------------------------------------------------------ */

/**
 * 内置 TFTP 服务端状态。
 *
 * 只服务「一台设备、一个文件」这一种用法：现场刷 7628 时 U-Boot 侧
 * 只会 RRQ 一次固件，服务完就该停掉 —— 长期挂在 69 端口上等着，
 * 等于把本机文件系统的一部分暴露给同网段的任何人。
 */
export interface TftpServerState {
  running: boolean
  port: number
  /** 服务目录（固件所在目录）。未启动时为空 */
  dir: string | null
  /** 当前对外提供的文件名（固件名），未启动时为空 */
  file: string | null
  /** 本机可用 IPv4，用于在 U-Boot 里 setenv serverip */
  addresses: string[]
  /** 最近一次传输的对端（ip:port），无传输时为空 */
  client: string | null
  /** 已传字节 / 总字节，用于进度显示 */
  transferred: number
  total: number
}

/** TFTP 服务端日志（启动/请求/重传/失败/完成），推给串口引导条显示 */
export interface TftpLogEvent {
  level: 'info' | 'error'
  message: string
  at: number
}
