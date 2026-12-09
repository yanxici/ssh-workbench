/**
 * 终端输出高亮的 ANSI 剥离与流式行分割 —— 零依赖纯函数。
 * 从 highlight.ts 拆出以满足文件体积门禁；highlight.ts 原样重导出，调用方无感知。
 */

/* ------------------------------------------------------------------ *
 *  ANSI 剥离
 * ------------------------------------------------------------------ */

/**
 * 剥掉 ANSI 转义序列，只留可见文本。
 *
 * 覆盖范围按「终端里真会出现的」来定，不求完整实现 ECMA-48：
 *   CSI  ESC[...m / H / J / K ...      —— 颜色与光标
 *   OSC  ESC]...BEL 或 ESC]...ST       —— 标题、超链接（OSC 8）、OSC 7 的 cwd
 *   DCS / PM / APC                     —— 少见，但吃了不亏
 *   单字符 ESC 序列 ESC(0 / ESC= / ESC> —— 字符集切换
 *   其它 C0 控制字符（除 \t 外）        —— \r \b \x07 这些对匹配没意义
 *
 * 注意 \t 保留：tab 是可见的空白，规则里可能真有人写 \t 去匹配对齐的输出。
 */
export function stripAnsi(input: string, keepNewlines = false): string {
  let out = ''
  let i = 0
  const n = input.length
  while (i < n) {
    const ch = input.charCodeAt(i)
    if (ch === 0x1b) {
      const next = input.charCodeAt(i + 1)
      if (next === 0x5b) {
        // CSI: ESC [ params final(@..~)
        i += 2
        while (i < n) {
          const c = input.charCodeAt(i)
          i++
          if (c >= 0x40 && c <= 0x7e) break
        }
        continue
      }
      if (next === 0x5d || next === 0x50 || next === 0x5e || next === 0x5f) {
        // OSC / DCS / PM / APC：吃到 BEL 或 ST(ESC \) 为止
        i += 2
        while (i < n) {
          const c = input.charCodeAt(i)
          if (c === 0x07) {
            i++
            break
          }
          if (c === 0x1b && input.charCodeAt(i + 1) === 0x5c) {
            i += 2
            break
          }
          i++
        }
        continue
      }
      /*
       * 其余 ESC 序列：
       *    ESC 0x20..0x2F <final>  —— 带一个中间字节，共 3 字节（ESC ( 0 切字符集）
       *    ESC <final>             —— 2 字节（ESC = / ESC > / ESC 7 保存光标）
       * 两种都要整段吃掉。只跳 ESC 和中间字节会把 final 留成可见字符
       * —— 症状是 G0 字符集切过去后屏幕上多出一个 '0' 或 'B'。
       */
      if (next >= 0x20 && next <= 0x2f) {
        i += 3
      } else {
        i += 2
      }
      continue
    }
    if (ch === 0x09) {
      out += '\t'
      i++
      continue
    }
    if (ch < 0x20 || ch === 0x7f) {
      /*
       * \n / \r 在「只取可见文本」的语义下没有意义（调用方要的是纯文本），
       * 但行分割器必须先切行再匹配 —— 它拿到的必须是保换行的版本，
       * 否则整段输出会被粘成一行，这是本模块最容易踩的一处。
       */
      if (keepNewlines && (ch === 0x0a || ch === 0x0d)) {
        out += input[i]
        i++
        continue
      }
      // 其余控制字符直接丢弃
      i++
      continue
    }
    out += input[i]
    i++
  }
  return out
}

/* ------------------------------------------------------------------ *
 *  流式行分割
 * ------------------------------------------------------------------ */

export interface LineSplitter {
  /** 送入一段文本，返回其中已经结束的整行（已剥掉 ANSI，未做 trim） */
  feed(chunk: string): string[]
  /** 当前尚未结束的缓冲（切换规则 / 断线清理时用） */
  readonly pending: string
  reset(): void
}

/** 单行缓冲上限：超过就不再累积（巨型单行输出没有必要匹配，也不该吃内存） */
const MAX_LINE_BUFFER = 8192

/**
 * 行分割器。
 *
 * - \n 结束一行；\r\n 按 \n 处理（\r 被丢弃）；
 * - 单独的 \r（进度条重绘）丢弃当前缓冲，不产生新行；
 * - 超长行直接截断并丢弃剩余，避免一条 512KB 的 JSON 把内存吃满。
 */
export function createLineSplitter(): LineSplitter {
  let buf = ''
  let overflow = false
  /** 上一段 chunk 以 '\r' 结尾：可能是进度条重绘，也可能是被切开的 CRLF，下一段才知道 */
  let pendingCr = false

  return {
    get pending(): string {
      return buf
    },
    reset(): void {
      buf = ''
      overflow = false
      pendingCr = false
    },
    feed(chunk: string): string[] {
      const lines: string[] = []
      // 切行必须保留 \n / \r：剥干净的话整段输出会被粘成一行
      const text = stripAnsi(chunk, true)
      /*
       * 纯转义序列的分包（比如 \r 之后紧跟一个孤零零的 "\x1b[0m"）剥完是空串。
       * 空串必须原地返回：否则下面 pendingCr 分支会把它当成「\r 后面不是 \n」，
       * 于是作废缓冲、把真正的那一行（通常是命令提示符）丢掉。
       */
      if (!text) return lines
      let start = 0
      /*
       * 续上一段的落单 '\r'。
       * 网络分包完全可能把 \r\n 拆开：前一段以 \r 结尾、后一段以 \n 开头。
       * 原来遇到落单 \r 就直接清空缓冲，于是下一段的 \n 推出一条空行 ——
       * 那一行真正的内容（通常正是命令提示符那一行）在界面上凭空消失。
       */
      if (pendingCr) {
        pendingCr = false
        if (text[0] === '\n') {
          lines.push(buf)
          buf = ''
          overflow = false
          start = 1
        } else {
          // 不是 CRLF：真的是进度条重绘，作废当前行
          buf = ''
          overflow = false
        }
      }
      for (let i = start; i < text.length; i++) {
        const ch = text[i]
        if (ch === '\r' && text[i + 1] === '\n') {
          // CRLF：\r 只是行尾的一部分，不能先清空缓冲（否则整行内容丢失）
          lines.push(buf)
          buf = ''
          overflow = false
          i++
          continue
        }
        if (ch === '\n') {
          // 溢出过的行仍然要产出一条（截断到上限），否则那一行在界面上会凭空消失
          lines.push(buf)
          buf = ''
          overflow = false
          continue
        }
        if (ch === '\r') {
          if (i === text.length - 1) {
            // 落单的 \r 留在段尾：先别下结论，等下一段确认是 CRLF 还是重绘
            pendingCr = true
            continue
          }
          // 进度条重绘：这一行内容作废，等下一次重绘覆盖
          buf = ''
          overflow = false
          continue
        }
        if (overflow) continue
        if (buf.length >= MAX_LINE_BUFFER) {
          overflow = true
          continue
        }
        buf += ch
      }
      return lines
    }
  }
}
