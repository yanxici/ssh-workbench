/**
 * 跨 chunk ANSI 转义序列状态机（供纯文本会话日志剥离控制码使用）。
 * 保留末尾未完结的 ESC / CSI / OSC 前缀到下一 chunk 接续剥离，并设长度上限防止畸形输出无限吞字。
 */
const ESC = String.fromCharCode(27)
const BEL = String.fromCharCode(7)
export const MAX_PENDING_ANSI = 256

export function splitIncompleteAnsi(
  chunk: string,
  prevPending: string
): { ready: string; pending: string } {
  const combined = prevPending ? prevPending + chunk : chunk
  const lastEsc = combined.lastIndexOf(ESC)
  if (lastEsc < 0) return { ready: combined, pending: '' }
  const tail = combined.slice(lastEsc)
  if (tail.length > MAX_PENDING_ANSI) return { ready: combined, pending: '' }

  // 单个悬空 ESC 等待下一 chunk 的 '[' / ']' / 第二字符
  if (tail.length === 1) return { ready: combined.slice(0, lastEsc), pending: tail }
  const next = tail[1]
  if (next === '[') {
    for (let j = 2; j < tail.length; j += 1) {
      const code = tail.charCodeAt(j)
      if (code >= 0x40 && code <= 0x7e) return { ready: combined, pending: '' }
    }
    return { ready: combined.slice(0, lastEsc), pending: tail }
  }
  if (next === ']') {
    for (let j = 2; j < tail.length; j += 1) {
      if (tail[j] === BEL) return { ready: combined, pending: '' }
      if (tail[j] === ESC && tail[j + 1] === '\\') return { ready: combined, pending: '' }
    }
    return { ready: combined.slice(0, lastEsc), pending: tail }
  }
  return { ready: combined, pending: '' }
}

/**
 * 去掉完整 ANSI 转义序列（调用前应经 splitIncompleteAnsi 暂存未闭合尾部）。
 */
export function stripAnsi(text: string): string {
  let out = ''
  let i = 0
  while (i < text.length) {
    if (text[i] !== ESC) {
      const ch = String.fromCodePoint(text.codePointAt(i) as number)
      out += ch
      i += ch.length
      continue
    }
    const next = text[i + 1]
    if (next === '[') {
      let j = i + 2
      while (j < text.length) {
        const code = text.charCodeAt(j)
        if (code >= 0x40 && code <= 0x7e) break
        j += 1
      }
      i = Math.min(j + 1, text.length)
      continue
    }
    if (next === ']') {
      let j = i + 2
      while (j < text.length) {
        if (text[j] === BEL) break
        if (text[j] === ESC && text[j + 1] === '\\') break
        j += 1
      }
      i = Math.min(text[j] === BEL ? j + 1 : j + 2, text.length)
      continue
    }
    i += 1
    if (i < text.length) {
      const ch = String.fromCodePoint(text.codePointAt(i) as number)
      i += ch.length
    }
  }
  return out.split(BEL).join('')
}
