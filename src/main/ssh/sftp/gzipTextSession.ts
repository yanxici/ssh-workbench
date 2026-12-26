import type { Client, ClientChannel } from 'ssh2'
import { extname } from 'node:path'
import type { TextEncoding } from '@shared/types'
import {
  beginStream,
  cancelStream,
  createStreamChunkState,
  failStream,
  finishStream,
  type StreamChunkState
} from '@shared/stateMachines/streamChunkMachine'
import { createGzipDecoder, decodeStreamStart } from '../../native'
import type { StreamTextDecoder } from '../textEncoding'
import { shQuote } from '../shellFs'
import {
  CHUNK_TIMEOUT_MS,
  COMPRESSED_FILE_EXTENSIONS,
  EDIT_GZIP_EXEC_TIMEOUT_MS,
  EDIT_GZIP_FIRST_BYTES,
  EDIT_GZIP_FIRST_SETTLE_MS,
  EDIT_GZIP_FIRST_TIMEOUT_MS,
  EDIT_GZIP_RETRY_DELAY_MS,
  EDIT_SIZE_LIMIT,
  EDIT_STREAM_FIRST,
  EDIT_STREAM_THRESHOLD,
  GZIP_CONSECUTIVE_TIMEOUT_DISABLE,
  GZIP_UNSAFE_PATH_CHARS
} from './constants'
import { isPermanentGzipUnavailableError, isTransientChannelOpenError } from './errors'
import { GzipTextReader } from './gzipReader'
import { sleep } from './pathHelpers'
import type { SftpManagerOptions, SftpSessionManager } from './types'

export type TryOpenGzipResult =
  | {
      ok: true
      first: Buffer
      encoding: TextEncoding
      textDecoder: StreamTextDecoder
      content: string
      decodeErrors: boolean
      eof: boolean
      reader: GzipTextReader
      execMs: number
      firstMs: number
    }
  | { ok: false; reason: string }

/**
 * 远端 gzip 文本流会话跟踪器：管理每会话的禁用态、连续超时计数及 exec 通道建连。
 */
export class GzipSessionTracker {
  private readonly gzipIdleTimeoutMs: number
  private readonly gzipExecTimeoutMs: number
  private readonly gzipRetryDelayMs: number
  /**
   * 已确认远端不支持 gzip 的会话。只在确认永久不可用或连续多次超时后
   * 禁用，避免偶发 Channel open failure / 短时抖动把整条会话永久打回 SFTP。
   */
  private readonly gzipDisabledSessions = new Set<string>()
  /** 复用纯状态机追踪连续 gzip 失败与熔断（用户取消不计入熔断） */
  private readonly gzipStreamStates = new Map<string, StreamChunkState>()
  private gzipProbeSeq = 0

  constructor(
    private readonly sessions: SftpSessionManager,
    options: SftpManagerOptions = {}
  ) {
    this.gzipIdleTimeoutMs = options.gzipIdleTimeoutMs ?? CHUNK_TIMEOUT_MS
    this.gzipExecTimeoutMs = options.gzipExecTimeoutMs ?? EDIT_GZIP_EXEC_TIMEOUT_MS
    this.gzipRetryDelayMs = options.gzipRetryDelayMs ?? EDIT_GZIP_RETRY_DELAY_MS
  }

  clearSession(sessionId: string): void {
    this.gzipDisabledSessions.delete(sessionId)
    this.gzipStreamStates.delete(sessionId)
  }

  private getStreamState(sessionId: string): StreamChunkState {
    return (
      this.gzipStreamStates.get(sessionId) ?? createStreamChunkState(GZIP_CONSECUTIVE_TIMEOUT_DISABLE)
    )
  }

  private openGzipExecChannel(client: Client, path: string): Promise<ClientChannel> {
    return new Promise<ClientChannel>((resolve, reject) => {
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        reject(new Error('远端 gzip 启动超时'))
      }, this.gzipExecTimeoutMs)
      timer.unref?.()
      try {
        /*
         * `exec` 让远端 shell 用 gzip 替换自身，不再多留一层中间 shell。
         * 断连时信号直接落到 gzip，避免孤儿进程继续读一个已关闭的文件。
         */
        client.exec(`exec gzip -1 -c -- ${shQuote(path)}`, (err, ch) => {
          if (settled) {
            ch?.on('error', () => {})
            try {
              ch?.close()
            } catch {
              /* ignore */
            }
            try {
              ch?.destroy()
            } catch {
              /* ignore */
            }
            return
          }
          settled = true
          clearTimeout(timer)
          if (err) {
            ch?.on('error', () => {})
            try {
              ch?.close()
            } catch {
              /* ignore */
            }
            try {
              ch?.destroy()
            } catch {
              /* ignore */
            }
            reject(err)
          } else resolve(ch)
        })
      } catch (err) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          reject(err instanceof Error ? err : new Error(String(err)))
        }
      }
    })
  }

  /**
   * 尝试建立远端 gzip 流。返回 ok:false 表示静默回退 SFTP，并附带原因代码。
   *
   * 这里不 catch 二进制文件错误：`decodeStreamStart` 的 NUL 拦截必须原样
   * 透给编辑器，回退 SFTP 只会把同一份二进制内容再读一遍。
   */
  async tryOpenGzipText(
    sessionId: string,
    path: string,
    size: number
  ): Promise<TryOpenGzipResult> {
    if (size <= EDIT_STREAM_THRESHOLD || size > EDIT_SIZE_LIMIT) {
      return { ok: false, reason: 'size-out-of-range' }
    }
    if (COMPRESSED_FILE_EXTENSIONS.has(extname(path).toLowerCase())) {
      return { ok: false, reason: 'compressed-ext' }
    }
    if (GZIP_UNSAFE_PATH_CHARS.test(path)) {
      return { ok: false, reason: 'unsafe-path' }
    }
    const existingState = this.getStreamState(sessionId)
    if (this.gzipDisabledSessions.has(sessionId) || existingState.gzipBreakerTripped) {
      return { ok: false, reason: 'session-disabled' }
    }

    const client = this.sessions.getClient(sessionId)
    if (!client) return { ok: false, reason: 'no-client' }

    const probeId = `gzip-probe-${++this.gzipProbeSeq}`
    this.gzipStreamStates.set(sessionId, beginStream(existingState, probeId, 'gzip', size).state)

    const decoder = createGzipDecoder(EDIT_SIZE_LIMIT)
    const execStarted = performance.now()
    let channel: ClientChannel
    try {
      channel = await this.openGzipExecChannel(client, path)
    } catch (firstErr) {
      if (isTransientChannelOpenError(firstErr)) {
        await sleep(this.gzipRetryDelayMs)
        const retryClient = this.sessions.getClient(sessionId)
        if (!retryClient) {
          decoder.close()
          this.gzipStreamStates.set(
            sessionId,
            cancelStream(this.getStreamState(sessionId), probeId).state
          )
          return { ok: false, reason: 'no-client' }
        }
        try {
          channel = await this.openGzipExecChannel(retryClient, path)
        } catch (retryErr) {
          decoder.close()
          return { ok: false, reason: this.classifyGzipExecFailure(sessionId, probeId, retryErr) }
        }
      } else {
        decoder.close()
        return { ok: false, reason: this.classifyGzipExecFailure(sessionId, probeId, firstErr) }
      }
    }
    const execMs = performance.now() - execStarted

    const reader = new GzipTextReader(channel, decoder, this.gzipIdleTimeoutMs)
    const firstStarted = performance.now()
    try {
      const first = await reader.take(EDIT_STREAM_FIRST, EDIT_GZIP_FIRST_TIMEOUT_MS, {
        minBytes: EDIT_GZIP_FIRST_BYTES,
        settleMs: EDIT_GZIP_FIRST_SETTLE_MS
      })
      if (first.buf.length === 0 && first.eof) {
        reader.cancel()
        this.gzipStreamStates.set(
          sessionId,
          cancelStream(this.getStreamState(sessionId), probeId).state
        )
        return { ok: false, reason: 'empty-eof' }
      }
      const decoded = decodeStreamStart(first.buf)
      this.gzipStreamStates.set(
        sessionId,
        finishStream(this.getStreamState(sessionId), probeId).state
      )
      return {
        ok: true,
        first: first.buf,
        encoding: decoded.encoding,
        textDecoder: decoded.decoder,
        content: decoded.content,
        decodeErrors: decoded.decodeErrors,
        eof: first.eof,
        reader,
        execMs,
        firstMs: performance.now() - firstStarted
      }
    } catch (err) {
      reader.cancel()
      if (err instanceof Error && err.message.includes('二进制')) throw err
      return { ok: false, reason: this.classifyGzipFirstFailure(sessionId, probeId, err) }
    }
  }

  private recordGzipFailure(
    sessionId: string,
    probeId: string,
    reason: string,
    countsAsGzipFailure: boolean
  ): void {
    const res = failStream(this.getStreamState(sessionId), probeId, reason, countsAsGzipFailure)
    this.gzipStreamStates.set(sessionId, res.state)
    if (res.breakerTripped) {
      this.gzipDisabledSessions.add(sessionId)
    }
  }

  private classifyGzipExecFailure(sessionId: string, probeId: string, err: unknown): string {
    if (isPermanentGzipUnavailableError(err)) {
      this.gzipDisabledSessions.add(sessionId)
      this.recordGzipFailure(sessionId, probeId, 'exec-error', true)
      return 'exec-error'
    }
    if (isTransientChannelOpenError(err)) {
      this.recordGzipFailure(sessionId, probeId, 'exec-channel-busy', false)
      return 'exec-channel-busy'
    }
    const msg = err instanceof Error ? err.message : String(err)
    if (/启动超时/.test(msg)) {
      this.recordGzipFailure(sessionId, probeId, 'exec-timeout', true)
      return 'exec-timeout'
    }
    this.recordGzipFailure(sessionId, probeId, 'exec-error', false)
    return 'exec-error'
  }

  private classifyGzipFirstFailure(sessionId: string, probeId: string, err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err)
    if (isPermanentGzipUnavailableError(err)) {
      this.gzipDisabledSessions.add(sessionId)
      const reason = /不是 gzip 流/.test(msg) ? 'non-gzip' : 'gzip-missing'
      this.recordGzipFailure(sessionId, probeId, reason, true)
      return reason
    }
    if (/首包等待超时|链路中断/.test(msg)) {
      this.recordGzipFailure(sessionId, probeId, 'first-timeout', true)
      return 'first-timeout'
    }
    const reason = /退出码/.test(msg) ? 'gzip-exit' : 'first-error'
    this.recordGzipFailure(sessionId, probeId, reason, false)
    return reason
  }
}
