import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { RuntimeLogSnapshot } from '@shared/types'
import { dataDir } from './jsonStore'
import { redactSecrets } from './redact'

/**
 * 有界脱敏本地运行日志（`runtime.log` / `runtime.prev.log`）。
 *
 * - 零遥测、零外部依赖，仅落盘在数据目录；
 * - 单文件上限 512 KB，双文件合计上限 1 MB；
 * - 连续相同日志在内存折叠，变化或退出刷盘时写出 `(repeated xN)`；
 * - 轮转时先尝试 `rename(runtime.log -> runtime.prev.log)`，若被杀软/DLP 拦截则降级原地截断；
 *   若重命名与原地截断双双失败，**显式抛出错误绝不静默吞错**。
 */

export const RUNTIME_LOG_FILE = 'runtime.log'
export const RUNTIME_PREV_LOG_FILE = 'runtime.prev.log'
export const MAX_RUNTIME_LOG_BYTES = 512 * 1024
const MIN_RUNTIME_LOG_BYTES = 128

export type RuntimeLogLevel = 'error' | 'warn' | 'info'

export interface RuntimeLogFsOps {
  mkdir: (dir: string) => Promise<void>
  statSize: (file: string) => Promise<number>
  unlink: (file: string) => Promise<void>
  rename: (from: string, to: string) => Promise<void>
  truncate: (file: string) => Promise<void>
  append: (file: string, data: Buffer) => Promise<void>
  readFile: (file: string) => Promise<Buffer | null>
}

const DEFAULT_FS_OPS: RuntimeLogFsOps = {
  mkdir: async (dir) => {
    await fs.mkdir(dir, { recursive: true })
  },
  statSize: async (file) => {
    try {
      const st = await fs.stat(file)
      return st.size
    } catch {
      return 0
    }
  },
  unlink: async (file) => {
    await fs.rm(file, { force: true })
  },
  rename: async (from, to) => {
    await fs.rename(from, to)
  },
  truncate: async (file) => {
    const fh = await fs.open(file, 'w')
    await fh.close()
  },
  append: async (file, data) => {
    await fs.appendFile(file, data)
  },
  readFile: async (file) => {
    try {
      return await fs.readFile(file)
    } catch {
      return null
    }
  }
}

interface DedupState {
  level: RuntimeLogLevel
  source: string
  message: string
  atMs: number
  repeats: number
}

function sanitizeSingleLine(raw: string): string {
  return raw.replace(/\r\n/g, ' | ').replace(/[\r\n]/g, ' | ')
}

function formatHms(atMs: number): string {
  const d = new Date(atMs)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

function formatLine(
  level: RuntimeLogLevel,
  source: string,
  message: string,
  atMs: number,
  repeatCount?: number
): string {
  const tag = level.toUpperCase()
  const stamp = formatHms(atMs)
  if (repeatCount && repeatCount > 0) {
    return `[${stamp}] ${tag} [${source}] (repeated x${repeatCount}) ${message}\n`
  }
  return `[${stamp}] ${tag} [${source}] ${message}\n`
}

function truncateLineUtf8(line: string, maxBytes: number): Buffer {
  const full = Buffer.from(line, 'utf-8')
  if (full.length <= maxBytes) return full
  const suffix = Buffer.from('…\n', 'utf-8')
  const budget = Math.max(0, maxBytes - suffix.length)
  // 退回到合法 UTF-8 字符起点（非 10xxxxxx 续字节）
  let end = budget
  while (end > 0 && (full[end] & 0xc0) === 0x80) end -= 1
  return Buffer.concat([full.subarray(0, end), suffix])
}

export class RuntimeLogWriter {
  readonly maxBytes: number
  private readonly fsOps: RuntimeLogFsOps
  private last: DedupState | null = null
  private currentSize: number | null = null
  private chain: Promise<void> = Promise.resolve()

  constructor(
    readonly dir: string,
    maxBytes: number = MAX_RUNTIME_LOG_BYTES,
    fsOps: Partial<RuntimeLogFsOps> = {}
  ) {
    this.maxBytes = Math.max(MIN_RUNTIME_LOG_BYTES, Math.floor(maxBytes))
    this.fsOps = { ...DEFAULT_FS_OPS, ...fsOps }
  }

  activePath(): string {
    return join(this.dir, RUNTIME_LOG_FILE)
  }

  prevPath(): string {
    return join(this.dir, RUNTIME_PREV_LOG_FILE)
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const step = this.chain.then(fn)
    this.chain = step.then(
      () => undefined,
      () => undefined
    )
    return step
  }

  /** 记录一条运行日志（自动脱敏 + 折叠连续重复行 + 有界轮转） */
  record(
    level: RuntimeLogLevel,
    source: string,
    message: string,
    atMs: number = Date.now()
  ): Promise<void> {
    return this.enqueue(async () => {
      const cleanSource = sanitizeSingleLine(source.trim()) || 'app'
      const cleanMessage = sanitizeSingleLine(redactSecrets(message.trim()))
      if (!cleanMessage) return

      if (
        this.last &&
        this.last.level === level &&
        this.last.source === cleanSource &&
        this.last.message === cleanMessage
      ) {
        this.last.atMs = atMs
        this.last.repeats += 1
        return
      }

      await this.flushRepeatsUnlocked()
      const line = formatLine(level, cleanSource, cleanMessage, atMs)
      await this.appendBoundedUnlocked(line)
      this.last = { level, source: cleanSource, message: cleanMessage, atMs, repeats: 0 }
    })
  }

  /** 刷出尾部折叠计数（退出或读取前调用） */
  flush(): Promise<void> {
    return this.enqueue(() => this.flushRepeatsUnlocked())
  }

  private async flushRepeatsUnlocked(): Promise<void> {
    if (!this.last || this.last.repeats === 0) return
    const count = this.last.repeats
    this.last.repeats = 0
    const line = formatLine(
      this.last.level,
      this.last.source,
      this.last.message,
      this.last.atMs,
      count
    )
    await this.appendBoundedUnlocked(line)
  }

  private async appendBoundedUnlocked(line: string): Promise<void> {
    await this.fsOps.mkdir(this.dir)
    const active = this.activePath()
    const prev = this.prevPath()
    const payload = truncateLineUtf8(line, this.maxBytes)

    const size =
      this.currentSize !== null ? this.currentSize : await this.fsOps.statSize(active)

    if (size > 0 && size + payload.length > this.maxBytes) {
      await this.fsOps.unlink(prev).catch(() => undefined)
      try {
        await this.fsOps.rename(active, prev)
      } catch (renameErr) {
        try {
          await this.fsOps.truncate(active)
        } catch (truncErr) {
          this.currentSize = null
          const rMsg = renameErr instanceof Error ? renameErr.message : String(renameErr)
          const tMsg = truncErr instanceof Error ? truncErr.message : String(truncErr)
          throw new Error(`运行日志轮转失败（rename: ${rMsg}; truncate: ${tMsg}）`)
        }
      }
      this.currentSize = 0
    }

    const baseSize = this.currentSize ?? size
    await this.fsOps.append(active, payload)
    this.currentSize = baseSize + payload.length
  }

  /** 读取运行日志（合并 prev + active，超 maxTailBytes 时仅保留尾部以便 UI 渲染） */
  readSnapshot(maxTailBytes: number = 128 * 1024): Promise<RuntimeLogSnapshot> {
    return this.enqueue(async () => {
      await this.flushRepeatsUnlocked()
      const [prevBuf, activeBuf] = await Promise.all([
        this.fsOps.readFile(this.prevPath()),
        this.fsOps.readFile(this.activePath())
      ])
      const prevBytes = prevBuf?.length ?? 0
      const activeBytes = activeBuf?.length ?? 0
      const parts: Buffer[] = []
      if (prevBuf && prevBuf.length > 0) parts.push(prevBuf)
      if (activeBuf && activeBuf.length > 0) parts.push(activeBuf)
      const combined = parts.length > 0 ? Buffer.concat(parts) : Buffer.alloc(0)
      let truncated = false
      let slice = combined
      if (combined.length > maxTailBytes) {
        truncated = true
        let start = combined.length - maxTailBytes
        // 对齐到下一个换行符，避免半截行或半截 UTF-8 字节
        const nl = combined.indexOf(0x0a, start)
        if (nl >= 0 && nl + 1 < combined.length) start = nl + 1
        slice = combined.subarray(start)
      }
      return {
        content: slice.toString('utf-8'),
        activeBytes,
        prevBytes,
        maxBytes: this.maxBytes,
        truncated
      }
    })
  }

  /** 读取原始双文件文本（供一键诊断包打包 runtime.log / runtime.prev.log） */
  readRawFiles(): Promise<{ active?: string; prev?: string }> {
    return this.enqueue(async () => {
      await this.flushRepeatsUnlocked()
      const [activeBuf, prevBuf] = await Promise.all([
        this.fsOps.readFile(this.activePath()),
        this.fsOps.readFile(this.prevPath())
      ])
      return {
        active: activeBuf && activeBuf.length > 0 ? activeBuf.toString('utf-8') : undefined,
        prev: prevBuf && prevBuf.length > 0 ? prevBuf.toString('utf-8') : undefined
      }
    })
  }

  /** 清空 runtime.log 与 runtime.prev.log */
  clear(): Promise<void> {
    return this.enqueue(async () => {
      this.last = null
      this.currentSize = 0
      await Promise.all([
        this.fsOps.unlink(this.activePath()).catch(() => undefined),
        this.fsOps.unlink(this.prevPath()).catch(() => undefined)
      ])
    })
  }
}

let defaultWriter: RuntimeLogWriter | null = null

function getDefaultWriter(): RuntimeLogWriter {
  if (!defaultWriter) {
    defaultWriter = new RuntimeLogWriter(dataDir(), MAX_RUNTIME_LOG_BYTES)
  }
  return defaultWriter
}

/** 写入进程级运行日志（发生轮转双失败等错误时会显式上抛给调用方处理） */
export function recordRuntimeLog(
  level: RuntimeLogLevel,
  source: string,
  message: string,
  atMs?: number
): Promise<void> {
  return getDefaultWriter().record(level, source, message, atMs)
}

export function flushRuntimeLog(): Promise<void> {
  if (!defaultWriter) return Promise.resolve()
  return defaultWriter.flush()
}

export function readRuntimeLogSnapshot(maxTailBytes?: number): Promise<RuntimeLogSnapshot> {
  return getDefaultWriter().readSnapshot(maxTailBytes)
}

export function readRuntimeLogFiles(): Promise<{ active?: string; prev?: string }> {
  return getDefaultWriter().readRawFiles()
}

export function clearRuntimeLog(): Promise<void> {
  return getDefaultWriter().clear()
}
