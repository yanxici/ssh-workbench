import type { TextEncoding } from '@shared/types'
import { loadIconv } from '../util/iconvLoader'

/**
 * 文本编码探测与编解码（纯 JS 实现）。
 *
 * 单独抽出来是为了让 `native/index.ts` 可以把它作为等价回退，
 * 而不用反过来 import sftpManager。判定顺序与历史实现保持一致。
 */

export interface StreamTextDecoder {
  write: (buf: Buffer) => string
  end: () => string
}

export function detectTextEncoding(buf: Buffer): { content: string; encoding: TextEncoding } {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { content: buf.subarray(3).toString('utf-8'), encoding: 'utf-8' }
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { content: buf.subarray(2).toString('utf-16le'), encoding: 'utf-16le' }
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    /*
     * Node 没有 utf-16be，用字节交换绕过去。
     * 截断的文件（奇数个字节）会让 swap16() 抛 RangeError，直接崩在打开文件上；
     * 丢掉最后那个孤立字节，把剩下的照常显示出来。
     */
    const pairs = buf.length >= 3 ? buf.subarray(2, 2 + ((buf.length - 2) & ~1)) : Buffer.alloc(0)
    const swapped = Buffer.from(pairs)
    swapped.swap16()
    return { content: swapped.toString('utf-16le'), encoding: 'utf-16be' }
  }
  try {
    // fatal 模式：遇到非法序列直接抛，不会静默替换成 U+FFFD
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buf)
    return { content, encoding: 'utf-8' }
  } catch {
    /* 不是合法 UTF-8，继续往下猜 */
  }
  // GB18030 是 GBK/GB2312 的超集，中文 Windows 上的配置文件基本都是它
  try {
    const content = loadIconv().decode(buf, 'gb18030')
    // 解出来还带替换字符说明也不是 GB18030，别硬认
    if (!content.includes('�')) return { content, encoding: 'gb18030' }
  } catch {
    /* 走兜底 */
  }
  return { content: buf.toString('utf-8'), encoding: 'utf-8' }
}

export function createStreamDecoder(encoding: TextEncoding): StreamTextDecoder {
  if (encoding === 'gb18030') {
    const decoder = loadIconv().getDecoder('gb18030')
    return {
      write: (buf) => decoder.write(buf) ?? '',
      end: () => decoder.end() ?? ''
    }
  }
  const decoder = new TextDecoder(encoding)
  return {
    write: (buf) => decoder.decode(buf, { stream: true }),
    end: () => decoder.decode()
  }
}

/**
 * 首包决定整条流的编码。
 *
 * 和整文件 detectTextEncoding 的区别：不能等全部字节到齐才解码。
 * BOM 最确定；无 BOM 时先用 fatal UTF-8 校验首包（允许尾部不完整序列），
 * 失败再看 GB18030 解码是否产生替换字符。
 */
export function decodeStreamStart(first: Buffer): {
  encoding: TextEncoding
  decoder: StreamTextDecoder
  content: string
} {
  let encoding: TextEncoding
  let body = first
  if (first.length >= 3 && first[0] === 0xef && first[1] === 0xbb && first[2] === 0xbf) {
    encoding = 'utf-8'
    body = first.subarray(3)
  } else if (first.length >= 2 && first[0] === 0xff && first[1] === 0xfe) {
    encoding = 'utf-16le'
    body = first.subarray(2)
  } else if (first.length >= 2 && first[0] === 0xfe && first[1] === 0xff) {
    encoding = 'utf-16be'
    body = first.subarray(2)
  } else {
    if (first.includes(0)) {
      throw new Error('该文件看起来是二进制文件，无法以文本方式编辑')
    }
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(first, { stream: true })
      encoding = 'utf-8'
    } catch {
      let gbk = false
      try {
        // 流式 decoder 会把不完整的多字节尾巴留在内部，不会误报 U+FFFD
        const probe = loadIconv().getDecoder('gb18030').write(first)
        gbk = !probe.includes('�')
      } catch {
        gbk = false
      }
      encoding = gbk ? 'gb18030' : 'utf-8'
    }
  }
  const decoder = createStreamDecoder(encoding)
  return { encoding, decoder, content: decoder.write(body) }
}

/**
 * 按编码把文本编回字节（写回远程文件时用，必须与读入时一致）。
 *
 * UTF-16 必须把 detectTextEncoding 剥掉的 BOM 补回去：
 * 第一，没有 BOM 时 detect 会把它当成含 NUL 的二进制而拒绝打开；
 * 第二，Windows 记事本/PowerShell 5 缺 BOM 会按 ANSI 解释，中文全变乱码。
 */
export function encodeText(content: string, encoding: TextEncoding): Buffer {
  if (encoding === 'utf-8') return Buffer.from(content, 'utf-8')
  if (encoding === 'utf-16le') return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(content, 'utf16le')])
  if (encoding === 'utf-16be') {
    const buf = Buffer.from(content, 'utf16le')
    buf.swap16()
    return Buffer.concat([Buffer.from([0xfe, 0xff]), buf])
  }
  return loadIconv().encode(content, 'gb18030')
}

