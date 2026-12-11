import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractOscCwd,
  hasOscCwdMarker,
  oscCwdCarry
} from '../../src/main/ssh/session/oscCwd'
import { trackLocalCwd } from '../../src/main/ssh/session/localCwd'
import type { SessionRecord } from '../../src/main/ssh/session/types'

const BEL = '\x07'
const ST = '\x1b\\'
const osc7 = (uri: string, end = BEL): string => `\x1b]7;${uri}${end}`
const osc99 = (p: string, end = BEL): string => `\x1b]9;9;${p}${end}`

describe('extractOscCwd（OSC 7）', () => {
  it('Windows 盘符：file:///C:/Users/foo → C:\\Users\\foo', () => {
    expect(extractOscCwd(osc7('file:///C:/Users/foo'))).toBe('C:\\Users\\foo')
  })

  it('带 host 的 Windows 盘符', () => {
    expect(extractOscCwd(osc7('file://MY-PC/D:/work/proj/'))).toBe('D:\\work\\proj')
  })

  it('盘符根目录保留结尾反斜杠', () => {
    expect(extractOscCwd(osc7('file:///C:/'))).toBe('C:\\')
  })

  it('空格与中文 percent-encoding 正确解码', () => {
    const uri = 'file://host/C:/My%20Docs/%E9%A1%B9%E7%9B%AE'
    expect(extractOscCwd(osc7(uri))).toBe('C:\\My Docs\\项目')
  })

  it('POSIX 路径（BEL 结束）', () => {
    expect(extractOscCwd(osc7('file:///home/user'))).toBe('/home/user')
  })

  it('POSIX 路径（ST 结束，带 host，去掉结尾斜杠）', () => {
    expect(extractOscCwd(osc7('file://box/home/user/src/', ST))).toBe('/home/user/src')
  })

  it('非 file:// 协议被拒绝', () => {
    expect(extractOscCwd(osc7('http://host/home/user'))).toBeNull()
  })

  it('非法 percent-encoding 被拒绝', () => {
    expect(extractOscCwd(osc7('file:///home/%E9%A1'))).toBeNull()
  })

  it('解码后含空字节 / 控制字符被拒绝', () => {
    expect(extractOscCwd(osc7('file:///home/a%00b'))).toBeNull()
    expect(extractOscCwd(osc7('file:///home/a%0Ab'))).toBeNull()
  })
})

describe('extractOscCwd（OSC 9;9）', () => {
  it('带双引号（BEL 结束）', () => {
    expect(extractOscCwd(osc99('"C:\\Users\\foo"'))).toBe('C:\\Users\\foo')
  })

  it('不带双引号（ST 结束）', () => {
    expect(extractOscCwd(osc99('C:\\Program Files', ST))).toBe('C:\\Program Files')
  })

  it('正斜杠盘符路径被规范化', () => {
    expect(extractOscCwd(osc99('C:/Users/foo/'))).toBe('C:\\Users\\foo')
  })

  it('相对路径被拒绝', () => {
    expect(extractOscCwd(osc99('foo\\bar'))).toBeNull()
    expect(extractOscCwd(osc99('"."'))).toBeNull()
    expect(extractOscCwd(osc99('C:'))).toBeNull()
  })

  it('空路径被拒绝', () => {
    expect(extractOscCwd(osc99(''))).toBeNull()
    expect(extractOscCwd(osc99('""'))).toBeNull()
  })

  it('不混淆 OSC 9;4 进度序列', () => {
    expect(extractOscCwd('\x1b]9;4;1;50\x07')).toBeNull()
  })
})

describe('extractOscCwd（综合）', () => {
  it('同一 chunk 多条序列取最后一条', () => {
    const chunk = `a${osc7('file:///C:/one')}b${osc99('C:\\two')}c${osc7('file:///C:/three')}`
    expect(extractOscCwd(chunk)).toBe('C:\\three')
  })

  it('最后一条非法时取最后一条合法的', () => {
    const chunk = osc99('C:\\good') + osc99('relative')
    expect(extractOscCwd(chunk)).toBe('C:\\good')
  })

  it('无 OSC 序列快速返回 null', () => {
    expect(hasOscCwdMarker('PS C:\\> dir\r\n\x1b[32mok\x1b[0m')).toBe(false)
    expect(extractOscCwd('PS C:\\> dir\r\n')).toBeNull()
    expect(extractOscCwd('')).toBeNull()
  })

  it('未结束的序列不提取', () => {
    expect(extractOscCwd('\x1b]7;file:///C:/Users')).toBeNull()
  })
})

describe('oscCwdCarry（跨帧尾巴）', () => {
  it('未结束的目录序列整段保留', () => {
    expect(oscCwdCarry('xx\x1b]7;file:///C:/Us')).toBe('\x1b]7;file:///C:/Us')
    expect(oscCwdCarry('xx\x1b]9')).toBe('\x1b]9')
    expect(oscCwdCarry(`xx\x1b]9;9;C:\\a\x1b`)).toBe('\x1b]9;9;C:\\a\x1b')
  })

  it('行尾孤立 ESC 保留，已结束或无关序列不保留', () => {
    expect(oscCwdCarry('prompt\x1b')).toBe('\x1b')
    expect(oscCwdCarry(osc7('file:///C:/a'))).toBe('')
    expect(oscCwdCarry('\x1b]0;title')).toBe('')
    expect(oscCwdCarry('plain text')).toBe('')
  })
})

describe('trackLocalCwd（磁盘校验 + 跨帧拼接）', () => {
  let root = ''
  let sub = ''

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'osc-cwd-'))
    sub = join(root, 'sub dir')
    mkdirSync(sub)
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  const makeRecord = (kind: string, cwd?: string): SessionRecord =>
    ({ id: 's1', kind, cwd, closed: false }) as unknown as SessionRecord

  it('目录存在时更新 cwd 并通知一次，相同目录不重复通知', () => {
    const rec = makeRecord('local', root)
    const seen: string[] = []
    trackLocalCwd(rec, osc99(sub), (r) => seen.push(r.cwd ?? ''))
    expect(rec.cwd).toBe(sub)
    trackLocalCwd(rec, osc99(sub), (r) => seen.push(r.cwd ?? ''))
    expect(seen).toEqual([sub])
  })

  it('序列被切成两帧时仍能拼出', () => {
    const rec = makeRecord('local', root)
    const seq = osc99(sub, ST)
    const cut = 7
    let hits = 0
    trackLocalCwd(rec, 'out' + seq.slice(0, cut), () => hits++)
    expect(hits).toBe(0)
    trackLocalCwd(rec, seq.slice(cut) + 'more', () => hits++)
    expect(hits).toBe(1)
    expect(rec.cwd).toBe(sub)
  })

  it('不存在的目录被忽略', () => {
    const rec = makeRecord('local', root)
    let hits = 0
    trackLocalCwd(rec, osc99(join(root, 'missing')), () => hits++)
    expect(hits).toBe(0)
    expect(rec.cwd).toBe(root)
  })

  it('非本地会话不处理', () => {
    const rec = makeRecord('ssh', root)
    let hits = 0
    trackLocalCwd(rec, osc99(sub), () => hits++)
    expect(hits).toBe(0)
    expect(rec.cwd).toBe(root)
  })
})
