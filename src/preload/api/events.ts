import { ipcRenderer, type IpcRendererEvent } from 'electron'
import { IPC } from '@shared/ipc'
import type {
  BatchProgressEvent,
  DiagProgressEvent,
  DiscoverProgressEvent,
  FirmwareLogEvent,
  LatencyEvent,
  MetricsEvent,
  ReconnectEvent,
  SerialPortInfo,
  SessionDataEvent,
  SessionStatusEvent,
  SftpModeEvent,
  StoreNoticeEvent,
  TftpLogEvent,
  TransferProgressEvent,
  TrzszTransferState,
  TunnelRuntimeInfo,
  UpdateStatus,
  WinCloseRequestEvent,
  ZmodemConfirmEvent,
  ZmodemStateEvent
} from '@shared/types'
import { subscribe } from './ipc'

const MAX_PENDING_STORE_NOTICES = 16
const storeNoticeListeners = new Set<(e: StoreNoticeEvent) => void>()
const pendingStoreNotices: StoreNoticeEvent[] = []
let storeNoticeRegistered = false

/**
 * 启动期主进程在 dom-ready 排空存储提示时，React/useMainEvents 可能尚未挂载。
 * 这里用单个模块级监听缓冲早到通知（上限 16 条），首个订阅者挂入时立即按序回放。
 */
function ensureStoreNoticeListener(): void {
  if (storeNoticeRegistered) return
  storeNoticeRegistered = true
  ipcRenderer.on(IPC.EVT_STORE_NOTICE, (_event: IpcRendererEvent, payload: StoreNoticeEvent) => {
    if (storeNoticeListeners.size === 0) {
      if (pendingStoreNotices.length >= MAX_PENDING_STORE_NOTICES) {
        pendingStoreNotices.shift()
      }
      pendingStoreNotices.push(payload)
      return
    }
    for (const listener of [...storeNoticeListeners]) {
      listener(payload)
    }
  })
}

ensureStoreNoticeListener()

export const eventsApi = {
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
  sftpMode: (cb: (e: SftpModeEvent) => void): (() => void) => subscribe(IPC.EVT_SFTP_MODE, cb),
  /** 主进程请求关闭窗口前的未保存检查事件 */
  winCloseRequest: (cb: (e: WinCloseRequestEvent) => void): (() => void) =>
    subscribe(IPC.EVT_WIN_CLOSE_REQUEST, cb),
  /** 存储降级写盘或从 .portix-recover 自动恢复的非阻塞提示（支持缓冲早到事件） */
  storeNotice: (cb: (e: StoreNoticeEvent) => void): (() => void) => {
    ensureStoreNoticeListener()
    storeNoticeListeners.add(cb)
    if (pendingStoreNotices.length > 0) {
      const queued = pendingStoreNotices.splice(0, pendingStoreNotices.length)
      for (const notice of queued) {
        if (!storeNoticeListeners.has(cb)) break
        cb(notice)
      }
    }
    return () => {
      storeNoticeListeners.delete(cb)
    }
  }
}

