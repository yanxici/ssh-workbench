import type { FileHandle } from 'node:fs/promises'
import type {
  TransferRecord,
  ZmodemConfirmEvent,
  ZmodemDirection,
  ZmodemStateEvent
} from '@shared/types'
import type {
  NativeZmodemFileInfo,
  NativeZmodemPumpResult,
  NativeZmodemSessionHandle
} from '../../native/types'
import type { ReceivePlan } from '../zmodemFiles'
import type { BufferedFileReader, BufferedFileWriter } from '../zmodemIo'

export const EMIT_MS = 150
export const MAX_QUEUED_BYTES = 64 * 1024 * 1024
export const HEARTBEAT_MS = 3000
/** 终端手敲 `*` 扣留等待后续 `0x18` 的上限：50ms 足以接住同包 TCP 分片，又不影响打字回显 */
export const SNIFF_TAIL_FLUSH_MS = 50

export interface ZmodemIdentity {
  connectionId?: string
  connectionName?: string
  target?: string
}

export interface ZmodemBridgeHooks {
  sendToServer: (bytes: Buffer) => void
  emitState: (state: ZmodemStateEvent) => void
  emitConfirm: (event: ZmodemConfirmEvent) => void
  /** 释放嗅探失败会话时，把扣留的普通字节还给终端（可选） */
  emitBytes?: (bytes: Buffer) => void
  pickSaveDirectory: () => Promise<string | undefined>
  pickSendFiles: () => Promise<string[] | undefined>
  identity: () => ZmodemIdentity
}

export interface SendFile {
  path: string
  name: string
  size: number
  mtime: number | null
  recordId: string
}

export interface ActiveReceive {
  plan: ReceivePlan
  fd: FileHandle
  writer: BufferedFileWriter
  expected: number
  recordId: string
  fileName: string
  size: number
  mtime: number | null
  finishing: boolean
}

export interface Session {
  id: string
  handle: NativeZmodemSessionHandle
  hooks: ZmodemBridgeHooks
  direction: ZmodemDirection | null
  detected: boolean
  confirmed: boolean
  skipExisting: boolean
  done: boolean
  dir: string | null
  confirmId: string | null
  offer: NativeZmodemFileInfo | null
  receive: ActiveReceive | null
  receiveIndex: number
  /** 当前接收文件的 flush/close/rename；session_completed 必须等它落定 */
  finishPromise: Promise<void> | null
  /** 已收到 session_completed / result.done，正在等待 finishPromise */
  completing: boolean
  /** completion 是否由 session_completed 触发（需要发 done 状态） */
  completeEmitDone: boolean
  sendFiles: SendFile[]
  sendIndex: number
  sendFd: FileHandle | null
  sendReader: BufferedFileReader | null
  sendRecord: string | null
  fileWrites: Buffer[]
  rawQueue: Buffer[]
  /** pumpCommand 连续产出的 fileWrites / readRequest，由同一个串行循环消费 */
  ioQueue: NativeZmodemPumpResult[]
  processing: boolean
  lastEmitAt: number
  lastEmitKey: string
  lastState: ZmodemStateEvent | null
  heartbeat?: NodeJS.Timeout
  idleTimer?: NodeJS.Timeout
}

export interface TransferRecordInput {
  id: string
  direction: 'upload' | 'download'
  fileName: string
  localPath: string
  size: number
  transferred: number
  status: TransferRecord['status']
  error?: string
  startedAt: number
  finishedAt?: number
}

export interface ZmodemExternalDeps {
  upsertRecord: (record: TransferRecord) => Promise<unknown>
  planReceive: (
    dir: string,
    rawName: string,
    size: number | null,
    skipExisting: boolean,
    claimed: Set<string>
  ) => ReceivePlan
  openReceiveFile: (plan: ReceivePlan) => Promise<FileHandle>
  finishReceiveFile: (
    plan: ReceivePlan,
    mtimeSec: number | null,
    claimed: Set<string>
  ) => Promise<string>
  discardReceiveFile: (plan: ReceivePlan, claimed: Set<string>) => void
  safeFileName: (rawName: string) => string
  createWriter: (fd: FileHandle, startOffset: number) => BufferedFileWriter
  createReader: (fd: FileHandle) => BufferedFileReader
  commitBufferedReceive: (
    writer: BufferedFileWriter,
    closeFd: () => Promise<void>,
    finalize: () => Promise<string>
  ) => Promise<string>
}

export interface ZmodemOps {
  sessions: Map<string, Session>
  claimed: Set<string>
  deps: ZmodemExternalDeps
  cancel: (session: Session) => void
  fail: (session: Session, message: string) => void
  pumpCommand: (session: Session, run: () => NativeZmodemPumpResult) => void
}
