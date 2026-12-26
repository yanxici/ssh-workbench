import { describe, test, expect } from 'vitest'
import {
  analyzePaste,
  isTerminalBufferSensitive,
  looksLikeSecretPrompt,
  shouldRecordTerminalInput,
  stripMarkdownFence
} from '@/lib/pasteGuard'
import { createInputTracker } from '@/lib/shellCwd'
import { decideDropAction, countDraggedFiles } from '@/lib/terminalDrop'

const DANGER = ['rm -rf', 'mkfs', 'dd if=', 'shutdown', 'reboot', 'poweroff']

describe('pasteGuard: analyzePaste', () => {
  test('B1: 单行命令不弹窗', () => {
    const result = analyzePaste('ls -la', DANGER, true)
    expect(result.shouldConfirm).toBe(false)
    expect(result.lineCount).toBe(1)
    expect(result.hasTrailingNewline).toBe(false)
  })

  test('B2: 两行必须确认', () => {
    const result = analyzePaste('cd /tmp\nls', DANGER, true)
    expect(result.shouldConfirm).toBe(true)
    expect(result.lineCount).toBe(2)
  })

  test('B3: 关闭开关后不弹', () => {
    expect(analyzePaste('cd /tmp\nls', DANGER, false).shouldConfirm).toBe(false)
    expect(analyzePaste('rm -rf /tmp/x\n', DANGER, false).shouldConfirm).toBe(false)
  })

  test('B4: 危险词 + 末尾回车必须确认', () => {
    const result = analyzePaste('rm -rf /tmp/x\n', DANGER, true)
    expect(result.shouldConfirm).toBe(true)
    expect(result.matchedDangers).toEqual(['rm -rf'])
    expect(result.hasTrailingNewline).toBe(true)
    expect(result.lineCount).toBe(1)
  })

  test('B4e: 危险词无末尾回车不弹', () => {
    expect(analyzePaste('rm -rf /tmp/x', DANGER, true).shouldConfirm).toBe(false)
  })

  test('B5: 识别代码围栏', () => {
    const fenced = '```bash\necho 1\necho 2\n```'
    const result = analyzePaste(fenced, DANGER, true)
    expect(result.hasCodeFence).toBe(true)
    expect(result.shouldConfirm).toBe(true)
  })

  test('B6: 行内反引号不算围栏', () => {
    const result = analyzePaste('echo `date`', DANGER, true)
    expect(result.hasCodeFence).toBe(false)
  })

  test('B7: 多危险词全部收集', () => {
    const result = analyzePaste('mkfs.ext4 /dev/sdb\ndd if=/dev/zero of=/dev/sdb', DANGER, true)
    expect(result.matchedDangers).toEqual(['mkfs', 'dd if='])
  })

  test('B8: 空串不弹', () => {
    expect(analyzePaste('', DANGER, true).shouldConfirm).toBe(false)
  })

  test('B8b: 纯空白仍按行计数', () => {
    expect(analyzePaste('   \n  ', DANGER, true).lineCount).toBe(2)
  })

  test('B9: CRLF 只算一个换行', () => {
    const result = analyzePaste('a\r\nb', DANGER, true)
    expect(result.lineCount).toBe(2)
    expect(result.shouldConfirm).toBe(true)
  })
})

describe('pasteGuard: stripMarkdownFence', () => {
  test('B5c: 剥掉围栏只留正文', () => {
    expect(stripMarkdownFence('```bash\necho 1\necho 2\n```')).toBe('echo 1\necho 2')
  })

  test('B6: 非围栏文本原样返回', () => {
    expect(stripMarkdownFence('echo `date`')).toBe('echo `date`')
    expect(stripMarkdownFence('cd /tmp\nls')).toBe('cd /tmp\nls')
  })
})

describe('terminalDrop: decideDropAction', () => {
  const base = { kind: 'ssh' as const, status: 'connected' as const, fileCount: 1, altKey: false }

  test('A1: 串口会话必须 ignore', () => {
    expect(decideDropAction({ ...base, kind: 'serial' })).toBe('ignore')
    expect(decideDropAction({ ...base, kind: 'serial', fileCount: 3, altKey: true })).toBe('ignore')
  })

  test('A2: 未连接必须 ignore', () => {
    for (const status of ['connecting', 'disconnected', 'error'] as const) {
      expect(decideDropAction({ ...base, status })).toBe('ignore')
    }
  })

  test('A3: fileCount 为 0 必须 ignore', () => {
    expect(decideDropAction({ ...base, fileCount: 0 })).toBe('ignore')
    expect(decideDropAction({ ...base, fileCount: 0, altKey: true })).toBe('ignore')
    expect(decideDropAction({ ...base, fileCount: -1 })).toBe('ignore')
  })

  test('A4: 默认走 SFTP', () => {
    expect(decideDropAction(base)).toBe('sftp')
    expect(decideDropAction({ ...base, prefMode: 'sftp' })).toBe('sftp')
  })

  test('A5: 默认 + Alt → trzsz', () => {
    expect(decideDropAction({ ...base, altKey: true })).toBe('trzsz')
  })

  test('A6: 偏好 trzsz + Alt → sftp (异或)', () => {
    expect(decideDropAction({ ...base, prefMode: 'trzsz' })).toBe('trzsz')
    expect(decideDropAction({ ...base, prefMode: 'trzsz', altKey: true })).toBe('sftp')
  })

  test('A7: prefMode 缺省回落 sftp', () => {
    expect(decideDropAction({ ...base, prefMode: undefined })).toBe('sftp')
    expect(decideDropAction({ ...base, prefMode: null })).toBe('sftp')
  })
})

describe('terminalDrop: countDraggedFiles', () => {
  test('C1: files.length 优先', () => {
    expect(countDraggedFiles({ files: [1, 2, 3] })).toBe(3)
  })

  test('C2: files 空 + items file 类型', () => {
    expect(countDraggedFiles({ files: [], items: [{ kind: 'file' }], types: ['Files'] })).toBe(1)
    expect(countDraggedFiles({ files: [], items: [{ kind: 'file' }, { kind: 'file' }] })).toBe(2)
  })

  test('C2c: 只剩 types 线索 → 1', () => {
    expect(countDraggedFiles({ files: [], items: [{ kind: 'string' }], types: ['Files'] })).toBe(1)
  })

  test('C3: 命令拖拽 → 0', () => {
    expect(countDraggedFiles({ files: [], items: [{ kind: 'string' }], types: ['text/plain'] })).toBe(0)
    expect(countDraggedFiles({ files: [], items: [{ kind: 'string' }], types: ['text/plain', 'text/html'] })).toBe(0)
  })

  test('C4: 缺字段不崩', () => {
    expect(countDraggedFiles(null)).toBe(0)
    expect(countDraggedFiles(undefined)).toBe(0)
    expect(countDraggedFiles({})).toBe(0)
    expect(countDraggedFiles({ files: [], items: [] })).toBe(0)
  })

  test('C5: files 非空时 items 不参与计数', () => {
    expect(countDraggedFiles({ files: [1], items: [{ kind: 'file' }, { kind: 'file' }] })).toBe(1)
  })
})

describe('pasteGuard: 敏感提示行与备用屏粘贴保护', () => {
  test('识别密码/口令/密钥短语/令牌提示行，且不误伤普通 shell 提示符', () => {
    for (const prompt of [
      '[sudo] password for alice: ',
      'root@10.0.0.1 password:',
      "Enter passphrase for key '/root/.ssh/id_ed25519': ",
      'Enter passwd: ',
      'Enter secret: ',
      'API-Token: ',
      'OTP: ',
      'PIN: ',
      'Verification code: ',
      '请输入密码: ',
      '请输入口令：'
    ]) {
      expect(looksLikeSecretPrompt(prompt), prompt).toBe(true)
      expect(shouldRecordTerminalInput(false, prompt), prompt).toBe(false)
    }

    for (const safe of [
      'root@web01:~# ',
      'dev@secret-host:/etc/passwd$ ',
      'user@token-box:~$ ',
      '[ops@db01 /var/log]$ '
    ]) {
      expect(looksLikeSecretPrompt(safe), safe).toBe(false)
      expect(shouldRecordTerminalInput(false, safe), safe).toBe(true)
    }
  })

  test('备用屏（vim/top/less）无论当前行内容均禁止记录历史', () => {
    expect(shouldRecordTerminalInput(true, 'root@web01:~# ')).toBe(false)
    expect(
      isTerminalBufferSensitive({
        active: {
          type: 'alternate',
          baseY: 0,
          cursorY: 0,
          length: 1,
          getLine: () => ({ translateToString: () => 'root@web01:~# ' })
        }
      })
    ).toBe(true)
  })

  test('正常缓冲命中敏感提示行时判定敏感，且 InputTracker.reset 清空行缓冲', () => {
    expect(
      isTerminalBufferSensitive({
        active: {
          type: 'normal',
          baseY: 0,
          cursorY: 0,
          length: 1,
          getLine: () => ({ translateToString: () => '[sudo] password for ops: ' })
        }
      })
    ).toBe(true)

    const tracker = createInputTracker()
    tracker.feed('cd /var/secret-draft')
    expect(tracker.line).toBe('cd /var/secret-draft')
    tracker.reset()
    expect(tracker.line).toBe('')
    expect(tracker.feed('\r')).toBeNull()
  })
})
