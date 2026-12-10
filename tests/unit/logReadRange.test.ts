import { EventEmitter } from 'node:events'
import iconv from 'iconv-lite'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    getPath: () => __dirname
  }
}))

vi.mock('../../src/main/ssh/sessionManager', () => ({
  sessionManager: {}
}))

import { SftpManager } from '../../src/main/ssh/sftpManager'

const PAGE = 1024 * 1024

interface MockShellClient {
  exec: (command: string, callback: (err: Error | null, channel: EventEmitter) => void) => void
}

interface MockSftpChannel {
  stat: (remotePath: string, done: (err: Error | null, stats: { size: number; mtime: number }) => void) => void
  open: (remotePath: string, mode: unknown, done: (err: Error | null, handle: Buffer) => void) => void
  read: (
    handle: Buffer,
    buffer: Buffer,
    offset: number,
    length: number,
    position: number,
    done: (err: Error | null, bytesRead?: number) => void
  ) => void
  close: (handle: Buffer, done: (err: Error | null) => void) => void
}

interface TestableSftpManager {
  resolveBackend: () => Promise<'shell' | 'sftp'>
  stat: () => Promise<{ size: number; mtime: number; isDirectory: boolean }>
  shellClient: () => Promise<MockShellClient>
  getSftp: () => Promise<MockSftpChannel>
}

function createRemote(
  backend: 'shell' | 'sftp',
  raw: Buffer,
  options: { lag?: number; fail?: boolean; size?: number } = {}
) {
  const { lag = 0, fail = false, size = raw.length } = options
  const manager = new SftpManager()
  const reads: number[] = []
  const handles = new Set<Buffer>()
  const later = (callback: () => void): void => {
    if (lag) setTimeout(callback, lag)
    else setImmediate(callback)
  }

  const testable = manager as unknown as TestableSftpManager
  testable.resolveBackend = async () => backend
  testable.stat = async () => ({ size, mtime: 7000, isDirectory: false })
  testable.shellClient = async () => ({
    exec(command, callback) {
      const match = /^tail -c \+(\d+) '.*' \| head -c (\d+)$/.exec(command)
      if (!match) throw new Error(`unexpected shell command: ${command}`)
      const start = Number(match[1]) - 1
      const data = raw.subarray(start, start + Number(match[2]))
      reads.push(data.length)
      const channel = new EventEmitter()
      callback(null, channel)
      later(() => {
        if (!fail) channel.emit('data', data)
        channel.emit('close', fail ? 1 : 0)
      })
    }
  })
  testable.getSftp = async () => ({
    stat: (_path, done) => done(null, { size, mtime: 7 }),
    open(_path, _mode, done) {
      const handle = Buffer.from('log')
      handles.add(handle)
      done(null, handle)
    },
    read(handle, buffer, offset, length, position, done) {
      if (!handles.has(handle)) {
        done(new Error('invalid handle'))
        return
      }
      later(() => {
        if (fail) {
          done(new Error('read failed'))
          return
        }
        const count =
          position >= raw.length
            ? 0
            : raw.copy(buffer, offset, position, position + Math.min(length, 32 * 1024))
        reads.push(count)
        done(null, count)
      })
    },
    close(handle, done) {
      handles.delete(handle)
      done(null)
    }
  })

  return {
    read: (start: number, length: number) => manager.readRange('session', '/field log', start, length),
    reads,
    handles
  }
}

for (const backend of ['shell', 'sftp'] as const) {
  describe(`logReadRange (${backend})`, () => {
    for (const [character, bytes] of [
      ['中', 'd6d0'],
      ['丂', '8140'],
      ['𠀀', '95328236']
    ] as const) {
      const encoded = Buffer.from(bytes, 'hex')
      for (let cut = 1; cut < encoded.length; cut += 1) {
        it(`${character} 的第 ${cut} 字节落在 1 MiB 页末，首次打开尾页再向上拼接`, async () => {
          const prefix = 'A'.repeat(PAGE - cut)
          const suffix = '中文\n'
          const raw = Buffer.concat([Buffer.from(prefix), encoded, Buffer.from('d6d0cec40a', 'hex')])
          const { read } = createRemote(backend, raw)
          const tail = await read(PAGE, PAGE)
          const head = await read(0, PAGE)
          expect([head.offset, tail.offset, tail.size, tail.mtime]).toEqual([0, PAGE, raw.length, 7000])
          expect(
            head.content + tail.content === prefix + character + suffix,
            `页缝 ${JSON.stringify(head.content.slice(-5) + '|' + tail.content.slice(0, 6))}`
          ).toBe(true)
          expect(tail.content).toBe(character + suffix)
          expect(tail.encoding).toBe('gb18030')
          expect(await read(PAGE, PAGE)).toEqual(tail)
        })
      }
    }

    it('从末尾完整读取 1 MiB，再向上翻至不足一页的文件头', async () => {
      const middle = 'A'.repeat(PAGE - 3)
      const end = 'B'.repeat(PAGE - 2)
      const raw = Buffer.concat([
        Buffer.from('d6d0cec4', 'hex'),
        Buffer.from(middle),
        Buffer.from('95328236', 'hex'),
        Buffer.from(end)
      ])
      const { read } = createRemote(backend, raw)
      const tail = await read(raw.length - PAGE, PAGE)
      const previous = await read(tail.offset - PAGE, PAGE)
      const head = await read(0, previous.offset)
      expect(head.offset).toBe(0)
      expect(previous.offset).toBe(3)
      expect(tail.offset).toBe(PAGE + 3)
      expect(head.content + previous.content + tail.content).toBe('中文' + middle + '𠀀' + end)
      const sequential = await Promise.all([read(3, PAGE), read(PAGE + 3, PAGE)])
      expect(sequential).toEqual([previous, tail])
    })

    for (const [encoding, bom] of [
      ['utf-8', ''],
      ['utf-8', 'efbbbf'],
      ['utf-16le', 'fffe'],
      ['utf-16be', 'feff']
    ] as const) {
      it(`${encoding} BOM=${bom} 单字节倒序读取，保留正文中的 U+FEFF`, async () => {
        const text = '中😀\ufeff文'
        const raw = Buffer.concat([Buffer.from(bom, 'hex'), iconv.encode(text, encoding, { addBOM: false })])
        const { read } = createRemote(backend, raw)
        const parts: string[] = []
        for (let offset = raw.length - 1; offset >= 0; offset -= 1) {
          const part = await read(offset, 1)
          expect(part.offset).toBe(offset)
          parts.unshift(part.content)
        }
        expect(parts.join('')).toBe(text)
      })
    }

    it('长串连续双字节字符的奇偶对齐', async () => {
      const raw = Buffer.alloc(200001, 0x20)
      raw.fill(Buffer.from('cec4', 'hex'), 1)
      const { read } = createRemote(backend, raw)
      const right = await read(180000, 5)
      const left = await read(179995, 5)
      expect(left.content + right.content).toBe('文'.repeat(5))
    })

    it('连续高位字节直到换行，冷读尾页无需扫描整行', async () => {
      const raw = Buffer.alloc(12 * PAGE, Buffer.from('cec4', 'hex'))
      raw[0] = 0x20
      raw[raw.length - 1] = 0x0a
      const { read, reads } = createRemote(backend, raw)
      const tail = await read(raw.length - 10, PAGE)
      expect(tail.content).toBe(iconv.decode(raw.subarray(raw.length - 11), 'gb18030'))
      expect(reads.reduce((sum, size) => sum + size, 0)).toBeLessThan(PAGE / 8)
    })

    it('跟踪写入时 EOF 仅有半个 GBK 字符，完整正文仍按 GBK 显示', async () => {
      const raw = Buffer.from('d6d00acec4d6', 'hex')
      const { read } = createRemote(backend, raw)
      const part = await read(3, PAGE)
      expect(part.content).toBe('文\ufffd')
      expect(part.encoding).toBe('gb18030')
    })

    it('stat 后文件缩短，预读遇到 EOF 时保留窗口尾部解码状态', async () => {
      const raw = Buffer.from('d6d0cec4', 'hex')
      const { read } = createRemote(backend, raw, { size: PAGE })
      expect((await read(0, 3)).content + (await read(3, 1)).content).toBe('中文')
    })

    it('UTF-8 和 GB18030 都能解码的片段，沿用文件头的编码线索', async () => {
      const raw = Buffer.alloc(16000, 0x20)
      raw.write('d6d0', 0, 'hex')
      raw.write('c2a9', raw.length - 2, 'hex')
      expect((await createRemote(backend, raw).read(raw.length - 2, PAGE)).content).toBe('漏')
      raw[0] = 0xff
      expect((await createRemote(backend, raw).read(raw.length - 2, PAGE)).content).toBe('©')
    })

    it('冷读尾部的小窗口只传输附近字节和文件头，保留远端报错', async () => {
      const raw = Buffer.alloc(12 * PAGE, 0x20)
      raw.write('d6d0', 0, 'hex')
      raw.write('8140', raw.length - 2, 'hex')
      const { read, reads } = createRemote(backend, raw, { lag: 100 })
      const tail = await read(raw.length - 2, PAGE)
      expect(tail.content).toBe('丂')
      expect(reads.reduce((sum, size) => sum + size, 0)).toBeLessThan(PAGE / 8)

      const failing = createRemote(backend, raw, { fail: true })
      await expect(failing.read(raw.length - 2, 1)).rejects.toThrow(/failed|失败/)
      expect(failing.handles.size).toBe(0)
    })

    it('固定字节契约覆盖负数、小数、零长、超过 EOF 和 8 MiB 限额', async () => {
      const raw = Buffer.alloc(9 * PAGE, 0x61)
      const { read } = createRemote(backend, raw)
      expect((await read(-2, 2.9)).content).toBe('aa')
      expect((await read(2.9, 0)).offset).toBe(2)
      expect(await read(raw.length + 9, 8)).toEqual({
        offset: raw.length,
        size: raw.length,
        mtime: 7000,
        content: '',
        encoding: 'utf-8'
      })
      expect((await read(0, raw.length)).content).toHaveLength(8 * PAGE)
    })
  })
}
