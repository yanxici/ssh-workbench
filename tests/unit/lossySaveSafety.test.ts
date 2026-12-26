import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { IpcResult, RemoteWriteOptions, TextEncoding } from '@shared/types'
import { createStreamDecoder, decodeStreamStart, detectTextEncoding } from '../../src/main/ssh/textEncoding'
import { writeRemoteText } from '../../src/main/ssh/sftp/remoteWriteOps'
import type { SftpBackendContext } from '../../src/main/ssh/sftp/types'
import { useSftpStore } from '@/stores/sftpStore'
import { useToastStore } from '@/stores/toastStore'

// 构造既非法 UTF-8 又非法 GB18030 的字节序列（触发 lossy decode）
const LOSSY_BYTES = Buffer.from([0x68, 0x69, 0x20, 0x80, 0xff, 0xfe, 0x81, 0x20, 0x6f, 0x6b])

describe('乱码检测（textEncoding）', () => {
  it('合法 UTF-8（含字面 U+FFFD）与合法 GB18030 不误报 decodeErrors', () => {
    expect(detectTextEncoding(Buffer.from('hello 中文\n', 'utf8')).decodeErrors).toBe(false)
    // 字面合法的 UTF-8 U+FFFD (EF BF BD) 不是解码错误
    expect(detectTextEncoding(Buffer.from('literal \uFFFD ok', 'utf8')).decodeErrors).toBe(false)
    // 合法 GBK 中文（"你好" = C4 E3 BA C3）
    const gbk = detectTextEncoding(Buffer.from([0xc4, 0xe3, 0xba, 0xc3]))
    expect(gbk.encoding).toBe('gb18030')
    expect(gbk.decodeErrors).toBe(false)
  })

  it('无法无损解码的字节在整文件与流式解码均准确置位 decodeErrors', () => {
    const whole = detectTextEncoding(LOSSY_BYTES)
    expect(whole.decodeErrors).toBe(true)
    expect(whole.content).toContain('\uFFFD')

    const stream1 = decodeStreamStart(LOSSY_BYTES)
    expect(stream1.decodeErrors).toBe(true)

    // 首块合法 UTF-8，第二块含非法字节：后续分块也必须检测到 decodeErrors
    const stream2 = decodeStreamStart(Buffer.from('clean first chunk\n', 'utf8'))
    expect(stream2.decodeErrors).toBe(false)
    stream2.decoder.write(LOSSY_BYTES)
    stream2.decoder.end()
    expect(stream2.decoder.decodeErrors).toBe(true)
  })

  it('流式 UTF-16LE 与 UTF-16BE 遇到孤立代理项或尾部奇数字节时准确置位 decodeErrors，合法跨块代理对不误报', () => {
    // 1. UTF-16LE 孤立高代理项 (0xD800 + 'A')
    const leBadSurrogate = decodeStreamStart(Buffer.from([0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00]))
    expect(leBadSurrogate.encoding).toBe('utf-16le')
    expect(leBadSurrogate.decodeErrors).toBe(true)

    // 2. UTF-16LE 尾部截断奇数字节（在 end() 检出）
    const leOdd = createStreamDecoder('utf-16le')
    leOdd.write(Buffer.from([0x41, 0x00, 0x42]))
    leOdd.end()
    expect(leOdd.decodeErrors).toBe(true)

    // 3. UTF-16BE 孤立高代理项 (0xD800 + 'A')
    const beBadSurrogate = decodeStreamStart(Buffer.from([0xfe, 0xff, 0xd8, 0x00, 0x00, 0x41]))
    expect(beBadSurrogate.encoding).toBe('utf-16be')
    expect(beBadSurrogate.decodeErrors).toBe(true)

    // 4. UTF-16BE 尾部截断奇数字节
    const beOdd = createStreamDecoder('utf-16be')
    beOdd.write(Buffer.from([0x00, 0x41, 0x42]))
    beOdd.end()
    expect(beOdd.decodeErrors).toBe(true)

    // 5. 合法代理对 U+1F600 (D83D DE00) 跨块拆分不应误报 decodeErrors
    const leSplit = createStreamDecoder('utf-16le')
    const out = leSplit.write(Buffer.from([0x3d, 0xd8])) + leSplit.write(Buffer.from([0x00, 0xde])) + leSplit.end()
    expect(out).toBe('😀')
    expect(leSplit.decodeErrors).toBe(false)
  })
})

describe('乱码覆盖写入保留远端备份（writeRemoteText）', () => {
  function makeMockSftp(initial: Record<string, Buffer>, failWriteTarget = false) {
    const files = new Map<string, Buffer>(Object.entries(initial))
    let nextHandle = 1
    const handles = new Map<number, { path: string; chunks: Buffer[]; mode: string }>()

    const sftp = {
      lstat: (p: string, cb: (err: Error | null, st?: { size: number; isDirectory: () => boolean; isSymbolicLink: () => boolean }) => void) => {
        const buf = files.get(p)
        if (!buf) cb(Object.assign(new Error('ENOENT'), { code: 2 }))
        else cb(null, { size: buf.length, isDirectory: () => false, isSymbolicLink: () => false })
      },
      stat: (p: string, cb: (err: Error | null, st?: { size: number; isDirectory: () => boolean }) => void) => {
        const buf = files.get(p)
        if (!buf) cb(Object.assign(new Error('ENOENT'), { code: 2 }))
        else cb(null, { size: buf.length, isDirectory: () => false })
      },
      readFile: (p: string, cb: (err: Error | null, data?: Buffer) => void) => {
        const buf = files.get(p)
        if (!buf) cb(new Error('ENOENT'))
        else cb(null, Buffer.from(buf))
      },
      open: (p: string, mode: string, cb: (err: Error | null, h?: Buffer) => void) => {
        const id = nextHandle++
        handles.set(id, { path: p, chunks: [], mode })
        if (mode.includes('w') && !p.includes('.portix-bak-') && failWriteTarget) {
          // 模拟写入目标文件失败
          files.set(p, Buffer.alloc(0))
        }
        const h = Buffer.alloc(4)
        h.writeUInt32BE(id, 0)
        cb(null, h)
      },
      write: (
        h: Buffer,
        buf: Buffer,
        off: number,
        len: number,
        _pos: number,
        cb: (err?: Error | null) => void
      ) => {
        const entry = handles.get(h.readUInt32BE(0))
        if (!entry) return cb(new Error('bad handle'))
        if (failWriteTarget && !entry.path.includes('.portix-bak-') && entry.chunks.length === 0 && !buf.subarray(off, off + len).equals(LOSSY_BYTES)) {
          return cb(new Error('disk full'))
        }
        entry.chunks.push(Buffer.from(buf.subarray(off, off + len)))
        cb(null)
      },
      close: (h: Buffer, cb: (err?: Error | null) => void) => {
        const id = h.readUInt32BE(0)
        const entry = handles.get(id)
        if (entry) {
          files.set(entry.path, Buffer.concat(entry.chunks))
          handles.delete(id)
        }
        cb(null)
      },
      unlink: (p: string, cb: (err?: Error | null) => void) => {
        files.delete(p)
        cb(null)
      },
      rename: (from: string, to: string, cb: (err?: Error | null) => void) => {
        const data = files.get(from)
        if (!data) return cb(new Error('ENOENT'))
        files.set(to, data)
        files.delete(from)
        cb(null)
      }
    }

    const ctx = {
      resolveBackend: async () => 'sftp' as const,
      getSftp: async () => sftp
    } as unknown as SftpBackendContext
    return { files, ctx }
  }

  it('preserveBackup=true 覆盖成功后保留远端 .portix-bak-* 原字节副本；普通写入完成后清理备份', async () => {
    const m1 = makeMockSftp({ '/etc/app.conf': LOSSY_BYTES })
    await writeRemoteText(m1.ctx, 's1', '/etc/app.conf', 'fixed content', 'utf-8', {
      preserveBackup: true
    })
    expect(m1.files.get('/etc/app.conf')?.toString('utf8')).toBe('fixed content')
    const backups1 = [...m1.files.keys()].filter((k) => k.startsWith('/etc/app.conf.portix-bak-'))
    expect(backups1).toHaveLength(1)
    expect(m1.files.get(backups1[0])).toEqual(LOSSY_BYTES)

    // 普通保存（无 preserveBackup）仍照常清理临时备份
    const m2 = makeMockSftp({ '/etc/app.conf': LOSSY_BYTES })
    await writeRemoteText(m2.ctx, 's1', '/etc/app.conf', 'normal content', 'utf-8')
    const backups2 = [...m2.files.keys()].filter((k) => k.startsWith('/etc/app.conf.portix-bak-'))
    expect(backups2).toHaveLength(0)
  })

  it('反例：带 preserveBackup=true 写入中途失败时必须恢复原始字节并抛错', async () => {
    const m = makeMockSftp({ '/etc/app.conf': LOSSY_BYTES }, true)
    await expect(
      writeRemoteText(m.ctx, 's1', '/etc/app.conf', 'corrupted-write', 'utf-8', {
        preserveBackup: true
      })
    ).rejects.toThrow('disk full')
    expect(m.files.get('/etc/app.conf')).toEqual(LOSSY_BYTES)
  })
})

describe('编辑器乱码保存二次确认（sftpStore）', () => {
  let writeCalls: Array<{ path: string; content: string; options?: RemoteWriteOptions }>

  beforeEach(() => {
    writeCalls = []
    useToastStore.setState({ toasts: [] })
    useSftpStore.setState({
      sessionId: 's1',
      editorsByKey: {},
      activeEditorKey: null,
      editorTabs: [],
      editing: null,
      editorDirty: false,
      editorEditSeq: 0,
      editorConflict: null,
      editorTabsLimitRequest: null,
      pendingEditorOpen: null,
      openingEditor: null,
      openEditorSeq: 0,
      activeLogKey: null
    })

    vi.stubGlobal('window', {
      api: {
        sftp: {
          stat: (): Promise<IpcResult<{ size: number; mtime: number }>> =>
            Promise.resolve({ ok: true, data: { size: 10, mtime: 1000 } }),
          beginReadText: () =>
            Promise.resolve({
              ok: true,
              data: {
                content: 'hi \uFFFD ok',
                encoding: 'utf-8' as TextEncoding,
                size: 10,
                mtime: 1000,
                received: 10,
                done: true,
                streamId: null,
                mode: 'small' as const,
                decodeErrors: true
              }
            }),
          cancelReadText: () => Promise.resolve({ ok: true, data: undefined }),
          writeText: (
            _sid: string,
            path: string,
            content: string,
            _enc?: TextEncoding,
            options?: RemoteWriteOptions
          ): Promise<IpcResult<void>> => {
            writeCalls.push({ path, content, options })
            return Promise.resolve({ ok: true, data: undefined })
          },
          list: () => Promise.resolve({ ok: true, data: [] })
        }
      }
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('乱码文件常规保存与关窗批量保存均被拦截；取消不写盘，二次确认后带 preserveBackup=true 落盘', async () => {
    await useSftpStore.getState().openEditor('s1', '/etc/broken.conf')
    expect(useSftpStore.getState().editing?.decodeErrors).toBe(true)

    useSftpStore.getState().setEditorDirty(true)

    // 1. 常规保存被拦下并挂出 decode-errors 高风险确认条
    const first = await useSftpStore.getState().saveEditor('edited')
    expect(first).toBe(false)
    expect(writeCalls).toHaveLength(0)
    const conflict = useSftpStore.getState().editorConflict
    expect(conflict?.reason).toBe('decode-errors')

    // 2. 关窗 saveAllEditors 同样拒绝静默覆盖乱码文件
    expect(await useSftpStore.getState().saveAllEditors()).toBe(false)
    expect(writeCalls).toHaveLength(0)

    // 3. 点取消不会写入远端
    await useSftpStore.getState().resolveEditorConflict('cancel', conflict!)
    expect(useSftpStore.getState().editorConflict).toBeNull()
    expect(writeCalls).toHaveLength(0)

    // 4. 再次触发保存并显式确认覆盖 -> 带 preserveBackup: true 落盘，随后清除 decodeErrors
    expect(await useSftpStore.getState().saveEditor('edited')).toBe(false)
    const confirmConflict = useSftpStore.getState().editorConflict!
    expect(confirmConflict.reason).toBe('decode-errors')
    const saved = await useSftpStore
      .getState()
      .saveEditor('edited', { overwrite: confirmConflict })
    expect(saved).toBe(true)
    expect(writeCalls).toHaveLength(1)
    expect(writeCalls[0].options).toEqual({ preserveBackup: true })
    expect(useSftpStore.getState().editing?.decodeErrors).toBe(false)
  })
})
