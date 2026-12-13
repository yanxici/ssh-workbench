import type { Client, SFTPWrapper } from 'ssh2'
import type { SftpBackendMode, TransferProgressEvent } from '@shared/types'
import type { StreamChunkState } from '@shared/stateMachines/streamChunkMachine'
import type { StreamTextDecoder } from '../textEncoding'
import type { GzipTextReader, ReadPrefetch } from './gzipReader'

export type ProgressHandler = (event: TransferProgressEvent) => void

/** 断线重试的协作面：由 SftpManager 提供，分块引擎只管「失败 → 续传」 */
export interface ResumeHooks {
  /** 断线后重新拿一个可用通道（内部会等 SSH 自动重连完成） */
  recover: () => Promise<SFTPWrapper>
  /** 推送一条状态文案（空串表示已恢复正常） */
  notify: (note: string) => void
}

/**
 * 传输控制块：暂停/继续/取消都作用在这里。
 *
 * ssh2 的 fastGet/fastPut 是一次性调用、无法中断，所以文件传输改成
 * 「open → 分块 read/write → close」引擎，块与块之间检查这里的标志：
 * - paused  → 停在循环里等唤醒（句柄保留，继续时原地续传）
 * - cancelled → 抛出 TransferCancelledError，清理半截文件
 * - halt    → 出错时让其余并发块尽快退出
 */
export interface TransferControl {
  sessionId: string
  direction: 'upload' | 'download'
  localPath: string
  remotePath: string
  remoteDir?: string
  /** 最后一次改名已发出，不能再接受取消或暂停。 */
  committing?: boolean
  transferred: number
  total: number
  unit: 'bytes' | 'files'
  paused: boolean
  cancelled: boolean
  halt: boolean
  /**
   * 目录上传时是否保留本地目录本身（true → 目标目录/本地目录名/...）。
   * 拖拽上传沿用旧语义（把目录内容铺进目标目录），「上传文件夹」显式开启保留，
   * 用户可以预期「选了 foo 就在远端得到 foo/」。
   */
  keepRoot: boolean
  /** 是否仍占着一个并发位（暂停会让出，继续时重新排队拿回） */
  holding: boolean
  /** 取/放并发位（由 SftpManager.acquire/release 注入，checkpoint 里用） */
  acquire?: () => Promise<void>
  release?: () => void
  /** 忽略「远端已是最新」的跳过判据，强制全量重传 */
  force: boolean
  /**
   * 目录传输的「非失败说明」：跳过链接、空目录、命中上限、兼容模式全量重传……
   *
   * 以前只在 running 事件里带 note，收尾事件不带，于是 transfer-records.json
   * 里那些记录全都没有 note —— 面板上看不出「这次少传了 3 个链接」。
   * 存在控制块上，收尾时再补进去。
   */
  note?: string
  /**
   * shell 后端传输通道的中断句柄（由 registerStream 挂上）。
   *
   * 取消不能只置 ctl.cancelled 就完事：shell 后端跑的是远端 cat / cat > 一条命令，
   * 它不会自己看标志位。不主动 close 通道，远端命令会一直被背压卡着，
   * 大文件看起来「取消了还在传」。
   */
  abortStream?: () => void
  waiters: Array<() => void>
}

export interface ReadStreamBase {
  sessionId: string
  path: string
  startedAt: number
  chunks: number
  size: number
  /** 渲染层已取消/切换文件；后台预读必须停止发起新请求 */
  cancelled: boolean
  /** 已交给渲染层的明文字节数（进度用，钳位到 size） */
  received: number
  textDecoder: StreamTextDecoder
  /** 只在途 1 块，最多 2MB；readNextText 直接 await 它 */
  prefetch: Promise<ReadPrefetch> | null
  /** 复用纯流式分块状态机维护过期流隔离与精确字节账本 */
  chunkState: StreamChunkState
}

export interface SftpReadStreamState extends ReadStreamBase {
  kind: 'sftp'
  sftp: SFTPWrapper
  handle: Buffer
  offset: number
}

export interface GzipReadStreamState extends ReadStreamBase {
  kind: 'gzip'
  reader: GzipTextReader
}

export type ReadStreamState = SftpReadStreamState | GzipReadStreamState

export interface SftpManagerOptions {
  /** gzip 首包之后等待下一批数据的空闲上限（测试可注入更短值） */
  gzipIdleTimeoutMs?: number
  /** 等待 client.exec 回调的上限（测试可注入更短值） */
  gzipExecTimeoutMs?: number
  /** 通道瞬时占满时重试 gzip 的退避时间（测试可注入更短值） */
  gzipRetryDelayMs?: number
}

export interface SftpSessionInfo {
  id: string
  connectionId?: string
  connectionName?: string
  target?: string
}

/** 供 sftp 子模块注入的会话管理器最小接口，保持 sessionManager 仅由 sftpManager.ts 导入 */
export interface SftpSessionManager {
  waitUntilReady: (sessionId: string) => Promise<void>
  getClient: (sessionId: string) => Client | null | undefined
  statusOf: (sessionId: string) => string | undefined
  isReconnecting: (sessionId: string) => boolean
  list: () => SftpSessionInfo[]
}

/** 轻量上下文：供目录、远程读写等子模块访问会话通道与前后台调度状态 */
export interface SftpBackendContext {
  resolveBackend: (sessionId: string) => Promise<SftpBackendMode>
  getSftp: (sessionId: string) => Promise<SFTPWrapper>
  shellClient: (sessionId: string) => Promise<Client>
  invalidate: (sessionId: string) => void
  getCachedHome: (sessionId: string) => string | undefined
  setCachedHome: (sessionId: string, abs: string) => void
  beginMetaOp: () => void
  endMetaOp: () => void
  hasActiveMetaOps: () => boolean
  stat: (sessionId: string, path: string) => Promise<{ size: number; mtime: number; isDirectory: boolean }>
}
