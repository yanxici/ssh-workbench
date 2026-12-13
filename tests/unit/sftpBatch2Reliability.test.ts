import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { Client, SFTPWrapper } from 'ssh2'
import type { TransferProgressEvent, TransferRecord } from '@shared/types'
import { JsonStore, dataDir } from '../../src/main/store/jsonStore'
import { shellDownloadFile } from '../../src/main/ssh/shellFs'
import { TransferCancelledError } from '../../src/main/ssh/sftp/errors'
import { registerSftpIpc } from '../../src/main/ipc/sftp'
import { SftpManager, sftpManager } from '../../src/main/ssh/sftpManager'
import { SftpChannelPool } from '../../src/main/ssh/sftp/channelPool'
import { FINGERPRINT_BYTES, META_TIMEOUT_MS } from '../../src/main/ssh/sftp/constants'
import { writeRemoteChunked } from '../../src/main/ssh/sftp/sftpPrimitives'

const { root, handlers } = await vi.hoisted(async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const os = await vi.importActual<typeof import('node:os')>('node:os')
  return {
    root: fs.mkdtempSync(path.join(os.tmpdir(), 'portix-batch2-')),
    handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>()
  }
})
vi.mock('node:os', async (load) => ({ ...await load<typeof import('node:os')>(), tmpdir: () => root }))
vi.mock('electron', () => ({
  app: { getPath: () => root },
  ipcMain: { handle: handlers.set.bind(handlers) }
}))
vi.mock('../../src/main/windowRef', () => ({}))
vi.mock('../../src/main/app/settingsService', () => ({}))
vi.mock('../../src/main/util/internalPage', () => ({ isTrustedIpcFrame: () => true }))
vi.mock('../../src/main/ssh/sessionManager', () => ({ sessionManager: { list: () => [] } }))
vi.mock('../../src/main/native', () => ({ encodeText: (value: string) => Buffer.from(value) }))

let dir: string
let local: string
let manager: SftpManager
let events: TransferProgressEvent[]
let server: ReturnType<typeof createServer>
type Callback = (error: Error | null, result?: unknown) => void

function createServer() {
  const files = new Map<string, Buffer>()
  const reads: number[][] = []
  const stat = (path: string, cb: Callback) => {
    const data = files.get(path)
    if (!data) return cb(new Error('No such file'))
    cb(null, { size: data.length, isFile: () => true, isDirectory: () => false })
  }
  const channel = {
    stat,
    mkdir: (_: string, cb: Callback) => cb(null),
    fstat: (handle: Buffer, cb: Callback) => stat(handle.toString(), cb),
    readFile: (path: string, cb: Callback) => cb(null, files.get(path)),
    open(path: string, mode: string, cb: Callback) {
      if (mode === 'w') files.set(path, Buffer.alloc(0))
      cb(null, Buffer.from(path))
    },
    read(handle: Buffer, buf: Buffer, offset: number, length: number, pos: number, cb: Callback) {
      const count = files.get(handle.toString())!.copy(buf, offset, pos, pos + length)
      reads.push([pos, count])
      cb(null, count)
    },
    write(handle: Buffer, buf: Buffer, offset: number, length: number, pos: number, cb: Callback) {
      const path = handle.toString()
      const prev = files.get(path)!
      const next = Buffer.alloc(Math.max(prev.length, pos + length))
      prev.copy(next)
      buf.copy(next, pos, offset, offset + length)
      files.set(path, next)
      cb(null)
    },
    close: (_: Buffer, cb: Callback) => cb(null),
    rename(from: string, to: string, cb: Callback) {
      files.set(to, files.get(from)!)
      files.delete(from)
      cb(null)
    },
    unlink(path: string, cb: Callback) {
      files.delete(path)
      cb(null)
    }
  }
  return { files, reads, channel, sftp: channel as unknown as SFTPWrapper }
}

beforeEach(() => {
  dir = mkdtempSync(join(root, 'local-'))
  local = join(dir, 'log')
  server = createServer()
  vi.spyOn(SftpChannelPool.prototype, 'resolveBackend').mockResolvedValue('sftp')
  vi.spyOn(SftpChannelPool.prototype, 'getSftp').mockResolvedValue(server.sftp)
  manager = new SftpManager()
  events = []
  manager.setProgressHandler((event) => events.push(event))
})

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  await JsonStore.flushAll()
})
afterAll(() => rmSync(root, { recursive: true }))

async function finish() {
  await vi.waitFor(() => expect(manager.hasActiveTransfers()).toBe(false), { interval: 5 })
  await JsonStore.flushAll()
  return events.at(-1)!
}

function record(id: string) {
  const path = join(dataDir(), 'transfer-records.json')
  const records: TransferRecord[] = JSON.parse(readFileSync(path, 'utf8'))
  return records.find((item) => item.id === id)!
}

function expectTerminal(status: string) {
  const statuses = events.map((event) => event.status)
  const first = statuses.findIndex((value) => ['done', 'error', 'canceled'].includes(value))
  expect(statuses.slice(first)).toEqual([status])
  expect(record(events[0].taskId).status).toBe(status)
}

it.each(['upload', 'download'])('Bug 8 %s 最后一块等待确认时取消，清理后只有一个终态', async (direction) => {
  const { files, channel } = server
  const upload = direction === 'upload'
  const pending = Promise.withResolvers<() => void>()
  const io = upload ? 'write' : 'read'
  const original = channel[io]
  channel[io] = (handle, buf, offset, length, pos, cb) => {
    original(handle, buf, offset, length, pos, (err, count) => {
      pending.resolve(() => cb(err, count))
    })
  }
  if (upload) writeFileSync(local, 'abcdefgh')
  else files.set('/log', Buffer.from('abcdefgh'))
  const [id] = upload ? manager.upload('s', [local], '/') : manager.download('s', ['/log'], dir)
  const release = await pending.promise
  expect(upload ? [...files.keys()][0] : readdirSync(dir)[0]).toMatch(/\.part$/)
  expect(manager.cancelTransfer(id)).toBe(true)
  release()
  await finish()
  expectTerminal('canceled')
  expect(upload ? [...files.keys()] : readdirSync(dir)).toEqual([])
})

it('Bug 8 下载重连期间取消，即使重连失败也清理断点', async () => {
  server.files.set('/log', Buffer.from('data'))
  server.channel.read = (_handle, _buf, _offset, _length, _pos, cb) => cb(new Error('ECONNRESET'))
  const recover = vi.spyOn(SftpChannelPool.prototype, 'recoverChannel').mockImplementation(() => {
    manager.cancelTransfer(events[0].taskId)
    return Promise.reject(new Error('reconnect failed'))
  })
  manager.download('s', ['/log'], dir)
  await finish()
  expect(recover).toHaveBeenCalledOnce()
  expectTerminal('canceled')
  expect(readdirSync(dir)).toEqual([])
})

it('Bug 8 覆盖前探测阶段取消，不移动原文件并清理暂存', async () => {
  writeFileSync(local, 'new')
  const { files, channel } = server
  files.set('/log', Buffer.from('old'))
  const origStat = channel.stat
  let canceled = false
  channel.stat = (path, cb) => {
    if (path === '/log') canceled = manager.cancelTransfer(events[0].taskId)
    origStat(path, cb)
  }
  manager.upload('s', [local], '/')
  await finish()
  expect(canceled).toBe(true)
  expectTerminal('canceled')
  expect([...files]).toEqual([['/log', Buffer.from('old')]])
})

it('Bug 8 改名成功收尾和 done 回调内、回调后均拒绝取消', async () => {
  server.files.set('/log', Buffer.from('done'))
  const cancellations: boolean[] = []
  server.channel.close = (_, cb) => {
    cancellations.push(manager.cancelTransfer(events[0].taskId))
    cb(null)
  }
  manager.setProgressHandler((event) => {
    events.push(event)
    if (event.status === 'done') cancellations.push(manager.cancelTransfer(event.taskId))
  })
  const [id] = manager.download('s', ['/log'], dir)
  await finish()
  expect(cancellations).toEqual([false, false])
  expect(manager.cancelTransfer(id)).toBe(false)
  expectTerminal('done')
  expect(readFileSync(local, 'utf8')).toBe('done')
})

// 用实际通道事件驱动探测、流写入和改名，文件表也记录尚未提交的临时文件。
function shellClient(onProbe?: () => void) {
  const { files } = server
  return {
    exec(command: string, ready: (err: null, channel: EventEmitter) => void) {
      const [name, target] = [...command.matchAll(/'([^']*)'/g)].map((match) => match[1])
      const chunks: Buffer[] = []
      const stream = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        write: (chunk: Buffer) => chunks.push(chunk) > 0,
        close: () => stream.emit('close', null),
        end() {
          files.set(name, Buffer.concat(chunks))
          stream.emit('close', 0)
        }
      })
      ready(null, stream)
      if (command.startsWith('cat > ')) return
      if (command.startsWith('wc -c')) stream.emit('data', Buffer.from(String(files.get(name)!.length)))
      else if (command.startsWith('cat -- ')) stream.emit('data', files.get(name))
      else if (command.startsWith('[ -e ')) {
        onProbe?.()
        return void stream.emit('close', files.has(name) ? 0 : 1)
      } else if (command.startsWith('mv -f -- ')) {
        files.set(target, files.get(name)!)
        files.delete(name)
      } else if (command.startsWith('rm -f -- ')) files.delete(name)
      else if (!command.startsWith('mkdir -p -- ')) throw new Error(command)
      stream.emit('close', 0)
    }
  } as unknown as Client
}

it('Bug 8 Shell 上传探测目标期间取消，清理远端临时文件', async () => {
  writeFileSync(local, 'data')
  const client = shellClient(() => manager.cancelTransfer(events[0].taskId))
  vi.mocked(SftpChannelPool.prototype.resolveBackend).mockResolvedValue('shell')
  vi.spyOn(SftpChannelPool.prototype, 'shellClient').mockResolvedValue(client)
  manager.upload('s', [local], '/')
  await finish()
  expectTerminal('canceled')
  expect(server.files.size).toBe(0)
})

it('Bug 8 Shell 下载在最终进度回调中取消，禁止改名', async () => {
  server.files.set('/log', Buffer.from('data'))
  let full = 0
  const download = shellDownloadFile(shellClient(), '/log', local, {
    isPaused: () => false,
    isCancelled: () => full === 2,
    waitIfPaused: () => Promise.resolve(),
    onProgress: (n) => { if (n === 4) full++ }
  })
  await expect(download).rejects.toBeInstanceOf(TransferCancelledError)
  expect(readdirSync(dir)).toEqual([])
})

it('Bug 8 在 error 回调中再次取消不会覆盖失败记录', async () => {
  let canceled: boolean | undefined
  manager.setProgressHandler((event) => {
    events.push(event)
    if (event.status === 'error') canceled = manager.cancelTransfer(event.taskId)
  })
  manager.upload('s', [local], '/')
  await finish()
  expect(canceled).toBe(false)
  expectTerminal('error')
})

it.each([true, false])('Bug 12 Shell 按 keepRoot=%s 写入实际目录', async (keepRoot) => {
  const folder = join(dir, 'mydir')
  mkdirSync(folder)
  writeFileSync(join(folder, 'test.txt'), 'data')
  vi.mocked(SftpChannelPool.prototype.resolveBackend).mockResolvedValue('shell')
  vi.spyOn(SftpChannelPool.prototype, 'shellClient').mockResolvedValue(shellClient())
  const [id] = manager.upload('s', [folder], '/target/', { keepRoot })
  expect((await finish()).status).toBe('done')
  expect(record(id)).toMatchObject({ remoteDir: '/target', keepRoot })
  const dest = keepRoot ? '/target/mydir/test.txt' : '/target/test.txt'
  expect([...server.files]).toEqual([[dest, Buffer.from('data')]])
})

it.each([
  ['/target/', false, false, '/target/test.txt'],
  ['/target/', true, true, '/target/mydir/test.txt'],
  ['/target/mydir/', true, false, '/target/mydir/test.txt']
] as const)('Bug 12 目录 %s keepRoot=%s 按记录重放', async (target, keepRoot, effective, dest) => {
  const folder = join(dir, 'mydir')
  mkdirSync(folder)
  writeFileSync(join(folder, 'test.txt'), 'data')
  const [id] = manager.upload('s', [folder], target, { keepRoot })
  expect((await finish()).status).toBe('done')
  const intent = { remoteDir: target.slice(0, -1), keepRoot: effective }
  for (const event of events) expect(event).toMatchObject(intent)
  expect(record(id)).toMatchObject(intent)
  expect([...server.files]).toEqual([[dest, Buffer.from('data')]])
  server.files.clear()
  vi.spyOn(server.channel, 'close').mockImplementationOnce((_, cb) => cb(new Error('disk full')))
  const [failed] = manager.upload('s', [folder], target, { keepRoot })
  expect((await finish()).status).toBe('error')
  const retry = record(failed)
  expect(retry).toMatchObject({ ...intent, status: 'error' })
  expect(server.files.size).toBe(0)
  manager.upload('s', [retry.localPath], retry.remoteDir!, { keepRoot: retry.keepRoot })
  expect((await finish()).status).toBe('done')
  expect([...server.files]).toEqual([[dest, Buffer.from('data')]])
})

function seedDownload(path = local) {
  const prefix = Buffer.alloc(FINGERPRINT_BYTES + 123, 65)
  const data = Buffer.concat([prefix, Buffer.from('end')])
  server.files.set('/log', data)
  writeFileSync(path + '.part', prefix)
  return data
}

it('Bug 13 下载 IPC 透传原编号断点并拒绝越界', async () => {
  registerSftpIpc()
  const invoke = handlers.get('sftp:download')!
  manager = sftpManager
  manager.setProgressHandler((event) => events.push(event))
  const path = local + ' (3)'
  const data = seedDownload(path)
  const retry = (resumeLocalPath: string) => invoke({}, 's', ['/log'], dir, {
    resume: true, resumeLocalPath
  })
  expect(await retry(join(root, 'outside'))).toMatchObject({ ok: false })
  expect(events).toEqual([])
  expect(await retry(path)).toMatchObject({ ok: true })
  expect(await finish()).toMatchObject({ status: 'done', localPath: path })
  expect(readFileSync(path).equals(data)).toBe(true)
  expect(server.reads).toEqual([[123, FINGERPRINT_BYTES], [data.length - 3, 3]])
})

it('Bug 13 无原路径时复用同名断点，第二个同名任务避让', async () => {
  const data = seedDownload()
  manager.download('s', ['/log', '/log'], dir, { resume: true })
  await finish()
  expect(server.reads).toContainEqual([123, FINGERPRINT_BYTES])
  expect(readFileSync(local).equals(data)).toBe(true)
  expect(readFileSync(local + ' (1)').equals(data)).toBe(true)
})

it('Bug 13 新下载避开断点，手动重试只读指纹和剩余字节', async () => {
  const data = seedDownload()
  manager.download('s', ['/log'], dir)
  expect(await finish()).toMatchObject({ status: 'done', localPath: local + ' (1)' })
  expect(readFileSync(local + ' (1)').equals(data)).toBe(true)
  expect(readFileSync(local + '.part').equals(data.subarray(0, -3))).toBe(true)
  server.reads.length = 0
  manager.download('s', ['/log'], dir, { resume: true, resumeLocalPath: local })
  expect(await finish()).toMatchObject({ status: 'done', localPath: local })
  expect(server.reads).toEqual([[123, FINGERPRINT_BYTES], [data.length - 3, 3]])
  expect(readFileSync(local).equals(data)).toBe(true)
  expect(readdirSync(dir).sort()).toEqual(['log', 'log (1)'])
})

it('Bug 13 重试使用原编号路径，指纹不符回退全量下载', async () => {
  const path = local + ' (2)'
  const data = seedDownload(path)
  writeFileSync(path + '.part', 'bad')
  manager.download('s', ['/log'], dir, { resume: true, resumeLocalPath: path })
  expect(await finish()).toMatchObject({ status: 'done', localPath: path })
  expect(server.reads).toEqual([[0, 3], [0, data.length]])
  expect(readFileSync(path).equals(data)).toBe(true)
})

it('Bug 13 已有成品和在途目标均不可覆盖', async () => {
  const data = seedDownload()
  writeFileSync(local, 'original')
  manager.download('s', ['/log'], dir, { resume: true, resumeLocalPath: local })
  manager.download('s', ['/log'], dir, { resume: true })
  await finish()
  expect(readFileSync(local, 'utf8')).toBe('original')
  expect(readFileSync(local + '.part').equals(data.subarray(0, -3))).toBe(true)
  for (const n of [1, 2]) expect(readFileSync(local + ' (' + n + ')').equals(data)).toBe(true)
})

it('Bug 13 拦截穿越、同前缀兄弟目录和目录本身', () => {
  for (const path of [dir + sep + '..' + sep + 'log', join(dir + '-other', 'log'), dir]) {
    expect(() => manager.download('s', ['/log'], dir, { resume: true, resumeLocalPath: path }))
      .toThrow('续传')
  }
  expect(events).toEqual([])
})

it('Bug 14 写句柄关闭报告断线，上传失败且不重试提交', async () => {
  writeFileSync(local, 'abcdefgh')
  const recover = vi.spyOn(SftpChannelPool.prototype, 'recoverChannel').mockResolvedValue(server.sftp)
  server.channel.close = (_, cb) => cb(new Error('ECONNRESET at close'))
  manager.upload('s', [local], '/')
  expect(await finish()).toMatchObject({ status: 'error', error: 'ECONNRESET at close' })
  expectTerminal('error')
  expect(recover).not.toHaveBeenCalled()
  expect(server.files.size).toBe(0)
})

it('Bug 14 分块写入和新建文本关闭报错时不发布文件，已有文本回滚', async () => {
  const { files, channel, sftp } = server
  const error = new Error('disk full at close')
  channel.close = (_, cb) => cb(error)
  await expect(writeRemoteChunked(sftp, '/log', Buffer.from('new'))).rejects.toThrow(error)
  await expect(manager.writeText('s', '/log', 'new')).rejects.toThrow(error)
  expect(files.size).toBe(0)
  files.set('/log', Buffer.from('old'))
  let failed = false
  channel.close = (handle, cb) => {
    if (handle.toString() === '/log' && !failed) {
      failed = true
      return cb(error)
    }
    cb(null)
  }
  await expect(manager.writeText('s', '/log', 'new')).rejects.toThrow(error)
  expect(files.get('/log')?.toString()).toBe('old')
  // 回滚成功后必须清理临时备份，不留 .portix-bak-* 垃圾文件
  expect([...files.keys()]).toEqual(['/log'])
})

it('Bug 14 服务器永不回复关闭时按元数据超时失败', async () => {
  vi.useFakeTimers()
  server.channel.close = vi.fn()
  const write = writeRemoteChunked(server.sftp, '/log', Buffer.from('data'))
  const rejected = expect(write).rejects.toThrow('关闭远端写入文件')
  await vi.advanceTimersByTimeAsync(META_TIMEOUT_MS - 1)
  expect(server.files.size).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  await rejected
  expect(server.files.size).toBe(0)
})

it('Kimi 二审加固：覆盖上传进入备份改名临界区后拒绝取消，确保回滚失败不被吞掉', async () => {
  server.files.set('/log', Buffer.from('original'))
  writeFileSync(local, 'replacement')
  let cancelInsideBackup: boolean | undefined
  const origRename = server.channel.rename
  server.channel.rename = (from, to, cb) => {
    if (from === '/log' && to.includes('.portix-bak-')) {
      cancelInsideBackup = manager.cancelTransfer(taskId)
    }
    if (from.endsWith('.part') || from.includes('.portix-bak-')) {
      return cb(new Error('rename refused'))
    }
    origRename(from, to, cb)
  }
  const [taskId] = manager.upload('s', [local], '/')
  const end = await finish()
  expect(cancelInsideBackup).toBe(false)
  expect(end.status).toBe('error')
  expect(end.error).toContain('请从 /log.portix-bak-')
  expectTerminal('error')
})
