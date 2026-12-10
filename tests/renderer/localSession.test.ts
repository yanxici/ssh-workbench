import { describe, expect, it } from 'vitest'
import type { ConnKind } from '@shared/types'
import {
  canMultiShell,
  hasRemoteShell,
  isLocalSession,
  isSshSession
} from '@/stores/session/selectors'
import { decideDropAction, formatLocalDropPaths } from '@/lib/terminalDrop'

const of = (kind?: ConnKind): { kind?: ConnKind } => ({ kind })

describe('session kind selectors', () => {
  it('isSshSession: 缺省 kind 按 ssh，串口与本地都不算', () => {
    expect(isSshSession(of())).toBe(true)
    expect(isSshSession(of('ssh'))).toBe(true)
    expect(isSshSession(of('serial'))).toBe(false)
    expect(isSshSession(of('local'))).toBe(false)
  })

  it('isLocalSession: 只有显式 local 才算', () => {
    expect(isLocalSession(of('local'))).toBe(true)
    expect(isLocalSession(of())).toBe(false)
    expect(isLocalSession(of('ssh'))).toBe(false)
    expect(isLocalSession(of('serial'))).toBe(false)
  })

  it('hasRemoteShell: 仅 SSH（含缺省）', () => {
    expect(hasRemoteShell(of())).toBe(true)
    expect(hasRemoteShell(of('ssh'))).toBe(true)
    expect(hasRemoteShell(of('local'))).toBe(false)
    expect(hasRemoteShell(of('serial'))).toBe(false)
  })

  it('canMultiShell: SSH 或本地可多开，串口独占不可', () => {
    expect(canMultiShell(of())).toBe(true)
    expect(canMultiShell(of('ssh'))).toBe(true)
    expect(canMultiShell(of('local'))).toBe(true)
    expect(canMultiShell(of('serial'))).toBe(false)
  })
})

describe('local terminal drop', () => {
  const base = { status: 'connected' as const, fileCount: 1, altKey: false }

  it('本地会话判定为 paste，Alt 与偏好都不改变结果', () => {
    expect(decideDropAction({ ...base, kind: 'local' })).toBe('paste')
    expect(decideDropAction({ ...base, kind: 'local', altKey: true })).toBe('paste')
    expect(decideDropAction({ ...base, kind: 'local', prefMode: 'trzsz' })).toBe('paste')
  })

  it('本地会话未连接或拖的不是文件时仍然 ignore', () => {
    expect(decideDropAction({ ...base, kind: 'local', status: 'disconnected' })).toBe('ignore')
    expect(decideDropAction({ ...base, kind: 'local', fileCount: 0 })).toBe('ignore')
  })

  it('SSH 会话不受影响，仍走上传通道', () => {
    expect(decideDropAction({ ...base, kind: 'ssh' })).toBe('sftp')
  })

  it('不含空白的路径原样输出', () => {
    expect(formatLocalDropPaths(['C:\\Users\\me\\a.txt'])).toBe('C:\\Users\\me\\a.txt')
    expect(formatLocalDropPaths(['/home/me/a.txt'])).toBe('/home/me/a.txt')
  })

  it('含空格（或制表符）的路径加双引号', () => {
    expect(formatLocalDropPaths(['C:\\Program Files\\app.exe'])).toBe(
      '"C:\\Program Files\\app.exe"'
    )
    expect(formatLocalDropPaths(['/tmp/a\tb'])).toBe('"/tmp/a\tb"')
  })

  it('多个路径以单个空格拼接，逐个决定是否加引号', () => {
    expect(formatLocalDropPaths(['D:\\a.txt', 'D:\\my docs\\b.txt', 'D:\\c'])).toBe(
      'D:\\a.txt "D:\\my docs\\b.txt" D:\\c'
    )
  })

  it('空列表与空串被丢弃', () => {
    expect(formatLocalDropPaths([])).toBe('')
    expect(formatLocalDropPaths(['', 'D:\\a'])).toBe('D:\\a')
  })
})
