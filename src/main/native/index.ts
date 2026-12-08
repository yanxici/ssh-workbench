import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import type { Transform } from 'node:stream'
import type { DiffLine, TextEncoding } from '@shared/types'
import { lineDiff as jsLineDiff } from '../util/lineDiff'
import {
  MAX_ZIP_ENTRIES,
  createZip as jsCreateZip,
  zipEntryName as jsZipEntryName,
  type ZipEntry
} from '../util/zip'
import {
  createStreamDecoder as jsCreateStreamDecoder,
  decodeStreamStart as jsDecodeStreamStart,
  detectTextEncoding as jsDetectTextEncoding,
  encodeText as jsEncodeText,
  type StreamTextDecoder
} from '../ssh/textEncoding'
import { getNative, nativeForceAll } from './loader'
import type {
  NativeGzipDecoderHandle,
  NativeGbPendingResult,
  NativeLogIndex,
  NativeNetScanTask,
  NativeSearchHits,
  NativeSerialEvent,
  NativeSerialPortHandle,
  NativeSerialPortMeta,
  NativeSerialWatcher,
  NativeZmodemSessionHandle
} from './types'
import type { SerialConfig, SerialPortInfo } from '@shared/types'

export { nativeEnabled, nativeForceAll, nativeStatus, resetNativeForTests } from './loader'
export type { ZipEntry } from '../util/zip'

/**
 * 原生优先 + 纯 JS 回退的统一入口。
 *
 * 默认策略按实测收益分流：
 *   - LogIndex / ZIP / walk / 大块日志 / 网段扫描：原生优先；
 *   - 编码与行级 Diff：默认 JS（napi 边界的拷贝税让 Rust 更慢），
 *     仅 `PORTIX_NATIVE_FORCE_ALL=1` 时走原生，供等价性对拍。
 * 调用点不关心 `.node` 是否存在，也不关心 `PORTIX_NATIVE=0`。
 */

function withNative<T>(
  run: (native: NonNullable<ReturnType<typeof getNative>>) => T,
  fallback: () => T
): T {
  const native = getNative()
  if (native) {
    try {
      return run(native)
    } catch {
      /* 运行时错误（坏参数、编码不支持等）继续走 JS，保证行为不中断 */
    }
  }
  return fallback()
}

/** 仅显式 FORCE_ALL 时返回原生模块，避免默认热路径退化。 */
function experimentalNative(): NonNullable<ReturnType<typeof getNative>> | null {
  if (!nativeForceAll()) return null
  return getNative()
}

function withExperimentalNative<T>(
  run: (native: NonNullable<ReturnType<typeof getNative>>) => T,
  fallback: () => T
): T {
  const native = experimentalNative()
  if (native) {
    try {
      return run(native)
    } catch {
      /* 显式强制原生时仍保留回退，避免坏参数打断业务 */
    }
  }
  return fallback()
}

/** 验证脚本用：确认默认模式确实没有把编码/Diff 路由到原生。 */
export function nativeRoute(): 'native' | 'js' {
  return experimentalNative() ? 'native' : 'js'
}

export function gbPendingBytesNative(bytes: Buffer, begin: number): NativeGbPendingResult | null {
  return withNative(
    (native) =>
      typeof native.gbPendingBytes === 'function' ? native.gbPendingBytes(bytes, begin) : null,
    () => null
  )
}

export function gbPendingBlockNative(
  states: Buffer,
  block: Buffer,
  fileStart = false
): NativeGbPendingResult | null {
  return withNative(
    (native) =>
      typeof native.gbPendingBlock === 'function'
        ? native.gbPendingBlock(states, block, fileStart)
        : null,
    () => null
  )
}

export function tftpParseRrqNative(payload: Buffer) {
  return withNative(
    (native) => (typeof native.tftpParseRrq === 'function' ? native.tftpParseRrq(payload) : null),
    () => null
  )
}

export function tftpClampBlockSizeNative(raw: string | undefined): number | null {
  return withNative(
    (native) =>
      typeof native.tftpClampBlockSize === 'function'
        ? native.tftpClampBlockSize(raw)
        : null,
    () => null
  )
}

export function tftpErrorPacketNative(code: number, message: string): Buffer | null {
  return withNative(
    (native) =>
      typeof native.tftpErrorPacket === 'function' ? native.tftpErrorPacket(code, message) : null,
    () => null
  )
}

export function tftpDataPacketNative(block: number, payload: Buffer): Buffer | null {
  return withNative(
    (native) =>
      typeof native.tftpDataPacket === 'function'
        ? native.tftpDataPacket(block & 0xffff, payload)
        : null,
    () => null
  )
}

export function tftpOackPacketNative(options: Array<[string, string]>): Buffer | null {
  return withNative(
    (native) =>
      typeof native.tftpOackPacket === 'function'
        ? native.tftpOackPacket(options.map(([key, value]) => ({ key, value })))
        : null,
    () => null
  )
}

function normalizeEncoding(value: string): TextEncoding {
  return value === 'gb18030' || value === 'utf-16le' || value === 'utf-16be'
    ? value
    : 'utf-8'
}

/* ------------------------------ encoding ------------------------------ */

export function detectTextEncoding(buf: Buffer): { content: string; encoding: TextEncoding } {
  return withExperimentalNative(
    (native) => {
      const result = native.encodingDetect(buf)
      return { content: result.content, encoding: normalizeEncoding(result.encoding) }
    },
    () => jsDetectTextEncoding(buf)
  )
}

export function encodeText(content: string, encoding: TextEncoding): Buffer {
  return withExperimentalNative(
    (native) => native.encodingEncode(content, encoding),
    () => jsEncodeText(content, encoding)
  )
}

export function createStreamDecoder(encoding: TextEncoding): StreamTextDecoder {
  const native = experimentalNative()
  if (native) {
    try {
      const handle = new native.TextDecoderHandle(encoding)
      return {
        write: (buf) => handle.write(buf),
        end: () => handle.end()
      }
    } catch {
      /* 回退 */
    }
  }
  return jsCreateStreamDecoder(encoding)
}

export function decodeStreamStart(first: Buffer): {
  encoding: TextEncoding
  decoder: StreamTextDecoder
  content: string
} {
  const native = experimentalNative()
  if (native) {
    try {
      const meta = native.encodingStreamEncoding(first)
      const encoding = normalizeEncoding(meta.encoding)
      const handle = new native.TextDecoderHandle(encoding)
      const decoder: StreamTextDecoder = {
        write: (buf) => handle.write(buf),
        end: () => handle.end()
      }
      return { encoding, decoder, content: decoder.write(first.subarray(meta.bomLen)) }
    } catch (err) {
      // 二进制文件的报错必须原样透出；编码/解码类异常才回退
      if (err instanceof Error && err.message.includes('二进制')) throw err
    }
  }
  return jsDecodeStreamStart(first)
}

/* -------------------------------- gzip -------------------------------- */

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

/* -------------------------------- diff -------------------------------- */

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  return withExperimentalNative(
    (native) => {
      /*
       * 5 万行的逐个对象回传会让 napi 边界成为瓶颈；原生一次给 JSON，
       * V8 的 JSON.parse 在这种形状上比 10 万次字符串编组更快。
       */
      return JSON.parse(native.lineDiffJson(oldText, newText)) as DiffLine[]
    },
    () => jsLineDiff(oldText, newText)
  )
}

/* ------------------------------ text search --------------------------- */

export interface SearchHits {
  positions: Uint32Array
  truncated: boolean
}

export function searchLiteral(
  text: string,
  query: string,
  caseSensitive: boolean,
  limit: number
): SearchHits {
  return withNative(
    (native) => native.searchLiteral(text, query, caseSensitive, limit),
    () => jsSearchLiteral(text, query, caseSensitive, limit)
  )
}

export function searchRegex(
  text: string,
  pattern: string,
  caseSensitive: boolean,
  limit: number
): SearchHits {
  /*
   * 原生已加载时绝不再回退 V8：Rust regex 拒绝 look-around / 超限模式，
   * 这是防 ReDoS 的边界；把异常吞掉转去 new RegExp 等于把风险重新放出来。
   */
  const native = getNative()
  if (native) return native.searchRegex(text, pattern, caseSensitive, limit)
  return jsSearchRegex(text, pattern, caseSensitive, limit)
}

export function matchRules(
  text: string,
  patterns: string[],
  caseSensitive = true,
  limitPerRule = 2000
): Uint32Array {
  return withNative(
    (native) => native.matchRules(text, patterns, caseSensitive, limitPerRule),
    () => jsMatchRules(text, patterns, caseSensitive, limitPerRule)
  )
}

export function jsSearchLiteral(
  text: string,
  query: string,
  caseSensitive: boolean,
  limit: number
): SearchHits {
  if (!query) return { positions: new Uint32Array(0), truncated: false }
  const haystack = caseSensitive ? text : text.toLowerCase()
  const needle = caseSensitive ? query : query.toLowerCase()
  const max = Math.max(0, Math.floor(limit))
  const out: number[] = []
  let count = 0
  let from = 0
  while (count <= max) {
    const found = haystack.indexOf(needle, from)
    if (found < 0) break
    count += 1
    if (count <= max) out.push(found, found + needle.length)
    from = found + Math.max(1, needle.length)
  }
  return { positions: Uint32Array.from(out), truncated: count > max }
}

function jsSearchRegex(
  text: string,
  pattern: string,
  caseSensitive: boolean,
  limit: number
): SearchHits {
  let regex: RegExp
  try {
    regex = new RegExp(pattern, caseSensitive ? 'g' : 'gi')
  } catch (err) {
    throw new Error(`正则表达式无效：${err instanceof Error ? err.message : String(err)}`)
  }
  const max = Math.max(0, Math.floor(limit))
  const out: number[] = []
  let count = 0
  for (const match of text.matchAll(regex)) {
    if (!match[0]) continue
    count += 1
    if (count > max) break
    const start = match.index ?? 0
    out.push(start, start + match[0].length)
  }
  return { positions: Uint32Array.from(out), truncated: count > max }
}

function jsMatchRules(
  text: string,
  patterns: string[],
  caseSensitive: boolean,
  limitPerRule: number
): Uint32Array {
  const pairs: Array<[number, number]> = []
  for (const pattern of patterns) {
    const hits = jsSearchLiteral(text, pattern, caseSensitive, limitPerRule)
    for (let i = 0; i + 1 < hits.positions.length; i += 2) {
      pairs.push([hits.positions[i], hits.positions[i + 1]])
    }
  }
  pairs.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const dedup: Array<[number, number]> = []
  for (const pair of pairs) {
    const last = dedup[dedup.length - 1]
    if (!last || last[0] !== pair[0] || last[1] !== pair[1]) dedup.push(pair)
  }
  return Uint32Array.from(dedup.flat())
}

/* ------------------------------ log index ----------------------------- */

export class JsLogIndex {
  private readonly buf: Buffer
  private readonly offsets: number[]

  constructor(buf: Buffer) {
    this.buf = buf
    this.offsets = [0]
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 10) this.offsets.push(i + 1)
    }
  }

  get lineCount(): number {
    return this.buf.length === 0 ? 0 : this.offsets.length
  }

  slice(startLine: number, endLine: number): string {
    if (this.buf.length === 0) return ''
    const lines = this.offsets.length
    const start = Math.min(Math.max(0, startLine), lines)
    const end = Math.max(start, Math.min(Math.max(0, endLine), lines))
    const from = this.offsets[start]
    const to = end >= lines ? this.buf.length : this.offsets[end]
    return this.buf.subarray(from, to).toString('utf8')
  }

  searchLiteral(query: string, caseSensitive: boolean, limit: number): NativeSearchHits {
    return jsSearchLiteral(this.buf.toString('utf8'), query, caseSensitive, limit)
  }

  searchRegex(pattern: string, caseSensitive: boolean, limit: number): NativeSearchHits {
    return jsSearchRegex(this.buf.toString('utf8'), pattern, caseSensitive, limit)
  }
}

export type LogIndexHandle = NativeLogIndex | JsLogIndex

export function createLogIndex(buf: Buffer): LogIndexHandle {
  const native = getNative()
  if (native) {
    try {
      return new native.LogIndex(buf)
    } catch {
      /* 回退 */
    }
  }
  return new JsLogIndex(buf)
}

/* --------------------------------- zip -------------------------------- */

export function zipEntryName(raw: string): string {
  return withNative(
    (native) => native.zipEntryName(raw),
    () => jsZipEntryName(raw)
  )
}

/**
 * 建 zip。
 *
 * 原生侧会因条目超限或压缩失败返回 Err，这里统一翻成 Buffer 之前先抛出 ——
 * 调用方（备份流程）在上层把异常转成用户可读失败，绝不让它变成进程级 panic。
 */
export function createZip(entries: ZipEntry[], now = new Date()): Buffer {
  /*
   * 条目上限在进原生之前就拦住：
   *   - 原生侧超限会返回 Err，而 withNative 的 catch 会把它吞掉再走 JS 回退，
   *     用户最终看到的是 Node 的 ERR_OUT_OF_RANGE（没有任何可读信息）；
   *   - 两处都校验一遍，原生缺失时行为也一致。
   */
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `备份文件数量 ${entries.length} 超过 ZIP 上限 ${MAX_ZIP_ENTRIES}，请分批备份`
    )
  }
  return withNative(
    (native) =>
      native.createZip(
        entries.map((entry) => ({ name: entry.name, data: entry.data })),
        now.getTime()
      ),
    () => jsCreateZip(entries, now)
  )
}

/* ----------------------------- local walk ----------------------------- */

export interface WalkSummary {
  files: number
  bytes: number
  links: number
  truncated: boolean
}

export async function walkSummary(root: string, limit: number): Promise<WalkSummary> {
  const native = getNative()
  if (native) {
    try {
      return await native.walkSummary(root, limit)
    } catch {
      /* 回退 */
    }
  }
  return jsWalkSummary(root, limit)
}

async function jsWalkSummary(root: string, limit: number): Promise<WalkSummary> {
  let files = 0
  let bytes = 0
  let links = 0
  const stack = [root]
  while (stack.length > 0) {
    const dir = stack.pop()
    if (!dir) break
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        links += 1
        continue
      }
      if (entry.isDirectory()) {
        stack.push(full)
        continue
      }
      if (!entry.isFile()) continue
      files += 1
      try {
        bytes += (await fs.stat(full)).size
      } catch {
        /* 单条失败静默跳过 */
      }
      if (limit > 0 && files >= limit) {
        return { files, bytes, links, truncated: true }
      }
    }
  }
  return { files, bytes, links, truncated: false }
}

/* ------------------------------ recorder ------------------------------ */

export function stripAnsiNative(text: string): string | null {
  const native = getNative()
  if (!native) return null
  try {
    return native.stripAnsi(text)
  } catch {
    return null
  }
}

export function formatTextLogNative(
  data: string,
  isInput: boolean,
  withTimestamp: boolean,
  atLineStart: boolean,
  clock: string
): { text: string; atLineStart: boolean } | null {
  const native = getNative()
  if (!native) return null
  try {
    const result = native.formatTextLog(data, isInput, withTimestamp, atLineStart, clock)
    return { text: result.text, atLineStart: result.atLineStart }
  } catch {
    return null
  }
}

/* ------------------------------ net scan ------------------------------ */

export function createNetScanTask(): NativeNetScanTask | null {
  const native = getNative()
  if (!native) return null
  try {
    return new native.NetScanTask()
  } catch {
    return null
  }
}

/* -------------------------------- serial ------------------------------- */

/** 原生不可用或旧版 .node 缺少串口接口时返回 null，让调用方回退 npm serialport。 */
export async function listSerialPortsNative(): Promise<SerialPortInfo[] | null> {
  const native = getNative()
  if (!native || typeof native.serialListPorts !== 'function') return null
  const ports: NativeSerialPortMeta[] = await native.serialListPorts()
  return ports.map((port) => ({
    path: port.path,
    manufacturer: port.manufacturer || undefined,
    serialNumber: port.serialNumber || undefined,
    pnpId: port.pnpId || undefined,
    locationId: port.locationId || undefined,
    productId: port.productId || undefined,
    vendorId: port.vendorId || undefined
  }))
}

/** Rust 核心不支持的参数（1.5 停止位、mark/space 校验）返回 null，由回退实现处理。 */
export function openSerialPortNative(
  config: SerialConfig,
  onEvent: (event: NativeSerialEvent) => void
): Promise<NativeSerialPortHandle> | null {
  const native = getNative()
  if (!native || typeof native.serialOpen !== 'function') return null
  if (config.stopBits === 1.5) return null
  if (config.parity === 'mark' || config.parity === 'space') return null
  return native.serialOpen(
    {
      path: config.path,
      baudRate: config.baudRate,
      dataBits: config.dataBits,
      stopBits: config.stopBits,
      parity: config.parity,
      flowControl: config.flowControl
    },
    onEvent
  )
}

export function createSerialWatcherNative(): NativeSerialWatcher | null {
  const native = getNative()
  if (!native || typeof native.NativeSerialWatcher !== 'function') return null
  try {
    return new native.NativeSerialWatcher()
  } catch {
    return null
  }
}

/** ZMODEM 只有 Rust 实现；原生缺失时返回 null，由调用方给出明确错误。 */
export function createZmodemSessionNative(): NativeZmodemSessionHandle | null {
  const native = getNative()
  if (!native || typeof native.NativeZmodemSession !== 'function') return null
  try {
    return new native.NativeZmodemSession()
  } catch {
    return null
  }
}

