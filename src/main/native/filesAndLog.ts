import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import {
  MAX_ZIP_ENTRIES,
  createZip as jsCreateZip,
  zipEntryName as jsZipEntryName,
  type ZipEntry
} from '../util/zip'
import { getNative } from './loader'
import { withNative } from './bridge'
import { jsSearchLiteral, jsSearchRegex } from './text'
import type { NativeLogIndex, NativeSearchHits } from './types'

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
