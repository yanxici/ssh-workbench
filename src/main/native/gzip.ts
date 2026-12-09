import { createGunzip } from 'node:zlib'
import type { Transform } from 'node:stream'
import { getNative } from './loader'
import type { NativeGzipDecoderHandle } from './types'

export interface GzipDecoder {
  /** 喂入任意边界的压缩块，返回本批新解出的明文 */
  write: (chunk: Buffer) => Promise<Buffer>
  /** 刷出剩余明文并校验 CRC32 / ISIZE */
  finish: () => Promise<Buffer>
  /** 立即释放解码器持有的堆内存 */
  close: () => void
}

const GZIP_LIMIT_ERROR = '解压后文件超过上限'
const GZIP_CORRUPT_ERROR = 'gzip 数据校验失败（CRC 或长度不匹配）'

/**
 * 两条实现（Rust / Node zlib）的报错文本并不相同，编辑器只关心
 * 「超上限」与「压缩流损坏」两类。统一在这里归一，避免同一个坏文件
 * 在 PORTIX_NATIVE=0/1 下给出两套用户可见文案。
 */
function mapGzipError(err: unknown): Error {
  const message = err instanceof Error ? err.message : String(err)
  if (message.includes('超过上限') || /BUFFER_TOO_LARGE|maxOutputLength/i.test(message)) {
    return new Error(GZIP_LIMIT_ERROR)
  }
  if (/gzip 解码器已关闭|gzip 解码器已结束/.test(message)) {
    return new Error(message)
  }
  return new Error(GZIP_CORRUPT_ERROR)
}

interface GzipWaiter {
  done: boolean
  resolve: () => void
  reject: (err: Error) => void
}

/**
 * 无 .node / PORTIX_NATIVE=0 时的回退。
 *
 * 用 Node 自带的 gunzip Transform：它同样是增量的，截断与 CRC 损坏都会
 * 在 end() 时以 error 事件报出来；这里把输出 chunk 收集到下一次 write()
 * 返回，并在 onData 里按累计字节做硬上限判断，压缩炸弹不会先解完再拦。
 */
class NodeGzipDecoder implements GzipDecoder {
  private readonly stream: Transform
  private output: Buffer[] = []
  private outputBytes = 0
  private producedBytes = 0
  private failure: Error | null = null
  private closed = false
  private finished = false
  private ended = false
  private readonly waiters = new Set<GzipWaiter>()

  constructor(private readonly maxOutputBytes: number) {
    this.stream = createGunzip()
    this.stream.on('data', (chunk: Buffer) => this.onData(chunk))
    this.stream.on('error', (err: Error) => this.fail(err))
    /*
     * 尾随 0x00 时 gunzip 会在 write() 期间就 emit('end')，而 finish() 还没
     * 注册 once('end')，旧实现会永远等不到第二次 end。提前 end 说明压缩流
     * 后面不再有合法数据，按损坏处理，和 Rust 侧拒绝尾随字节的语义一致。
     */
    this.stream.on('end', () => {
      this.ended = true
      if (!this.finished) this.fail(new Error(GZIP_CORRUPT_ERROR))
    })
  }

  async write(chunk: Buffer): Promise<Buffer> {
    if (this.closed) throw new Error('gzip 解码器已关闭')
    if (this.failure) throw this.failure
    if (this.finished) throw new Error('gzip 解码器已结束，不能再写入')

    await new Promise<void>((resolve, reject) => {
      const waiter = this.track(resolve, reject)
      try {
        this.stream.write(chunk, (err?: Error | null) => {
          if (err) this.fail(err)
          else if (this.failure) this.settle(waiter, this.failure)
          else this.settle(waiter)
        })
      } catch (err) {
        this.fail(err)
      }
    })
    return this.takeOutput()
  }

  async finish(): Promise<Buffer> {
    if (this.closed) throw new Error('gzip 解码器已关闭')
    if (this.failure) throw this.failure
    if (this.finished) return Buffer.alloc(0)
    this.finished = true
    if (this.ended || this.stream.readableEnded) return this.takeOutput()

    await new Promise<void>((resolve, reject) => {
      const waiter = this.track(resolve, reject)
      this.stream.once('end', () => this.settle(waiter))
      try {
        this.stream.end()
      } catch (err) {
        this.fail(err)
      }
    })
    return this.takeOutput()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    const error = new Error('gzip 解码器已关闭')
    for (const waiter of [...this.waiters]) this.settle(waiter, error)
    this.output = []
    this.outputBytes = 0
    try {
      this.stream.destroy()
    } catch {
      /* ignore */
    }
  }

  private onData(chunk: Buffer): void {
    if (this.closed || this.failure) return
    this.producedBytes += chunk.length
    if (this.producedBytes > this.maxOutputBytes) {
      this.fail(new Error(GZIP_LIMIT_ERROR))
      return
    }
    this.output.push(chunk)
    this.outputBytes += chunk.length
  }

  private fail(err: unknown): void {
    if (this.failure || this.closed) return
    this.failure = mapGzipError(err)
    this.output = []
    this.outputBytes = 0
    for (const waiter of [...this.waiters]) this.settle(waiter, this.failure)
    try {
      this.stream.destroy()
    } catch {
      /* ignore */
    }
  }

  private track(resolve: () => void, reject: (err: Error) => void): GzipWaiter {
    const waiter: GzipWaiter = { done: false, resolve, reject }
    this.waiters.add(waiter)
    return waiter
  }

  private settle(waiter: GzipWaiter, error?: Error): void {
    if (waiter.done) return
    waiter.done = true
    this.waiters.delete(waiter)
    if (error) waiter.reject(error)
    else waiter.resolve()
  }

  private takeOutput(): Buffer {
    if (this.outputBytes === 0) return Buffer.alloc(0)
    const out = Buffer.concat(this.output, this.outputBytes)
    this.output = []
    this.outputBytes = 0
    return out
  }
}

class NativeGzipDecoder implements GzipDecoder {
  private closed = false
  /**
   * AsyncTask 在 libuv 线程池里的完成顺序不保证等于提交顺序。
   * 句柄内部用队列把 write/finish 串起来，调用方即使不 await 也不会
   * 出现「finish 抢在 write 前面」把健康流判成截断。
   */
  private queue: Promise<void> = Promise.resolve()

  constructor(private readonly handle: NativeGzipDecoderHandle) {}

  write(chunk: Buffer): Promise<Buffer> {
    if (this.closed) return Promise.reject(new Error('gzip 解码器已关闭'))
    const run = this.queue.then(() => this.handle.write(chunk))
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run.catch((err: unknown) => {
      throw mapGzipError(err)
    })
  }

  finish(): Promise<Buffer> {
    if (this.closed) return Promise.reject(new Error('gzip 解码器已关闭'))
    const run = this.queue.then(() => this.handle.finish())
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
    return run.catch((err: unknown) => {
      throw mapGzipError(err)
    })
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    // 排空已提交的解压任务后再释放，避免 queued write 撞见已关闭句柄。
    const run = this.queue.then(() => this.handle.close())
    this.queue = run.then(
      () => undefined,
      () => undefined
    )
  }
}

export function createGzipDecoder(maxOutputBytes: number): GzipDecoder {
  const limit = Number.isFinite(maxOutputBytes)
    ? Math.max(0, Math.floor(maxOutputBytes))
    : 0
  const native = getNative()
  if (native && typeof native.GzipDecoderHandle === 'function') {
    try {
      // NAPI 构造函数收 u32，超过 2^32 会回绕成 0，必须先在 JS 侧钳位。
      return new NativeGzipDecoder(new native.GzipDecoderHandle(Math.min(0xffff_ffff, limit)))
    } catch {
      /* 旧版 .node 没有这个类时回退 node:zlib */
    }
  }
  return new NodeGzipDecoder(limit)
}
