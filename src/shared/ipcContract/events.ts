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
} from '../types'
import type {
  NotifyClickEvent
} from './types'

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
  'evt:win-close-request': WinCloseRequestEvent
  'evt:store-notice': StoreNoticeEvent
}
