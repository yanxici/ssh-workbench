import { promises as fs } from 'node:fs'
import { getNative } from './loader'

/**
 * `.cast` 回放索引的统一入口。
 *
 * Rust 侧只记录行偏移与时间戳，正文留在磁盘；`PORTIX_NATIVE=0` 时这里
 * 用同一套分页语义的纯 JS 实现兜底，保证两种模式事件数、时间戳、内容一致。
 * 索引与分页都是异步的：打开 100MB 文件、解析几万行 JSON 不能堵主进程。
 */

export type CastKind = 'o' | 'i'

export interface CastMeta {
  version: number
  width: number
  height: number
  title?: string
  timestamp?: number
  events: number
  duration: number
  bytes: number
  badLines: number
  engine: 'rust' | 'js'
}

export interface CastEvent {
  index: number
  t: number
  kind: CastKind
  data: string
}

export interface CastChunk {
  events: CastEvent[]
  nextIndex: number
  total: number
  done: boolean
}

export interface CastIndexHandle {
  readonly engine: 'rust' | 'js'
  meta: () => CastMeta
  readRange: (start: number, count: number) => Promise<CastChunk>
  readWindow: (from: number, limit: number) => Promise<CastChunk>
  close: () => void
}

interface NativeCastHandle {
  meta: () => Omit<CastMeta, 'engine'>
  readRange: (start: number, count: number) => Promise<CastChunk>
  readWindow: (from: number, limit: number) => Promise<CastChunk>
  close: () => void
}

const MAX_PAGE_EVENTS = 10_000
const READ_CHUNK_BYTES = 1024 * 1024

class NativeCastIndex implements CastIndexHandle {
  readonly engine = 'rust' as const

  constructor(private readonly handle: NativeCastHandle) {}

  meta(): CastMeta {
    return { ...this.handle.meta(), engine: 'rust' }
  }

  readRange(start: number, count: number): Promise<CastChunk> {
    return this.handle.readRange(start, Math.min(count, MAX_PAGE_EVENTS))
  }

  readWindow(from: number, limit: number): Promise<CastChunk> {
    return this.handle.readWindow(from, Math.min(limit, MAX_PAGE_EVENTS))
  }

  close(): void {
    this.handle.close()
  }
}

/**
 * 纯 JS 回退。
 *
 * 为什么不用 `fs.readFile`：那样 100MB 文件会在主进程堆里多一份完整副本，
 * 正好是这次要消掉的成本。这里按 1MB 块流式扫描，只保留偏移/时间戳。
 */
export class JsCastIndex implements CastIndexHandle {
  readonly engine = 'js' as const

  private constructor(
    private readonly path: string,
    private readonly header: {
      version: number
      width: number
      height: number
      timestamp?: number
      title?: string
    },
    private readonly offsets: number[],
    private readonly times: number[],
    private readonly bytes: number,
    private readonly badLines: number,
    private readonly monotonic: boolean,
    private readonly duration: number
  ) {}

  static async open(path: string): Promise<JsCastIndex> {
    const handle = await fs.open(path, 'r')
    try {
      const stat = await handle.stat()
      const offsets: number[] = []
      const times: number[] = []
      let header: {
        version: number
        width: number
        height: number
        timestamp?: number
        title?: string
      } = { version: 2, width: 80, height: 24 }
      let headerRead = false
      let badLines = 0
      let monotonic = true
      let duration = 0
      let lastT = 0
      let carry = Buffer.alloc(0)
      let position = 0
      let lineStart = 0

      while (position < stat.size) {
        const want = Math.min(READ_CHUNK_BYTES, stat.size - position)
        const buf = Buffer.allocUnsafe(want)
        const { bytesRead } = await handle.read(buf, 0, want, position)
        if (bytesRead === 0) break
        position += bytesRead
        const combined = carry.length > 0 ? Buffer.concat([carry, buf.subarray(0, bytesRead)]) : buf.subarray(0, bytesRead)
        let from = 0
        for (;;) {
          const newline = combined.indexOf(10, from)
          if (newline === -1) break
          const line = combined.subarray(from, newline + 1)
          const consumed = lineStart + from
          if (!headerRead) {
            headerRead = true
            header = parseHeader(line)
          } else if (!isBlank(line)) {
            const parsed = parseEvent(line)
            if (parsed) {
              if (parsed.t < lastT) monotonic = false
              lastT = parsed.t
              if (parsed.t > duration) duration = parsed.t
              offsets.push(consumed)
              times.push(parsed.t)
            } else {
              badLines += 1
            }
          }
          from = newline + 1
        }
        lineStart += from
        carry = combined.subarray(from)
        // 大文件解析是纯 CPU：每块让出一次事件循环，避免主进程 UI 假死。
        await new Promise<void>((resolve) => setImmediate(resolve))
      }

      if (carry.length > 0) {
        if (!headerRead) header = parseHeader(carry)
        else if (!isBlank(carry)) {
          const parsed = parseEvent(carry)
          if (parsed) {
            if (parsed.t < lastT) monotonic = false
            if (parsed.t > duration) duration = parsed.t
            offsets.push(lineStart)
            times.push(parsed.t)
          } else {
            badLines += 1
          }
        }
      }

      return new JsCastIndex(
        path,
        header,
        offsets,
        times,
        stat.size,
        badLines,
        monotonic,
        duration
      )
    } finally {
      await handle.close()
    }
  }

  meta(): CastMeta {
    return {
      ...this.header,
      events: this.offsets.length,
      duration: this.duration,
      bytes: this.bytes,
      badLines: this.badLines,
      engine: 'js'
    }
  }

  async readRange(start: number, count: number): Promise<CastChunk> {
    const total = this.offsets.length
    const from = Math.max(0, Math.min(Math.floor(start), total))
    if (from >= total || count <= 0) {
      return { events: [], nextIndex: from, total, done: from >= total }
    }
    const take = Math.min(Math.floor(count), MAX_PAGE_EVENTS, total - from)
    const end = from + take
    return this.readSlice(from, end)
  }

  async readWindow(from: number, limit: number): Promise<CastChunk> {
    const total = this.offsets.length
    if (total === 0 || limit <= 0) {
      return { events: [], nextIndex: 0, total, done: true }
    }
    const at = Number.isFinite(from) ? from : 0
    let start: number
    if (this.monotonic) {
      let lo = 0
      let hi = total
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (this.times[mid] < at) lo = mid + 1
        else hi = mid
      }
      start = lo
    } else {
      start = this.times.findIndex((t) => t >= at)
      if (start < 0) start = total
    }
    return this.readRange(start, limit)
  }

  close(): void {
    /* 无持久句柄；分页每次自行打开/关闭文件 */
  }

  private async readSlice(start: number, end: number): Promise<CastChunk> {
    const total = this.offsets.length
    const fromOffset = this.offsets[start]
    const toOffset = end >= total ? this.bytes : this.offsets[end]
    const length = Math.max(0, toOffset - fromOffset)
    const handle = await fs.open(this.path, 'r')
    try {
      const buf = Buffer.allocUnsafe(length)
      const { bytesRead } = await handle.read(buf, 0, length, fromOffset)
      const events: CastEvent[] = []
      let from = 0
      const chunk = buf.subarray(0, bytesRead)
      for (;;) {
        const newline = chunk.indexOf(10, from)
        if (newline === -1) break
        const parsed = parseEvent(chunk.subarray(from, newline + 1))
        if (parsed) {
          events.push({
            index: start + events.length,
            t: parsed.t,
            kind: parsed.kind,
            data: parsed.data
          })
        }
        from = newline + 1
      }
      // 最后一条事件可能没有结尾换行（录制器正常会写，但截断文件常见）
      if (from < bytesRead) {
        const parsed = parseEvent(chunk.subarray(from, bytesRead))
        if (parsed) {
          events.push({
            index: start + events.length,
            t: parsed.t,
            kind: parsed.kind,
            data: parsed.data
          })
        }
      }
      return { events, nextIndex: end, total, done: end >= total }
    } finally {
      await handle.close()
    }
  }
}

function isBlank(line: Buffer): boolean {
  for (const byte of line) {
    if (!isAsciiWhitespace(byte)) return false
  }
  return true
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || (byte >= 0x09 && byte <= 0x0d)
}

function parseHeader(line: Buffer): {
  version: number
  width: number
  height: number
  timestamp?: number
  title?: string
} {
  try {
    const value = JSON.parse(line.toString('utf8').trim()) as Record<string, unknown>
    const num = (key: string, fallback: number): number =>
      typeof value[key] === 'number' && Number.isFinite(value[key]) ? value[key] : fallback
    return {
      version: num('version', 2),
      width: num('width', 80),
      height: num('height', 24),
      timestamp: typeof value.timestamp === 'number' ? value.timestamp : undefined,
      title: typeof value.title === 'string' ? value.title : undefined
    }
  } catch {
    return { version: 2, width: 80, height: 24, timestamp: undefined, title: undefined }
  }
}

function parseEvent(line: Buffer): { t: number; kind: CastKind; data: string } | null {
  try {
    const row = JSON.parse(line.toString('utf8').trim()) as unknown
    if (!Array.isArray(row) || row.length < 3) return null
    if (typeof row[0] !== 'number' || !Number.isFinite(row[0])) return null
    if (typeof row[1] !== 'string' || row[1].length === 0) return null
    if (typeof row[2] !== 'string') return null
    return { t: row[0], kind: row[1] === 'i' ? 'i' : 'o', data: row[2] }
  } catch {
    return null
  }
}

/** 原生可用时返回 Rust 句柄，否则流式 JS 索引；两者分页语义一致。 */
export async function openCastIndex(path: string): Promise<CastIndexHandle> {
  const native = getNative()
  if (native && typeof (native as { openCastIndex?: unknown }).openCastIndex === 'function') {
    try {
      const handle = await (
        native as unknown as { openCastIndex: (p: string) => Promise<NativeCastHandle> }
      ).openCastIndex(path)
      return new NativeCastIndex(handle)
    } catch {
      /* 旧版 .node 或运行时错误继续走 JS */
    }
  }
  return JsCastIndex.open(path)
}
