const lineStartBySession = new Map<string, boolean>()

function stamp(): string {
  const d = new Date()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  const ms = String(d.getMilliseconds()).padStart(3, '0')
  return `[${hh}:${mm}:${ss}.${ms}] `
}

/** 给串口输出按行首加本地毫秒时间戳；只改渲染文本，不改设备字节。 */
export function stampSerialChunk(sessionId: string, data: string): string {
  let atLineStart = lineStartBySession.get(sessionId) ?? true
  let out = ''
  for (const ch of data) {
    if (atLineStart) {
      out += stamp()
      atLineStart = false
    }
    out += ch
    if (ch === '\n') atLineStart = true
  }
  lineStartBySession.set(sessionId, atLineStart)
  return out
}

export function resetSerialTimestamp(sessionId: string): void {
  lineStartBySession.delete(sessionId)
}
