import type { SFTPWrapper } from 'ssh2'
import type { TransferProgressEvent } from '@shared/types'
import { recordFromEvent } from '../../store/transferRecord'
import { MAX_CONCURRENT_TRANSFERS } from './constants'
import {
  TransferAbortedError,
  TransferCancelledError,
  TransferPartialError
} from './errors'
import { checkpoint, eventOf, wake } from './transferHelpers'
import type { ProgressHandler, ResumeHooks, SftpSessionManager, TransferControl } from './types'

/**
 * 传输调度队列：管理并发闸门、任务控制块、暂停/继续/取消、下载目标跨批次占位与事件落盘。
 */
export class TransferQueue {
  /** 已被占位、但还没落盘的下载目标路径（跨批次防重名，入队占、收尾放） */
  readonly activeDownloadTargets = new Set<string>()
  private onProgress: ProgressHandler | null = null
  /** 在途/排队中的传输控制块：暂停、继续、取消都从这里找 */
  private controls = new Map<string, TransferControl>()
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
    this.onProgress?.(event)
  }

  /** 暂停某个传输任务（排队中的任务也可以先暂停，轮到它时直接停住） */
  pauseTransfer(taskId: string): boolean {
    const ctl = this.controls.get(taskId)
    if (!ctl || ctl.cancelled) return false
    if (ctl.paused) return true
    ctl.paused = true
    ctl.release?.()
    this.emit({
      taskId,
      sessionId: ctl.sessionId,
      direction: ctl.direction,
      localPath: ctl.localPath,
      remotePath: ctl.remotePath,
      transferred: ctl.transferred,
      total: ctl.total,
      status: 'paused',
      unit: ctl.unit
    })
    return true
  }

  /** 继续被暂停的传输（并发位在 checkpoint 里重新排队拿，这里只管唤醒） */
  resumeTransfer(taskId: string): boolean {
    const ctl = this.controls.get(taskId)
    if (!ctl || ctl.cancelled || !ctl.paused) return false
    ctl.paused = false
    wake(ctl)
    this.emit({
      taskId,
      sessionId: ctl.sessionId,
      direction: ctl.direction,
      localPath: ctl.localPath,
      remotePath: ctl.remotePath,
      transferred: ctl.transferred,
      total: ctl.total,
      status: 'running',
      unit: ctl.unit
    })
    return true
  }

  /** 终止传输（排队中的会直接跳过；传输中的在下一个分块边界退出并清理半截文件） */
  cancelTransfer(taskId: string): boolean {
    const ctl = this.controls.get(taskId)
    if (!ctl || ctl.cancelled) return false
    ctl.cancelled = true
    ctl.paused = false
    wake(ctl)
    try {
      ctl.abortStream?.()
    } catch {
      /* 通道可能已关 */
    }
    this.emit({
      taskId,
      sessionId: ctl.sessionId,
      direction: ctl.direction,
      localPath: ctl.localPath,
      remotePath: ctl.remotePath,
      transferred: ctl.transferred,
      total: ctl.total,
      status: 'canceled',
      unit: ctl.unit
    })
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
    force = false
  ): void {
    const ctl: TransferControl = {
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
    const session = this.sessions.list().find((s) => s.id === sessionId)
    const identity = {
      connectionId: session?.connectionId,
      connectionName: session?.connectionName,
      target: session?.target,
      sessionId
    }
    const finish = (event: TransferProgressEvent): void => {
      if (event.status !== 'done' && event.status !== 'error' && event.status !== 'canceled') {
        this.emit(event)
        return
      }
      const finalEvent = event.note ? event : { ...event, note: ctl.note }
      this.emit(finalEvent)
      void recordFromEvent(finalEvent, identity)
    }
    this.emit({ ...this.baseEvent(ctl, taskId), status: 'pending' })
    void recordFromEvent({ ...this.baseEvent(ctl, taskId), status: 'pending' }, identity)

    const run = async (): Promise<void> => {
      if (ctl.cancelled) {
        this.controls.delete(taskId)
        ctl.abortStream = undefined
        if (ctl.direction === 'download') this.activeDownloadTargets.delete(ctl.localPath)
        finish({ ...this.baseEvent(ctl, taskId), status: 'canceled' })
        return
      }
      await this.acquire()
      ctl.holding = true
      const hooks: ResumeHooks = {
        recover: () => this.recoverChannel(sessionId),
        notify: (note) => this.emit(eventOf(ctl, taskId, 'running', { note }))
      }
      try {
        await checkpoint(ctl)
        await build(ctl, hooks)
        finish({ ...this.baseEvent(ctl, taskId), status: 'done' })
      } catch (err) {
        if (err instanceof TransferCancelledError) {
          finish({ ...this.baseEvent(ctl, taskId), status: 'canceled' })
        } else if (err instanceof TransferAbortedError) {
          finish({
            ...this.baseEvent(ctl, taskId),
            status: 'error',
            error: '传输已中断'
          })
        } else if (err instanceof TransferPartialError) {
          finish({
            ...this.baseEvent(ctl, taskId),
            status: 'error',
            error: err.message,
            failures: err.failures
          })
        } else {
          finish({
            ...this.baseEvent(ctl, taskId),
            status: 'error',
            error: err instanceof Error ? err.message : String(err)
          })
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

  private baseEvent(
    ctl: TransferControl,
    taskId: string
  ): Omit<TransferProgressEvent, 'status'> {
    return {
      taskId,
      sessionId: ctl.sessionId,
      direction: ctl.direction,
      localPath: ctl.localPath,
      remotePath: ctl.remotePath,
      transferred: ctl.transferred,
      total: ctl.total,
      unit: ctl.unit
    }
  }
}
