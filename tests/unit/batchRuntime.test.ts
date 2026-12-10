import { describe, expect, it } from 'vitest'
import { normalizeQuickConnect } from '@shared/quickConnect'
import { selectionAsRemotePath } from '@shared/remotePathSelection'
import { scanKeywordChunk } from '@shared/serialKeywordScan'
import { stampSerialChunk } from '@shared/serialTimestamp'

const STAMP = '\u0000'

function normalizeStamps(text: string): string {
  return text.replace(/\[\d{2}:\d{2}:\d{2}\.\d{3}\] /g, STAMP)
}

describe('batchRuntime', () => {
  it('Quick Connect 规范化 host:port / user@host / IPv6 与完整命令', () => {
    expect(normalizeQuickConnect('192.168.1.2:2222')).toBe('ssh -p 2222 192.168.1.2')
    expect(normalizeQuickConnect('root@10.0.0.1')).toBe('ssh root@10.0.0.1')
    expect(normalizeQuickConnect('[::1]:2222')).toBe('ssh -p 2222 ::1')
    expect(normalizeQuickConnect('ssh -p 22 a@b')).toBe('ssh -p 22 a@b')
  })

  it('远程路径选区识别：接受绝对路径，拒绝空白与相对路径', () => {
    expect(selectionAsRemotePath('/var/log/app.log')).toBe('/var/log/app.log')
    expect(selectionAsRemotePath('/var/log/a b.log')).toBeNull()
    expect(selectionAsRemotePath('var/log/app.log')).toBeNull()
  })

  it('串口时间戳按行首注入且续行不重复前缀', () => {
    const stamped = stampSerialChunk('runtime-s1', 'a\nb')
    expect(stamped).toMatch(/^\[\d{2}:\d{2}:\d{2}\.\d{3}\] a\n\[\d{2}:\d{2}:\d{2}\.\d{3}\] b$/)
    expect(stampSerialChunk('runtime-s1', 'c')).toBe('c')
  })

  it('串口时间戳按行切片实现与逐字符参考实现完全一致（含空 chunk 不重置行首状态）', () => {
    const refState = new Map<string, boolean>()
    const refStamp = (sessionId: string, data: string): string => {
      let atLineStart = refState.get(sessionId) ?? true
      const parts: string[] = []
      for (const ch of data) {
        if (atLineStart) {
          parts.push(STAMP)
          atLineStart = false
        }
        parts.push(ch)
        if (ch === '\n') atLineStart = true
      }
      refState.set(sessionId, atLineStart)
      return parts.join('')
    }

    const cases: Array<[string, string]> = [
      ['empty', ''],
      ['single-nl', '\n'],
      ['double-nl', 'a\n\nb'],
      ['crlf', 'x\r\ny\r\n'],
      ['no-trailing-nl', 'line1\nline2'],
      ['long', Array.from({ length: 50 }, (_, idx) => `row${idx}`).join('\n')]
    ]

    for (const [name, text] of cases) {
      const got: string[] = []
      const want: string[] = []
      const sid = `diff-${name}`
      for (const ch of text) {
        got.push(stampSerialChunk(sid, ch))
        want.push(refStamp(sid, ch))
      }
      expect(normalizeStamps(got.join('')), name).toBe(normalizeStamps(want.join('')))
    }

    expect(stampSerialChunk('diff-empty', '')).toBe('')

    // 空 chunk 不能把已置 false 的行首状态重置回 true
    stampSerialChunk('diff-empty2', 'a')
    stampSerialChunk('diff-empty2', '')
    expect(stampSerialChunk('diff-empty2', 'z')).toBe('z')
  })

  it('串口关键字扫描支持跨分片命中且已命中关键字不重复计数', () => {
    const keywords = ['Kernel panic', 'Out of memory', 'Call Trace']
    const first = scanKeywordChunk('', 'Kernel pa', keywords)
    const second = scanKeywordChunk(first.tail, 'nic', keywords)
    expect(second.hits['Kernel panic']).toBe(1)

    const complete = scanKeywordChunk('', 'Call Trace\n', keywords)
    const afterComplete = scanKeywordChunk(complete.tail, 'x', keywords)
    expect(complete.hits['Call Trace']).toBe(1)
    expect(afterComplete.hits['Call Trace']).toBeUndefined()
  })
})
