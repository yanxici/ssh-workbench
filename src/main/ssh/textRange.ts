import { isUtf8 } from 'node:buffer'
import type { RemoteText } from '@shared/types'
import { detectTextEncoding, gbPendingBlockNative, gbPendingBytesNative } from '../native'
import { loadIconv } from '../util/iconvLoader'

type ReadBytes = (offset: number, length: number) => Promise<Buffer>

const PROBE = 4096
const MAX_RANGE = 8 * 1024 * 1024

/**
 * 复用的四状态暂存：gbPendingBytes 会按 256KB 分块反复调原生，
 * 每块都 Buffer.from([a,b,c,d]) 是白白多一次分配。原生绑定是同步调用、
 * 进入即拷走，调用点与 await 之间没有其它代码，复用这块内存不会串味。
 */
const STATE_SCRATCH = Buffer.allocUnsafe(4)

function storeStates(states: number[]): Buffer {
  STATE_SCRATCH[0] = states[0]
  STATE_SCRATCH[1] = states[1]
  STATE_SCRATCH[2] = states[2]
  STATE_SCRATCH[3] = states[3]
  return STATE_SCRATCH
}

function validUtf8Sample(bytes: Buffer, offset: number, eof: boolean): boolean {
  if (isUtf8(bytes)) return true
  let begin = 0
  while (offset > 0 && begin < 3 && (bytes[begin] & 0xc0) === 0x80) begin++
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(begin), { stream: !eof })
    return true
  } catch {
    return false
  }
}

export function nextGbState(pending: number, byte: number): number {
  const high = byte >= 0x81 && byte <= 0xfe
  const digit = byte >= 0x30 && byte <= 0x39
  switch (pending) {
    case 0: return high ? 1 : byte <= 0x80 ? 0 : -1
    case 1: return digit ? 2 : byte >= 0x40 && byte <= 0xfe && byte !== 0x7f ? 0 : -1
    case 2: return high ? 3 : -1
    default: return digit ? 0 : -1
  }
}

/**
 * GB18030 的高位字节既可能是首字节也可能是尾字节，单看前 3 字节无法对齐。
 * 从页首向左推算：假设一个位置处于四种可能状态之一，分别会在页首留下多少个待解码字节。
 * 四种结果相同（通常遇到空格/换行即可）便已同步，否则分块回溯。到文件头时只可能从字符边界开始。
 */
export async function gbPendingBytes(bytes: Buffer, begin: number, base: number, read: ReadBytes): Promise<number> {
  let states = [0, 1, 2, 3]
  let previous = [0, 0, 0, 0]
  let block = bytes.subarray(0, begin)
  let triedSuffix = false
  let first = true
  for (;;) {
    const nativeRes = first
      ? gbPendingBytesNative(bytes, begin)
      : gbPendingBlockNative(storeStates(states), block)
    first = false
    if (nativeRes) {
      states = [...nativeRes.states]
      if (nativeRes.pending != null) return nativeRes.pending
    } else {
      for (let index = block.length - 1; index >= 0; index--) {
        for (let pending = 0; pending < 4; pending++) {
          previous[pending] = states[Math.max(0, nextGbState(pending, block[index]))]
        }
        const swap = states
        states = previous
        previous = swap
        if (states[0] === states[1] && states[0] === states[2] && states[0] === states[3]) return states[0]
      }
    }
    if (base === 0) return states[0]
    if (!triedSuffix) {
      triedSuffix = true
      const candidates = [...new Set(states)].filter((pending) => {
        let state = pending
        for (let index = begin; index < bytes.length; index++) {
          state = nextGbState(state, bytes[index])
          if (state < 0) return false
        }
        return true
      })
      if (candidates.length === 1) return candidates[0]
    }
    const count = Math.min(base, 256 * 1024)
    base -= count
    block = await read(base, count)
    if (block.length !== count) throw new Error('读取期间远端文件已改变')
  }
}

export async function readTextRange(
  stat: { size: number; mtime: number }, offset: number, length: number, read: ReadBytes
): Promise<RemoteText & { offset: number; size: number; mtime: number }> {
  const { size, mtime } = stat
  const start = Math.max(0, Math.min(size, Math.floor(offset)))
  const want = Math.max(0, Math.min(Math.floor(length), MAX_RANGE, size - start))
  const meta = { offset: start, size, mtime }
  if (!want) return { ...meta, encoding: 'utf-8', content: '' }
  if (want === size) return { ...meta, ...detectTextEncoding(await read(0, size)) }

  // 邻近文件头时合并请求；其余随机读取并行取文件头和窗口，避免额外一次网络往返。
  const base = start <= 2 * PROBE ? 0 : Math.floor((start - PROBE) / 2) * 2
  const end = Math.min(size, Math.max(base === 0 ? PROBE : 0, start + want + 3))
  const [bytes, separateHead] = await Promise.all([
    read(base, end - base), base ? read(0, PROBE) : undefined
  ])
  const head = separateHead ?? bytes.subarray(0, PROBE)
  const eof = start + want >= Math.min(size, base + bytes.length)
  const begin = Math.min(start - base, bytes.length)
  const limit = Math.min(begin + want, bytes.length)
  if (begin === limit) return { ...meta, encoding: 'utf-8', content: '' }

  const bom = (head[0] << 8) | head[1]
  const utf16 = bom === 0xfffe ? 'utf-16le' : bom === 0xfeff ? 'utf-16be' : undefined
  const utf8Bom = bom === 0xefbb && head[2] === 0xbf
  const sampleAtEof = bytes.length < end - base || base + bytes.length === size
  const tryGb = !utf16 && !utf8Bom && (
    !validUtf8Sample(bytes, base, sampleAtEof) ||
    (base > 0 && !validUtf8Sample(head, 0, false) &&
      !loadIconv().getDecoder('gb18030').write(head).includes('\ufffd'))
  )
  if (tryGb) {
    const pending = await gbPendingBytes(bytes, begin, base, read)
    const decoder = loadIconv().getDecoder('gb18030')
    decoder.write(bytes.subarray(begin - pending, begin))
    const content = decoder.write(bytes.subarray(begin, limit))
    if (!content.includes('\ufffd')) {
      return { ...meta, encoding: 'gb18030', content: content + (eof ? decoder.end() ?? '' : '') }
    }
  }

  const encoding = utf16 ?? 'utf-8'
  const decoder = new TextDecoder(encoding, { ignoreBOM: true })
  const skip = base === 0 ? (utf16 ? 2 : utf8Bom ? 3 : 0) : 0
  decoder.decode(bytes.subarray(skip, begin), { stream: true })
  const last = utf16 && eof ? limit - (limit % 2) : limit
  const content = decoder.decode(bytes.subarray(Math.max(skip, begin), last), { stream: !eof })
  return { ...meta, content, encoding }
}
