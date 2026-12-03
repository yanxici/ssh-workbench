import type { FileHandle } from 'node:fs/promises'

/**
 * ZMODEM 文件 I/O 缓冲层。
 *
 * 协议本身仍在 Rust；这里只解决 JS 侧每个 1 KB 线包都触发一次
 * fd.read / fd.write 的问题。默认 256 KB 窗口既能把 syscall 压到
 * 原来的 1/256，又不会像整文件读入那样把大文件 RSS 拉高。
 *
 * `legacy` 模式保留直读直写，用于同一份生产构建里的 A/B 与一键回退。
 */

export type ZmodemIoMode = 'legacy' | 'buffered'

export const ZMODEM_IO_CHUNK = 256 * 1024

export function resolveZmodemIoMode(
  raw: string | undefined = process.env.PORTIX_ZMODEM_IO_MODE
): ZmodemIoMode {
  return raw === 'legacy' ? 'legacy' : 'buffered'
}

export interface ZmodemIoStats {
  /** 实际落到 fd 的 read/write syscall 次数 */
  calls: number
  bytes: number
  ms: number
  /** 写缓冲满窗刷盘次数 / 读窗口重填次数 */
  flushes: number
  refills: number
  minCallBytes: number
  maxCallBytes: number
}

interface FileWriter {
  write: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number
  ) => Promise<{ bytesWritten: number }>
}

interface FileReader {
  read: (
    buffer: Buffer,
    offset: number,
    length: number,
    position: number
  ) => Promise<{ bytesRead: number }>
}

function emptyStats(): ZmodemIoStats {
  return {
    calls: 0,
    bytes: 0,
    ms: 0,
    flushes: 0,
    refills: 0,
    minCallBytes: Number.POSITIVE_INFINITY,
    maxCallBytes: 0
  }
}

function snapshot(stats: ZmodemIoStats): ZmodemIoStats {
  return {
    ...stats,
    minCallBytes: Number.isFinite(stats.minCallBytes) ? stats.minCallBytes : 0
  }
}

export class BufferedFileWriter {
  private readonly handle: FileWriter
  private readonly mode: ZmodemIoMode
  private readonly chunkSize: number
  private readonly buffer: Buffer | null
  private used = 0
  private bufferStart: number
  private expected: number
  private closed = false
  private failure: Error | null = null
  private readonly counters = emptyStats()

  constructor(
    handle: FileHandle | FileWriter,
    options: { mode?: ZmodemIoMode; chunkSize?: number; startOffset?: number } = {}
  ) {
    this.handle = handle
    this.mode = options.mode ?? resolveZmodemIoMode()
    this.chunkSize = Math.max(1, options.chunkSize ?? ZMODEM_IO_CHUNK)
    this.expected = Math.max(0, options.startOffset ?? 0)
    this.bufferStart = this.expected
    this.buffer = this.mode === 'buffered' ? Buffer.allocUnsafe(this.chunkSize) : null
  }

  get position(): number {
    return this.expected
  }

  get stats(): ZmodemIoStats {
    return snapshot(this.counters)
  }

  get bufferedBytes(): number {
    return this.used
  }

  /**
   * 写入一段按 offset 定位的数据。
   *
   * ZMODEM 重传可能带来完全落在已写范围内的重复块，也可能从中间重叠。
   * 这里与旧 writeIncomingOnce 保持同一语义：只追加 expected 之后的部分，
   * offset 跳到 expected 之前说明协议流有洞，必须报错而不是错位落盘。
   */
  async write(data: Buffer, position: number = this.expected): Promise<number> {
    this.assertUsable()
    if (position > this.expected) {
      throw new Error(`文件偏移不连续：期望 ${this.expected}，收到 ${position}`)
    }
    const skip = Math.max(0, this.expected - position)
    if (skip >= data.length) return 0
    const piece = skip > 0 ? data.subarray(skip) : data
    if (this.mode === 'legacy') {
      await this.writeAll(piece, this.expected)
      this.expected += piece.length
      return piece.length
    }

    if (this.used === 0 && piece.length >= this.chunkSize) {
      await this.writeAll(piece, this.expected)
      this.expected += piece.length
      return piece.length
    }

    let offset = 0
    while (offset < piece.length) {
      const room = this.chunkSize - this.used
      const take = Math.min(room, piece.length - offset)
      if (this.used === 0) this.bufferStart = this.expected + offset
      piece.copy(this.buffer as Buffer, this.used, offset, offset + take)
      this.used += take
      offset += take
      if (this.used === this.chunkSize) await this.flushBuffer()
    }
    this.expected += piece.length
    return piece.length
  }

  async flush(): Promise<void> {
    if (this.closed) return
    if (this.failure) throw this.failure
    if (this.mode === 'buffered') await this.flushBuffer()
  }

  /** 取消/异常路径：丢掉尚未刷盘的数据，不再向后写。 */
  discard(): void {
    this.closed = true
    this.used = 0
  }

  private async flushBuffer(): Promise<void> {
    if (!this.buffer || this.used === 0) return
    const length = this.used
    const start = this.bufferStart
    this.used = 0
    this.bufferStart += length
    this.counters.flushes += 1
    await this.writeAll(this.buffer.subarray(0, length), start)
  }

  private async writeAll(data: Buffer, position: number): Promise<void> {
    if (this.failure) throw this.failure
    let offset = 0
    try {
      while (offset < data.length) {
        const started = performance.now()
        const result = await this.handle.write(
          data,
          offset,
          data.length - offset,
          position + offset
        )
        const elapsed = performance.now() - started
        if (result.bytesWritten <= 0) throw new Error('写入接收文件没有进展')
        this.counters.calls += 1
        this.counters.bytes += result.bytesWritten
        this.counters.ms += elapsed
        this.counters.minCallBytes = Math.min(this.counters.minCallBytes, result.bytesWritten)
        this.counters.maxCallBytes = Math.max(this.counters.maxCallBytes, result.bytesWritten)
        offset += result.bytesWritten
      }
    } catch (err) {
      this.failure = err instanceof Error ? err : new Error(String(err))
      throw this.failure
    }
  }

  private assertUsable(): void {
    if (this.failure) throw this.failure
    if (this.closed) throw new Error('接收文件写入缓冲已关闭')
  }
}

export class BufferedFileReader {
  private readonly handle: FileReader
  private readonly mode: ZmodemIoMode
  private readonly windowSize: number
  private readonly window: Buffer | null
  private windowStart = 0
  private windowLength = 0
  private closed = false
  private readonly counters = emptyStats()

  constructor(
    handle: FileHandle | FileReader,
    options: { mode?: ZmodemIoMode; windowSize?: number } = {}
  ) {
    this.handle = handle
    this.mode = options.mode ?? resolveZmodemIoMode()
    this.windowSize = Math.max(1, options.windowSize ?? ZMODEM_IO_CHUNK)
    this.window = this.mode === 'buffered' ? Buffer.allocUnsafe(this.windowSize) : null
  }

  get stats(): ZmodemIoStats {
    return snapshot(this.counters)
  }

  async read(offset: number, maxLen: number): Promise<Buffer> {
    if (this.closed) throw new Error('发送文件预读窗口已关闭')
    if (maxLen <= 0) return Buffer.alloc(0)
    if (this.mode === 'legacy') return this.readDirect(offset, maxLen)
    /* 单次请求比窗口还大：任何窗口命中都只能返回短包，直接按请求读。 */
    if (maxLen > this.windowSize) return this.readDirect(offset, maxLen)

    const window = this.window as Buffer
    const end = this.windowStart + this.windowLength
    /*
     * 只有「整个请求都落在当前窗口内」才算顺序命中。ZRPOS 回退、跨窗口
     * 读取和窗口为空都必须按请求 offset 重填，避免把旧文件的尾部或上一段
     * 字节当成当前请求返回。
     */
    if (offset < this.windowStart || offset + maxLen > end) {
      await this.fill(offset, Math.max(maxLen, this.windowSize))
    }
    const local = offset - this.windowStart
    if (local < 0 || local >= this.windowLength) return Buffer.alloc(0)
    const available = Math.min(maxLen, this.windowLength - local)
    return Buffer.from(window.subarray(local, local + available))
  }

  /** 多文件切换必须调用：上一文件的窗口不能继续命中下一文件。 */
  reset(): void {
    this.windowStart = 0
    this.windowLength = 0
  }

  close(): void {
    this.closed = true
    this.reset()
  }

  private async readDirect(offset: number, maxLen: number): Promise<Buffer> {
    const buffer = Buffer.allocUnsafe(maxLen)
    const started = performance.now()
    const { bytesRead } = await this.handle.read(buffer, 0, maxLen, offset)
    this.counters.ms += performance.now() - started
    this.counters.calls += 1
    this.counters.bytes += bytesRead
    this.counters.minCallBytes = Math.min(this.counters.minCallBytes, bytesRead)
    this.counters.maxCallBytes = Math.max(this.counters.maxCallBytes, bytesRead)
    return buffer.subarray(0, bytesRead)
  }

  private async fill(offset: number, want: number): Promise<void> {
    const window = this.window as Buffer
    const target = Math.min(this.windowSize, Math.max(want, 1))
    let total = 0
    this.counters.refills += 1
    while (total < target) {
      const started = performance.now()
      const { bytesRead } = await this.handle.read(
        window,
        total,
        target - total,
        offset + total
      )
      this.counters.ms += performance.now() - started
      this.counters.calls += 1
      this.counters.bytes += bytesRead
      this.counters.minCallBytes = Math.min(this.counters.minCallBytes, bytesRead)
      this.counters.maxCallBytes = Math.max(this.counters.maxCallBytes, bytesRead)
      if (bytesRead <= 0) break
      total += bytesRead
    }
    this.windowStart = offset
    this.windowLength = total
  }
}

/**
 * 接收文件的唯一提交顺序：刷盘成功 → 关 fd → 重命名。
 *
 * 刷盘失败时 close/commit 都不会执行，调用方据此丢弃 `.part`。把它抽成
 * 独立函数，是为了让回归脚本能直接证明「写盘失败绝不会重命名截断文件」，
 * 而不是靠读 bridge 源码猜顺序。
 */
export async function commitBufferedReceive<T>(
  writer: BufferedFileWriter,
  close: () => Promise<void>,
  commit: () => Promise<T>
): Promise<T> {
  await writer.flush()
  await close()
  return commit()
}
