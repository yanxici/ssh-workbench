import type { ClientChannel } from 'ssh2'
import type { GzipDecoder } from '../../native'
import {
  CHUNK_TIMEOUT_MS,
  EDIT_GZIP_COMPRESSED_HWM,
  EDIT_GZIP_STDERR_MAX,
  EDIT_STREAM_CHUNK
} from './constants'

export interface ReadPrefetch {
  buf: Buffer
  /** 本块之后是否还有数据（false 表示还要继续拉） */
  eof: boolean
}

/**
 * 远端 `gzip -1 -c` 的增量读取器。
 *
 * 责任边界：
 * - 从 exec 通道收压缩字节，按到达顺序喂给 Rust/Node 解码器；
 * - 把明文按 2MB 切块排队，通道积压或明文到达一块时 pause()，消费后 resume()；
 * - 首包阶段（还没有任何明文）允许 fail fast，由调用方静默回退 SFTP；
 * - 一旦开始供数，任何 CRC/截断/远端退出码异常都保存为 failure，
 *   后续 take() 直接抛出，绝不让编辑器拿到半截文件。
 *
 * 停止条件必须等通道 close（而不是只看 stdout end）：SSH 的 exit-status
 * 可能在 end 之后才到达，提前收工会把 `gzip` 的非零退出码吞掉。
 */
export class GzipTextReader {
  private readonly compressedChunks: Buffer[] = []
  private compressedBytes = 0
  private readonly plainChunks: Buffer[] = []
  private plainBytes = 0
  private pumping = false
  private decoderFinished = false
  private streamEnded = false
  private channelClosed = false
  private exitCode: number | null = null
  private exitSignal: string | null = null
  private eof = false
  private cancelled = false
  private failure: Error | null = null
  private readonly waiters: Array<() => void> = []
  private paused = false
  private detached = false
  private header = Buffer.alloc(0)
  private headerChecked = false
  private stderr = ''
  private wireBytes = 0
  /** 最后一次收到压缩数据的时刻；首包之后的空闲超时从这里起算 */
  private lastActivityAt = Date.now()
  /** 第一批明文解出的时刻；首帧低延迟返回从这里起算 */
  private firstPlainAt = 0

  private readonly onData = (chunk: Buffer): void => {
    if (this.cancelled || this.failure || chunk.length === 0) return
    this.lastActivityAt = Date.now()
    this.wireBytes += chunk.length
    if (!this.headerChecked) {
      const need = 2 - this.header.length
      this.header = Buffer.concat([this.header, chunk.subarray(0, Math.min(need, chunk.length))])
      if (this.header.length >= 2) {
        this.headerChecked = true
        if (this.header[0] !== 0x1f || this.header[1] !== 0x8b) {
          this.fail(new Error('远端输出不是 gzip 流'))
          return
        }
      }
    }
    this.compressedChunks.push(chunk)
    this.compressedBytes += chunk.length
    if (this.compressedBytes >= EDIT_GZIP_COMPRESSED_HWM) this.pause()
    void this.pump()
  }

  private readonly onEnd = (): void => {
    this.streamEnded = true
    void this.pump()
  }

  private readonly onClose = (code?: number | null, signal?: string | null): void => {
    if (this.cancelled) return
    if (typeof code === 'number') this.exitCode = code
    if (typeof signal === 'string' && signal) this.exitSignal = signal
    this.channelClosed = true
    /*
     * 少数服务器在异常断开时只发 close 不发 end。把 close 也视为数据结束，
     * 让 pump 走到 finish()，由 CRC 校验给出明确结论。
     */
    this.streamEnded = true
    void this.pump()
  }

  private readonly onExit = (code: number | null, signal?: string): void => {
    if (typeof code === 'number') this.exitCode = code
    else if (typeof signal === 'string' && signal) this.exitSignal = signal
    void this.pump()
  }

  private readonly onError = (err: Error): void => {
    this.fail(err)
  }

  private readonly onStderr = (chunk: Buffer): void => {
    if (this.stderr.length >= EDIT_GZIP_STDERR_MAX) return
    const text = chunk.toString('utf8')
    this.stderr += text.slice(0, EDIT_GZIP_STDERR_MAX - this.stderr.length)
  }

  constructor(
    private readonly channel: ClientChannel,
    private readonly decoder: GzipDecoder,
    private readonly idleTimeoutMs = CHUNK_TIMEOUT_MS
  ) {
    channel.on('data', this.onData)
    channel.on('end', this.onEnd)
    channel.on('close', this.onClose)
    channel.on('exit', this.onExit)
    channel.on('error', this.onError)
    channel.stderr?.on('data', this.onStderr)
  }

  /**
   * 取下一块明文。
   *
   * 首包阶段只对「一点输出都没有」用 firstByteTimeoutMs 快速失败回退；
   * 一旦有明文输出（以及后续所有块），改用 idleTimeoutMs 判断链路是否静默，
   * 避免把慢链路当成坏链路，又不给静默断链留下无限等待。
   */
  async take(
    max: number,
    firstByteTimeoutMs = 0,
    earlyReturn?: { minBytes: number; settleMs: number }
  ): Promise<ReadPrefetch> {
    const firstDeadline = firstByteTimeoutMs > 0 ? Date.now() + firstByteTimeoutMs : 0
    const waitStartedAt = Date.now()
    for (;;) {
      if (this.cancelled) throw new Error('读取流已取消')
      if (this.failure) throw this.failure
      if (this.plainBytes >= max || this.eof) break
      /*
       * 首帧不为「攒满 256KB」死等：满 32KB 立刻返回，或已有明文且
       * 距首字节超过 120ms 就把手上这些先交给渲染层。
       */
      if (earlyReturn && this.plainBytes > 0) {
        if (this.plainBytes >= earlyReturn.minBytes) break
        const firstAt = this.firstPlainAt || waitStartedAt
        if (Date.now() - firstAt >= earlyReturn.settleMs) break
      }
      if (firstDeadline > 0 && this.plainBytes === 0) {
        const left = firstDeadline - Date.now()
        if (left <= 0) throw new Error('gzip 首包等待超时')
        await this.waitWake(left)
      } else {
        /*
         * 已经解出部分明文（或首包之后）不能再无限等：ssh2 静默断链时
         * 回调不会触发，只能靠「多久没收到压缩数据」判死。
         * 以 waitStartedAt 兜底：若此前因背压 pause() 或等待慢消费者（输入法组词/
         * 后台标签）很久，不能拿暂停前的 lastActivityAt 把恢复后的健康流误杀。
         */
        const idleAnchor = Math.max(this.lastActivityAt, waitStartedAt)
        let left = idleAnchor + this.idleTimeoutMs - Date.now()
        if (left <= 0) {
          const err = new Error('gzip 链路中断：长时间没有收到新数据')
          this.fail(err)
          throw err
        }
        if (earlyReturn && this.plainBytes > 0) {
          const firstAt = this.firstPlainAt || waitStartedAt
          const settleLeft = Math.max(1, firstAt + earlyReturn.settleMs - Date.now())
          left = Math.min(left, settleLeft)
        }
        await this.waitWake(left)
      }
    }

    const length = Math.min(max, this.plainBytes)
    const buf = this.takePlain(length)
    if (
      !this.eof &&
      !this.streamEnded &&
      this.plainBytes < EDIT_STREAM_CHUNK &&
      this.compressedBytes < EDIT_GZIP_COMPRESSED_HWM
    ) {
      this.resume()
    }
    if (this.compressedChunks.length > 0 && this.plainBytes < EDIT_STREAM_CHUNK) {
      void this.pump()
    }
    return { buf, eof: this.eof && this.plainBytes === 0 }
  }

  getWireBytes(): number {
    return this.wireBytes
  }

  cancel(): void {
    if (this.cancelled) return
    this.cancelled = true
    this.detach()
    this.wake()
    this.plainChunks.length = 0
    this.plainBytes = 0
    this.compressedChunks.length = 0
    this.compressedBytes = 0
    /*
     * 取消时保持暂停态而不调用 resume()：在 close() 前 resume() 会触发
     * ssh2 Channel._read() 发出 windowAdjust() 反向扩窗，且流处于 flowing 模式时
     * outgoing.state === 'closing' 期间仍可能继续消耗远端流量。
     */
    this.paused = true
    try {
      this.channel.pause()
    } catch {
      /* ignore */
    }
    /*
     * 先让远端 gzip 收到 TERM，再立即 close 通道并收尾销毁。直接 close 只关本地这一端，
     * 远端进程可能继续写一个已经没人读的管道，断连时留下孤儿。
     */
    try {
      this.channel.signal('TERM')
    } catch {
      /* 通道已关闭或服务端不支持 signal */
    }
    try {
      this.channel.close()
    } catch {
      /* ignore */
    }
    try {
      this.channel.end()
    } catch {
      /* ignore */
    }
    try {
      this.channel.destroy()
    } catch {
      /* ignore */
    }
    this.decoder.close()
  }

  private async pump(): Promise<void> {
    if (this.pumping) return
    this.pumping = true
    try {
      while (!this.cancelled && !this.failure) {
        /*
         * 已有一整块明文待消费时停止继续解压：exec 通道可能已经 pause，
         * 但它之前缓冲的压缩数据仍能解出数倍明文，继续泵会突破上限。
         * take() 消费后再重新唤醒 pump。
         */
        if (this.plainBytes >= EDIT_STREAM_CHUNK) break
        const chunk = this.compressedChunks.shift()
        if (!chunk) break
        this.compressedBytes -= chunk.length

        let out: Buffer
        try {
          out = await this.decoder.write(chunk)
        } catch (err) {
          this.fail(err)
          break
        }
        if (this.cancelled || this.failure) break
        if (out.length > 0) this.appendPlain(out)
        if (
          !this.streamEnded &&
          this.compressedBytes < EDIT_GZIP_COMPRESSED_HWM &&
          this.plainBytes < EDIT_STREAM_CHUNK
        ) {
          this.resume()
        }
      }

      if (
        !this.cancelled &&
        !this.failure &&
        this.streamEnded &&
        this.channelClosed &&
        this.compressedBytes === 0
      ) {
        await this.finishDecoder()
      }
    } finally {
      this.pumping = false
      if (
        !this.cancelled &&
        !this.failure &&
        this.compressedChunks.length > 0 &&
        this.plainBytes < EDIT_STREAM_CHUNK
      ) {
        void this.pump()
      }
    }
  }

  private async finishDecoder(): Promise<void> {
    if (this.decoderFinished) return
    this.decoderFinished = true

    if (this.exitSignal) {
      this.fail(new Error(`远端 gzip 被信号 ${this.exitSignal} 终止`))
      return
    }
    if (this.exitCode !== null && this.exitCode !== 0) {
      const detail = this.stderr.trim().replace(/\s+/g, ' ').slice(0, 200)
      this.fail(
        new Error(`远端 gzip 退出码 ${this.exitCode}${detail ? `：${detail}` : ''}`)
      )
      return
    }

    let out: Buffer
    try {
      out = await this.decoder.finish()
    } catch (err) {
      this.fail(err)
      return
    }
    if (this.cancelled || this.failure) return
    if (out.length > 0) this.appendPlain(out)
    this.eof = true
    this.detach()
    this.decoder.close()
    this.wake()
  }

  private appendPlain(out: Buffer): void {
    if (this.plainBytes === 0 && out.length > 0) this.firstPlainAt = Date.now()
    for (let offset = 0; offset < out.length; offset += EDIT_STREAM_CHUNK) {
      const end = Math.min(offset + EDIT_STREAM_CHUNK, out.length)
      const piece = out.subarray(offset, end)
      this.plainChunks.push(piece)
      this.plainBytes += piece.length
    }
    this.wake()
    if (this.plainBytes >= EDIT_STREAM_CHUNK) this.pause()
  }

  private takePlain(length: number): Buffer {
    if (length <= 0) return Buffer.alloc(0)
    const parts: Buffer[] = []
    let remaining = length
    while (remaining > 0 && this.plainChunks.length > 0) {
      const head = this.plainChunks[0]
      if (head.length <= remaining) {
        parts.push(head)
        this.plainChunks.shift()
        remaining -= head.length
      } else {
        parts.push(head.subarray(0, remaining))
        this.plainChunks[0] = head.subarray(remaining)
        remaining = 0
      }
    }
    this.plainBytes -= length - remaining
    if (parts.length === 1) return parts[0]
    return Buffer.concat(parts, length - remaining)
  }

  private fail(err: unknown): void {
    if (this.failure || this.cancelled) return
    this.failure = err instanceof Error ? err : new Error(String(err))
    this.pause()
    this.detach()
    try {
      this.channel.close()
    } catch {
      /* ignore */
    }
    this.decoder.close()
    this.wake()
  }

  private waitWake(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer) clearTimeout(timer)
        const index = this.waiters.indexOf(done)
        if (index >= 0) this.waiters.splice(index, 1)
        resolve()
      }
      this.waiters.push(done)
      if (ms > 0) timer = setTimeout(done, ms)
    })
  }

  private wake(): void {
    const waiters = this.waiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  private pause(): void {
    if (this.paused || this.cancelled) return
    this.paused = true
    try {
      this.channel.pause()
    } catch {
      /* ignore */
    }
  }

  private resume(): void {
    if (!this.paused || this.cancelled) return
    this.paused = false
    this.lastActivityAt = Date.now()
    try {
      this.channel.resume()
    } catch {
      /* ignore */
    }
  }

  private detach(): void {
    if (this.detached) return
    this.detached = true
    this.channel.off('data', this.onData)
    this.channel.off('end', this.onEnd)
    this.channel.off('close', this.onClose)
    this.channel.off('exit', this.onExit)
    this.channel.stderr?.off('data', this.onStderr)
    /*
     * error 监听故意保留：detach 后仍可能因 close()/destroy() 异步收到
     * error，没有监听会升级成进程级 uncaughtException；fail() 自带幂等保护。
     */
  }
}
