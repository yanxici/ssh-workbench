import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { TransferRecord } from '@shared/types'
import { ensureLangLoaded, getActiveLang, setActiveLang, type Lang } from '@/i18n/core'
import {
  STATUS_CLASS,
  amountText,
  basename,
  locateKind,
  parentOf,
  statusLabel,
  type LocateTarget
} from '@/lib/transferFormat'

type Status = TransferRecord['status']

// 文案断言固定走英文词典，不依赖运行环境的默认语言
let prevLang: Lang
beforeAll(async () => {
  prevLang = getActiveLang()
  await ensureLangLoaded('en')
  setActiveLang('en')
})
afterAll(() => {
  setActiveLang(prevLang)
})

function rec(over: Partial<TransferRecord> = {}): TransferRecord {
  return {
    id: 'r1',
    direction: 'download',
    via: 'sftp',
    localPath: '',
    remotePath: '',
    fileName: 'a.bin',
    size: 0,
    transferred: 0,
    status: 'done',
    startedAt: 0,
    ...over
  }
}

describe('basename', () => {
  it.each([
    ['/var/log/syslog', 'syslog'],
    ['C:\\Users\\me\\a.txt', 'a.txt'],
    ['dir/sub\\mixed.txt', 'mixed.txt'],
    ['\\\\server\\share\\x.bin', 'x.bin'],
    ['plain.txt', 'plain.txt'],
    ['/var/log/', 'log'],
    ['a//b///', 'b'],
    ['/a/.hidden', '.hidden'],
    ['/a/b c/d e.txt', 'd e.txt']
  ])('%j -> %j', (input, expected) => {
    expect(basename(input)).toBe(expected)
  })

  it.each(['', '/', '\\', '///', '\\\\'])('无文件名的输入 %j 返回空串', (input) => {
    expect(basename(input)).toBe('')
  })
})

describe('parentOf', () => {
  it.each([
    ['/home/u/docs/a.txt', '/home/u/docs'],
    ['/home/u', '/home'],
    ['rel/dir/file', 'rel/dir'],
    ['/a/b/', '/a/b']
  ])('%j -> %j', (input, expected) => {
    expect(parentOf(input)).toBe(expected)
  })

  it('根下一级的父目录是根', () => {
    expect(parentOf('/etc')).toBe('/')
  })

  it('根自身的父目录仍是根', () => {
    expect(parentOf('/')).toBe('/')
  })

  // 只认 POSIX 分隔符：本机 Windows 路径会落到「拿不到」，调用方据此不显示上级入口
  it.each(['', 'file.txt', 'C:\\Users\\a'])('没有 / 的 %j 返回空串', (input) => {
    expect(parentOf(input)).toBe('')
  })
})

describe('amountText', () => {
  it('unit=files 显示文件数而不是字节', () => {
    expect(amountText(rec({ unit: 'files', transferred: 3, size: 10 }))).toBe('3 / 10 files')
  })

  it('unit=files 时 0 / 0 也走文件数分支', () => {
    expect(amountText(rec({ unit: 'files', transferred: 0, size: 0 }))).toBe('0 / 0 files')
  })

  it('unit=files 不对数字做字节格式化', () => {
    expect(amountText(rec({ unit: 'files', transferred: 2048, size: 4096 }))).toBe(
      '2048 / 4096 files'
    )
  })

  it('字节模式显示 已传 / 总量', () => {
    expect(amountText(rec({ transferred: 512, size: 2048 }))).toBe('512 B / 2.0 KB')
  })

  it('unit=bytes 与缺省 unit 口径一致', () => {
    const a = amountText(rec({ unit: 'bytes', transferred: 100, size: 200 }))
    const b = amountText(rec({ transferred: 100, size: 200 }))
    expect(a).toBe('100 B / 200 B')
    expect(b).toBe(a)
  })

  it('总量未知（size=0）时只显示已传', () => {
    expect(amountText(rec({ size: 0, transferred: 1536 }))).toBe('1.5 KB')
  })

  it('总量与已传都为 0 时显示破折号', () => {
    expect(amountText(rec({ size: 0, transferred: 0 }))).toBe('—')
  })

  it('负数总量按未知处理', () => {
    expect(amountText(rec({ size: -1, transferred: 100 }))).toBe('100 B')
    expect(amountText(rec({ size: -1, transferred: 0 }))).toBe('—')
  })

  it('总量未知且已传为负数时显示破折号', () => {
    expect(amountText(rec({ size: 0, transferred: -5 }))).toBe('—')
  })

  it('已传超过总量时原样显示，不截断', () => {
    expect(amountText(rec({ transferred: 2048, size: 1024 }))).toBe('2.0 KB / 1.0 KB')
  })

  it.each([
    [1023, '1023 B'],
    [1024, '1.0 KB'],
    [1024 ** 2, '1.0 MB'],
    [1024 ** 3, '1.00 GB'],
    [5 * 1024 ** 3, '5.00 GB']
  ])('单位边界：已传 %d 字节 -> %s', (transferred, expected) => {
    expect(amountText(rec({ size: 0, transferred }))).toBe(expected)
  })

  it('MAX_SAFE_INTEGER 不抛错且仍带单位', () => {
    const text = amountText(rec({ size: Number.MAX_SAFE_INTEGER, transferred: 0 }))
    expect(text).toMatch(/ \/ [\d.]+ GB$/)
  })

  it('随活动语言切换，而不是写死文案', () => {
    setActiveLang('zh-CN')
    try {
      const text = amountText(rec({ unit: 'files', transferred: 1, size: 2 }))
      expect(text).toMatch(/^1 \/ 2 /)
      expect(text).not.toContain('files')
    } finally {
      setActiveLang('en')
    }
  })
})

describe('locateKind', () => {
  const cases: Array<{ label: string; over: Partial<TransferRecord>; expected: LocateTarget }> = [
    {
      label: 'sftp 下载，有本机路径',
      over: { via: 'sftp', direction: 'download', localPath: '/tmp/a' },
      expected: 'local-file'
    },
    {
      label: 'sftp 下载，只有远端路径',
      over: { via: 'sftp', direction: 'download', remotePath: '/srv/a' },
      expected: 'none'
    },
    {
      label: 'sftp 上传，有远端路径',
      over: { via: 'sftp', direction: 'upload', remotePath: '/srv/a' },
      expected: 'remote'
    },
    {
      label: 'sftp 上传，只有本机源路径',
      over: { via: 'sftp', direction: 'upload', localPath: '/tmp/a' },
      expected: 'none'
    },
    {
      label: 'sftp 上传，两个路径都有时仍指向远端',
      over: { via: 'sftp', direction: 'upload', localPath: '/tmp/a', remotePath: '/srv/a' },
      expected: 'remote'
    },
    {
      label: 'zmodem 下载，有本机路径',
      over: { via: 'zmodem', direction: 'download', localPath: '/tmp/a' },
      expected: 'local-file'
    },
    {
      label: 'zmodem 下载，无本机路径',
      over: { via: 'zmodem', direction: 'download', remotePath: '/srv/a' },
      expected: 'none'
    },
    {
      label: 'zmodem 上传，即使两个路径都有',
      over: { via: 'zmodem', direction: 'upload', localPath: '/tmp/a', remotePath: '/srv/a' },
      expected: 'none'
    },
    {
      label: 'trzsz 下载，有保存目录',
      over: { via: 'trzsz', direction: 'download', localPath: '/tmp/dl' },
      expected: 'local-dir'
    },
    {
      label: 'trzsz 下载，无保存目录',
      over: { via: 'trzsz', direction: 'download' },
      expected: 'none'
    },
    {
      label: 'trzsz 上传，即使两个路径都有',
      over: { via: 'trzsz', direction: 'upload', localPath: '/tmp/a', remotePath: '/srv/a' },
      expected: 'none'
    }
  ]

  it.each(cases)('$label -> $expected', ({ over, expected }) => {
    expect(locateKind(rec(over))).toBe(expected)
  })
})

describe('statusLabel', () => {
  const EN: Record<Status, string> = {
    pending: 'Queued',
    running: 'Running',
    done: 'Done',
    error: 'Failed',
    canceled: 'Canceled',
    interrupted: 'Interrupted'
  }

  it.each(Object.entries(EN))('%s -> %s', (status, label) => {
    expect(statusLabel(status as Status)).toBe(label)
  })

  it('六种状态的文案互不相同', () => {
    const labels = (Object.keys(EN) as Status[]).map((s) => statusLabel(s))
    expect(new Set(labels).size).toBe(labels.length)
  })

  it('随活动语言切换，而不是写死文案', () => {
    setActiveLang('zh-CN')
    try {
      expect(statusLabel('done')).not.toBe(EN.done)
      expect(statusLabel('done')).not.toBe('files.ui.transfer.status.done')
    } finally {
      setActiveLang('en')
    }
  })
})

describe('STATUS_CLASS', () => {
  const statuses: Status[] = ['pending', 'running', 'done', 'error', 'canceled', 'interrupted']

  it('覆盖全部状态，且都是 text- 前缀的 token', () => {
    expect(Object.keys(STATUS_CLASS).sort()).toEqual([...statuses].sort())
    for (const s of statuses) expect(STATUS_CLASS[s]).toMatch(/^text-[a-z0-9-]+$/)
  })

  it('语义色：完成=success、失败=danger、进行中=accent、中断=warning', () => {
    expect(STATUS_CLASS.done).toBe('text-success')
    expect(STATUS_CLASS.error).toBe('text-danger')
    expect(STATUS_CLASS.running).toBe('text-accent')
    expect(STATUS_CLASS.interrupted).toBe('text-warning')
  })

  it('等待与取消同为弱化色，与失败/中断区分开', () => {
    expect(STATUS_CLASS.pending).toBe(STATUS_CLASS.canceled)
    expect(STATUS_CLASS.pending).not.toBe(STATUS_CLASS.error)
    expect(STATUS_CLASS.pending).not.toBe(STATUS_CLASS.interrupted)
  })
})
