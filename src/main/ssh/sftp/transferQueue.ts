import type { SFTPWrapper } from 'ssh2'
import type { TransferProgressEvent } from '@shared/types'
import { recordFromEvent } from '../../store/transferRecord'
import { MAX_CONCURRENT_TRANSFERS } from './constants'
import { TransferCancelledError, TransferPartialError } from './errors'
import { checkpoint, eventOf, wake } from './transferHelpers'
import type { ProgressHandler, ResumeHooks, SftpSessionManager, TransferControl } from './types'

interface QueuedTransfer extends TransferControl {
  settled: boolean
  identity: Parameters<typeof recordFromEvent>[1]
}

/**
 * 传输调度队列：管理并发闸门、任务控制块、暂停/继续/取消、下载目标跨批次占位与事件落盘。
 */
export class TransferQueue {
  /** 已被占位、但还没落盘的下载目标路径（跨批次防重名，入队占、收尾放） */
  readonly activeDownloadTargets = new Set<string>()
  private onProgress: ProgressHandler | null = null
  /** 在途/排队中的传输控制块：暂停、继续、取消都从这里找 */
  private controls = new Map<string, QueuedTransfer>()
  /** 传输并发度（暂停中的任务不占位） */
  private running = 0
  private waiters: Array<() => void> = []

  constructor(
    private readonly sessions: SftpSessionManager,
    private readonly recoverChannel: (sessionId: string) => Promise<SFTPWrapper>
  ) {}

  setProgressHandler(handler: ProgressHandler): void {
    this.onProgress = handler
  }

  emit(event: TransferProgressEvent): void {
    const ctl = this.controls.get(event.taskId)
    if (!ctl || ctl.settled) return
    const { status } = event
    if (ctl.cancelled && status !== 'canceled') return
    if (status === 'done' || status === 'error' || status === 'canceled') {
      // 进度回调可能同步调用 cancelTransfer，先锁定终态再通知。
      ctl.settled = true
      event = { ...event, note: event.note ?? ctl.note }
    }
    if (status === 'pending' || ctl.settled) void recordFromEvent(event, ctl.identity)
    this.onProgress?.(event)
  }

  /** 暂停某个传输任务（排队中的任务也可以先暂停，轮到它时直接停住） */
  pauseTransfer(taskId: string): boolean {
    const ctl = this.controls.get(taskId)
    if (!ctl || ctl.settled || ctl.committing || ctl.cancelled) return false
    if (ctl.paused) return true
    ctl.paused = true
    ctl.release?.()
    this.emit(eventOf(ctl, taskId, 'paused'))
    return true
  }

  /** 继续被暂停的传输（并发位在 checkpoint 里重新排队拿，这里只管唤醒） */
  resumeTransfer(taskId: string): boolean {
    const ctl = this.controls.get(taskId)
    if (!ctl || ctl.settled || ctl.committing || ctl.cancelled || !ctl.paused) return false
    ctl.paused = false
    wake(ctl)
    this.emit(eventOf(ctl, taskId, 'running'))
    return true
  }

  /** 终止传输（排队中的会直接跳过；传输中的在下一个分块边界退出并清理半截文件） */
  cancelTransfer(taskId: string): boolean {
    const ctl = this.controls.get(taskId)
    if (!ctl || ctl.settled || ctl.committing || ctl.cancelled) return false
    ctl.cancelled = true
    ctl.paused = false
    wake(ctl)
    try {
      ctl.abortStream?.()
    } catch {
      /* 通道可能已关 */
    }
    this.emit(eventOf(ctl, taskId, 'canceled'))
    return true
  }

  hasActiveTransfers(): boolean {
    return this.controls.size > 0
  }

  cancelSessionTransfers(sessionId: string): void {
    for (const [taskId, ctl] of [...this.controls]) {
      if (ctl.sessionId === sessionId) this.cancelTransfer(taskId)
    }
  }

  /** 注册任务并按并发度调度 */
  enqueue(
    build: (ctl: TransferControl, hooks: ResumeHooks) => Promise<void>,
    sessionId: string,
    taskId: string,
    direction: 'upload' | 'download',
    localPath: string,
    remotePath: string,
    keepRoot = false,
    force = false,
    remoteDir?: string
  ): void {
    const session = this.sessions.list().find((s) => s.id === sessionId)
    const ctl: QueuedTransfer = {
      settled: false,
      identity: {
        connectionId: session?.connectionId,
        connectionName: session?.connectionName,
        target: session?.target,
        sessionId
      },
      remoteDir,
      sessionId,
      direction,
      localPath,
      remotePath,
      transferred: 0,
      total: 0,
      unit: 'bytes',
      paused: false,
      cancelled: false,
      halt: false,
      keepRoot,
      holding: false,
      force,
      waiters: []
    }
    ctl.acquire = async () => {
      await this.acquire()
      ctl.holding = true
    }
    ctl.release = () => {
      if (!ctl.holding) return
      ctl.holding = false
      this.release()
    }
    this.controls.set(taskId, ctl)
    this.emit(eventOf(ctl, taskId, 'pending'))

    const run = async (): Promise<void> => {
      const hooks: ResumeHooks = {
        recover: () => this.recoverChannel(sessionId),
        notify: (note) => this.emit(eventOf(ctl, taskId, 'running', { note }))
      }
      try {
        await checkpoint(ctl)
        await build(ctl, hooks)
        this.emit(eventOf(ctl, taskId, ctl.cancelled ? 'canceled' : 'done'))
      } catch (err) {
        if (ctl.cancelled || err instanceof TransferCancelledError) {
          this.emit(eventOf(ctl, taskId, 'canceled'))
        } else {
          const error = err instanceof Error ? err.message : String(err)
          const failures = err instanceof TransferPartialError ? err.failures : undefined
          this.emit(eventOf(ctl, taskId, 'error', { error, failures }))
        }
      } finally {
        this.controls.delete(taskId)
        ctl.abortStream = undefined
        ctl.release?.()
        if (ctl.direction === 'download') this.activeDownloadTargets.delete(ctl.localPath)
      }
    }
    void run()
  }

  /** 并发闸门：同时最多 MAX_CONCURRENT_TRANSFERS 个任务 */
  private acquire(): Promise<void> {
    if (this.running < MAX_CONCURRENT_TRANSFERS) {
      this.running += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.running += 1
        resolve()
      })
    })
  }

  private release(): void {
    this.running = Math.max(0, this.running - 1)
    const next = this.waiters.shift()
    if (next) next()
  }
}
