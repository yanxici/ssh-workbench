import type { DiffLine, TextEncoding } from '@shared/types'
import { lineDiff as jsLineDiff } from '../util/lineDiff'
import {
  createStreamDecoder as jsCreateStreamDecoder,
  decodeStreamStart as jsDecodeStreamStart,
  detectTextEncoding as jsDetectTextEncoding,
  encodeText as jsEncodeText,
  type StreamTextDecoder
} from '../ssh/textEncoding'
import { getNative } from './loader'
import { experimentalNative, withExperimentalNative, withNative } from './bridge'
import type { NativeGbPendingResult } from './types'

export function gbPendingBytesNative(bytes: Buffer, begin: number): NativeGbPendingResult | null {
  return withNative(
    (native) =>
      typeof native.gbPendingBytes === 'function' ? native.gbPendingBytes(bytes, begin) : null,
    () => null
  )
}

export function gbPendingBlockNative(states: Buffer, block: Buffer): NativeGbPendingResult | null {
  return withNative(
    (native) =>
      typeof native.gbPendingBlock === 'function' ? native.gbPendingBlock(states, block) : null,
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

export function jsSearchRegex(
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
