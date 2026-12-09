import type { SerialCharset, SerialNewline } from '@shared/types'

export interface IconvDecoderLike {
  write(buf: Buffer): string
  end(): string | undefined
}

export interface IconvModuleLike {
  encode(str: string, encoding: string): Buffer
  getDecoder(encoding: string): IconvDecoderLike | undefined
}

/** 换行符映射表：终端里按回车发出的是 CR，落到底层要换成设备认的那一个 */
const NEWLINE_SEQ: Record<SerialNewline, string> = {
  cr: '\r',
  lf: '\n',
  crlf: '\r\n'
}

/**
 * 把终端发来的换行统一成配置的那一种。
 *
 * 为什么必须统一：xterm 的回车是 `\r`，命令面板发出的命令末尾可能是 `\n`，
 * 两者落到同一个串口上。如果只对其中一种做替换，同一条连接上的行为就会
 * 随输入来源而变 —— 用户会看到「手敲能跑、点按钮跑两遍」这种诡异现象。
 */
export function applyNewline(data: string, newline: SerialNewline): string {
  const seq = NEWLINE_SEQ[newline]
  // 先并掉 CRLF 再逐个替换，避免 \r\n 被替换成两段
  return data.replace(/\r\n|\r|\n/g, seq)
}

/**
 * 入站换行归一：设备只发了 LF 时补一个 CR。
 *
 * 为什么必须补：xterm 里「换行」是两个动作 —— LF 把光标下移一行、CR 把光标
 * 拉到行首。设备只发 LF 时只有前者发生，屏幕上就是阶梯状一路右移的行。
 * Linux 设备本该由 tty 的 ONLCR 把 \n 翻成 \r\n 再吐出来，但 busybox 的
 * 精简 shell、不少裸机固件的日志输出、以及把输出重定向到串口的场景都会
 * 直接 write("\n")，现场就会看到这个错位。
 *
 * 为什么放在传输层而不是渲染层开 xterm 的 convertEol：convertEol 是终端实例
 * 级的开关，SSH 会话也会跟着被改写；而 SSH 对端发的本来就是完整 CRLF，
 * 多余的改写一旦碰上「上游已经补过 CR」的情况就会变成 \r\r\n。放在串口
 * 传输层，经过它的只有串口数据。
 *
 * 为什么看 config.newline 也没用：那个字段描述的是「我们发出去用什么」，
 * 与设备回什么无关 —— 设备回什么由它自己的 tty 设置决定，不是我们能配的。
 *
 * lastWasCR 是跨帧状态：串口按块到达，上一块末尾是 \r、下一块开头是 \n 时
 * 那是一个完整的 CRLF。若单看当前块，会用「前面不是 \r」的假设把它补成
 * \r\r\n，屏幕上反而多出一个空行。
 */
export function normalizeInboundNewlines(
  text: string,
  lastWasCR: boolean
): { text: string; lastWasCR: boolean } {
  if (text.indexOf('\n') === -1) {
    // 一个 LF 都没有就不必改写，但仍要记住末尾是不是 CR：下一帧开头的 LF 要和它配对
    return {
      text,
      lastWasCR: text.length > 0 ? text[text.length - 1] === '\r' : lastWasCR
    }
  }
  let out = ''
  let from = 0
  let prevWasCR = lastWasCR
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '\n') {
      if (!prevWasCR) {
        // 裸 LF：补 CR 后整段落下（含本行之前的原文）
        out += text.slice(from, i) + '\r\n'
        from = i + 1
      }
      // 已经是 CRLF 时什么都不做，等结尾的 slice(from) 把它原样带出去
      prevWasCR = false
      continue
    }
    prevWasCR = ch === '\r'
  }
  out += text.slice(from)
  return { text: out, lastWasCR: prevWasCR }
}

/**
 * 从字符串里切出下一个发送单元。
 *
 * 逐字符节流不能按 UTF-16 code unit 切：一个汉字占两个 code unit，
 * 拆开发出去就是两个残字节，设备侧收到的不是那个字符。这里用
 * codePointAt 取完整码点 —— 对 BMP 之外的字符（emoji、部分符号）
 * 也只会切出一个完整的 4 字节 UTF-8 序列。
 */
export function nextUnit(text: string, offset: number): { head: string; size: number } {
  const code = text.codePointAt(offset)
  // offset 越界时返回空串，调用方的「已发完」判断会立刻收敛
  if (code === undefined) return { head: '', size: 1 }
  const size = code > 0xffff ? 2 : 1
  return { head: text.slice(offset, offset + size), size }
}

/**
 * 判断某个下标处的字符是不是行尾。
 *
 * CRLF 里的 \r\n 只算一次行尾：两个都算的话，配置成 CRLF 换行的连接
 * 每行会被停两次，用户按 200ms 调出来的节奏变成 400ms。
 */
export function isLineBreakAt(text: string, index: number): boolean {
  const ch = text[index]
  if (ch === '\n') return true
  if (ch === '\r') return text[index + 1] !== '\n'
  return false
}

/**
 * 造发送编码器。
 *
 * 旧实现把 JS 字符串直接交给 port.write，serialport 一律按 UTF-8 编码 ——
 * 现场大量设备是 GBK/GB18030，发中文过去就是乱码，设备侧日志也跟着坏。
 * 必须与入站解码用同一个 charset，收发才是对称的。
 */
export function makeEncoder(
  charset: SerialCharset,
  getIconv: () => IconvModuleLike
): (text: string) => Buffer | string {
  // UTF-8 直接交给驱动：Node 内部就是 UTF-8，多一次 Buffer.from 纯属浪费
  if (charset === 'utf-8') return (text) => text
  return (text) => getIconv().encode(text, charset)
}

export interface StreamDecoder {
  /** 喂一段字节，返回能确定的字符（尾部半个码点留在解码器里） */
  decode(buf: Buffer): string
  /** 收尾：把留在解码器里的残字节吐出来（不完整的字节换成 U+FFFD） */
  flush(): string
}

/** 取流式解码器；iconv-lite 对未知编码返回 undefined，此处兜底 UTF-8 */
export function makeDecoder(
  charset: SerialCharset,
  getIconv: () => IconvModuleLike
): StreamDecoder {
  if (charset === 'utf-8') {
    // UTF-8 也要流式：多字节字符同样会被分片切断
    const dec = new TextDecoder('utf-8', { fatal: false })
    return {
      decode: (buf) => dec.decode(buf, { stream: true }),
      flush: () => dec.decode()
    }
  }
  const dec = getIconv().getDecoder(charset)
  if (!dec) {
    const fallback = new TextDecoder('utf-8', { fatal: false })
    return {
      decode: (buf) => fallback.decode(buf, { stream: true }),
      flush: () => fallback.decode()
    }
  }
  return {
    decode: (buf) => dec.write(buf),
    flush: () => dec.end() ?? ''
  }
}
