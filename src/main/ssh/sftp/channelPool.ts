import type { Client, SFTPWrapper } from 'ssh2'
import type { SftpBackendMode, SftpModeEvent } from '@shared/types'
import { execCollect } from '../exec'
import { recordError } from '../../store/errorLog'
import { RECOVER_DEADLINE_MS, RECOVER_POLL_MS, SFTP_MOUNT_TIMEOUT_MS } from './constants'
import { isSftpSubsystemUnavailableError } from './errors'
import { sleep, withTimeout } from './pathHelpers'
import type { SftpSessionManager } from './types'

/**
 * SFTP / ShellFS 通道池：负责按会话懒挂载、并发合并、降级判定、断线恢复与缓存清理。
 */
export class SftpChannelPool {
  private wrappers = new Map<string, SFTPWrapper>()
  /** 正在挂载中的 SFTP 通道（并发请求共享同一次挂载，避免重复 sftp 子系统） */
  private pendingMounts = new Map<string, Promise<SFTPWrapper>>()
  /** 每个会话的远端 home 绝对路径缓存，会话断开时清空 */
  private homes = new Map<string, string>()
  /** 每个会话「已确认」的文件通道后端 */
  private sessionModes = new Map<string, SftpBackendMode>()
  /** 正在判定中的后端（并发请求共享同一次探测） */
  private pendingMode = new Map<string, Promise<SftpBackendMode>>()
  /** 首次确认降级时的通知钩子（主进程转成 IPC 事件推给渲染层） */
  private onMode: ((e: SftpModeEvent) => void) | null = null

  constructor(
    private readonly sessions: SftpSessionManager,
    private readonly onSessionCleared?: (sessionId: string) => void
  ) {}

  setModeHandler(handler: (e: SftpModeEvent) => void): void {
    this.onMode = handler
  }

  /** 该会话当前确认过的后端；尚未判定时返回 null */
  getMode(sessionId: string): SftpBackendMode | null {
    return this.sessionModes.get(sessionId) ?? null
  }

  getCachedHome(sessionId: string): string | undefined {
    return this.homes.get(sessionId)
  }

  setCachedHome(sessionId: string, abs: string): void {
    this.homes.set(sessionId, abs)
  }

  /** 会话的 SFTP 通道不可用（断线/协议错误）：只丢缓存，不动传输任务 */
  clearSession(sessionId: string): void {
    this.pendingMounts.delete(sessionId)
    this.homes.delete(sessionId)
    this.onSessionCleared?.(sessionId)
    /*
     * 后端判定必须跟着会话一起清掉：重连即重置是唯一安全的语义。
     */
    this.sessionModes.delete(sessionId)
    this.pendingMode.delete(sessionId)
    const wrapper = this.wrappers.get(sessionId)
    if (!wrapper) return
    this.wrappers.delete(sessionId)
    try {
      wrapper.end()
    } catch {
      /* ignore */
    }
  }

  async getSftp(sessionId: string): Promise<SFTPWrapper> {
    const cached = this.wrappers.get(sessionId)
    if (cached) return cached

    const inflight = this.pendingMounts.get(sessionId)
    if (inflight) return inflight

    let mounting!: Promise<SFTPWrapper>
    // eslint-disable-next-line prefer-const -- 唯一赋值必须晚于声明，IIFE 内要比对自身引用
    mounting = (async (): Promise<SFTPWrapper> => {
      await this.sessions.waitUntilReady(sessionId)
      const client = this.sessions.getClient(sessionId)
      if (!client) throw new Error('会话不存在或已断开，请先打开 SSH 连接')

      let timedOut = false
      const sftp = await withTimeout(
        new Promise<SFTPWrapper>((resolve, reject) => {
          client.sftp((err, wrapper) => {
            if (timedOut) {
              try {
                wrapper?.on('error', () => undefined)
                wrapper?.end()
              } catch {
                /* ignore */
              }
              reject(new Error('启动 SFTP 子系统超时'))
              return
            }
            if (err) reject(new Error(`无法启动 SFTP 子系统：${err.message}`))
            else resolve(wrapper)
          })
        }),
        SFTP_MOUNT_TIMEOUT_MS,
        '启动 SFTP 子系统'
      ).catch((e: unknown) => {
        timedOut = true
        throw e
      })

      /*
       * 迟到的挂载结果不能写进缓存：握手期间会话可能已关闭或替换。
       */
      if (
        this.sessions.statusOf(sessionId) !== 'connected' ||
        this.sessions.getClient(sessionId) !== client ||
        this.pendingMounts.get(sessionId) !== mounting
      ) {
        try {
          sftp.end()
        } catch {
          /* ignore */
        }
        throw new Error('会话已关闭，无法继续传输')
      }
      this.wrappers.set(sessionId, sftp)
      sftp.on('close', () => {
        if (this.wrappers.get(sessionId) === sftp) this.wrappers.delete(sessionId)
      })
      /*
       * 必须监听 error：ssh2 在协议层出错时 emit('error') 紧接着 destroy()，
       * 主动清缓存以便下次调用自动重新挂载。
       */
      sftp.on('error', (err: Error) => {
        if (this.wrappers.get(sessionId) === sftp) this.clearSession(sessionId)
        void recordError({
          level: 'warn',
          source: 'sftp',
          title: 'SFTP 通道异常，已重置',
          detail: err.message
        })
      })
      return sftp
    })()

    this.pendingMounts.set(sessionId, mounting)
    try {
      return await mounting
    } finally {
      if (this.pendingMounts.get(sessionId) === mounting) this.pendingMounts.delete(sessionId)
    }
  }

  /**
   * 判定该会话该走哪种文件通道，并缓存结论：先试 SFTP，明确缺失子系统时再探针确认 shell。
   */
  async resolveBackend(sessionId: string): Promise<SftpBackendMode> {
    const cached = this.sessionModes.get(sessionId)
    if (cached) return cached

    const inflight = this.pendingMode.get(sessionId)
    if (inflight) return inflight

    let resolving!: Promise<SftpBackendMode>
    // eslint-disable-next-line prefer-const -- 唯一赋值必须晚于声明，IIFE 内要比对自身引用
    resolving = (async (): Promise<SftpBackendMode> => {
      try {
        await this.getSftp(sessionId)
        if (
          this.pendingMode.get(sessionId) !== resolving ||
          this.sessions.statusOf(sessionId) !== 'connected'
        ) {
          throw new Error('会话已关闭，无法继续传输')
        }
        this.sessionModes.set(sessionId, 'sftp')
        return 'sftp'
      } catch (err) {
        if (!isSftpSubsystemUnavailableError(err)) throw err
        if (this.sessions.statusOf(sessionId) !== 'connected') throw err
        const client = this.sessions.getClient(sessionId)
        if (!client) throw err
        const probe = await execCollect(client, 'echo __SWB_SH_OK__', 5000)
        const usable =
          probe.status === 'done' &&
          probe.exitCode === 0 &&
          probe.stdout.includes('__SWB_SH_OK__')
        if (!usable) throw err
        if (
          this.pendingMode.get(sessionId) !== resolving ||
          this.sessions.statusOf(sessionId) !== 'connected' ||
          this.sessions.getClient(sessionId) !== client
        ) {
          throw err
        }
        this.sessionModes.set(sessionId, 'shell')
        this.onMode?.({ sessionId, mode: 'shell' })
        return 'shell'
      }
    })()

    this.pendingMode.set(sessionId, resolving)
    try {
      return await resolving
    } finally {
      if (this.pendingMode.get(sessionId) === resolving) this.pendingMode.delete(sessionId)
    }
  }

  /** 取 shell 通道要用的 Client（每次按当前连接取，避免抓住重连前的旧对象） */
  async shellClient(sessionId: string): Promise<Client> {
    await this.sessions.waitUntilReady(sessionId)
    const client = this.sessions.getClient(sessionId)
    if (!client) throw new Error('会话不存在或已断开，请先打开 SSH 连接')
    return client
  }

  /**
   * 断线后把 SFTP 通道重新拿回来（续传的「恢复」钩子）。
   * 先丢坏通道 → 轮询会话状态等回到 connected → 重新挂载。
   */
  async recoverChannel(sessionId: string): Promise<SFTPWrapper> {
    this.clearSession(sessionId)
    const deadline = Date.now() + RECOVER_DEADLINE_MS
    for (;;) {
      const status = this.sessions.statusOf(sessionId)
      if (status === 'connected') break
      if (this.sessions.isReconnecting(sessionId) || status === 'connecting') {
        if (Date.now() > deadline) {
          throw new Error('等待重连超时，请检查网络后重试')
        }
        await sleep(RECOVER_POLL_MS)
        continue
      }
      throw new Error(
        status === undefined
          ? '会话已关闭，无法继续传输'
          : '连接已断开且未能自动重连，请检查网络后重试'
      )
    }
    return this.getSftp(sessionId)
  }
}
