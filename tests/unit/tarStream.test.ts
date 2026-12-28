import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { Client, SFTPWrapper } from 'ssh2'
import { TransferCancelledError } from '../../src/main/ssh/sftp/errors'
import { transferDownloadDir, transferUploadDir } from '../../src/main/ssh/sftp/folderTransferOps'
import { transferDownloadShellDir, transferUploadShellDir } from '../../src/main/ssh/sftp/shellTransferOps'
import { decodeHeader, encodeHeader } from '../../src/main/ssh/sftp/tarCodec'
import { downloadFolderTar, pipeCommand, probeTarCaps, uploadFolderTar } from '../../src/main/ssh/sftp/tarStream'
import { wake } from '../../src/main/ssh/sftp/transferHelpers'
import type { TransferControl } from '../../src/main/ssh/sftp/types'

let root: string
let local: string
let remote: string
const mtime = 1700000123
const eof = Buffer.alloc(1024)
const names = ['a', 'b', 'c', 'd']

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'portix-tar-'))
  local = join(root, 'local')
  remote = join(root, 'remote')
  await fs.mkdir(local)
  await fs.mkdir(remote)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

function control(direction: 'upload' | 'download' = 'download'): TransferControl {
  return {
    direction, localPath: local, remotePath: '/target', sessionId: 's',
    transferred: 0, total: 0, unit: 'files', paused: false, cancelled: false,
    halt: false, keepRoot: true, holding: true, force: true, waiters: []
  }
}

function head(name: string, type = '0', size = 0): Buffer {
  return encodeHeader({ name, type, size, mtime, mode: 0o754 })
}

class Channel extends Duplex {
  stderr = new PassThrough()
  chunks: Buffer[] = []

  constructor() {
    super({ autoDestroy: false, emitClose: false })
  }

  _read(): void {}

  _write(chunk: Buffer, _: string, done: () => void): void {
    this.chunks.push(chunk)
    done()
  }

  finishRemote(data: Buffer, code = 0): void {
    for (let i = 0; i < data.length; i += 317) this.push(data.subarray(i, i + 317))
    this.push(null)
    setImmediate(() => this.emit('close', code))
  }
}

function ssh(run: (channel: Channel, command: string) => void, caps = '1 0') {
  const exec = vi.fn((command: string, cb: (err: null, ch: Channel) => void) => {
    const ch = new Channel()
    cb(null, ch)
    if (command.includes('command -v tar')) ch.finishRemote(Buffer.from(caps + '\n'))
    else run(ch, command)
  })
  return { client: { exec } as unknown as Client, exec }
}

function download(data: Buffer, code = 0, gzip = false, ctl = control()) {
  const { client } = ssh(ch => ch.finishRemote(data, code))
  return downloadFolderTar(client, ctl, 'task', vi.fn(), gzip)
}

it.each([true, false])('目录流往返 gzip=%s，保留中文、空目录、长路径、权限和时间', async gzip => {
  const folder = '甲'.repeat(25)
  const nested = folder + '/' + '乙'.repeat(18)
  const long = '长'.repeat(36) + '.txt'
  const bytes = Buffer.alloc(210123, 87)
  const rel = nested + '/' + long
  await fs.mkdir(join(local, nested), { recursive: true })
  await fs.mkdir(join(local, '空目录'))
  await fs.writeFile(join(local, rel), bytes)
  await fs.utimes(join(local, rel), mtime, mtime)
  let archive = Buffer.alloc(0)
  const { client, exec } = ssh((ch, cmd) => {
    if (cmd.includes('tar -xf')) {
      ch.on('finish', () => {
        archive = Buffer.concat(ch.chunks)
        ch.finishRemote(Buffer.alloc(0))
      })
    } else ch.finishRemote(archive)
  }, gzip ? '1 1' : '1 0')
  const emit = vi.fn()
  const up = control('upload')
  await transferUploadShellDir(client, up, 'up', emit)
  expect(up).toMatchObject({ unit: 'bytes', transferred: bytes.length, total: bytes.length })
  expect(emit).toHaveBeenCalledWith(expect.objectContaining({
    unit: 'bytes', speedBps: expect.any(Number), transferred: bytes.length
  }))
  const raw = gzip ? gunzipSync(archive) : archive
  expect(raw.includes(Buffer.from('path=' + rel))).toBe(true)
  expect(decodeHeader(head(nested))).toMatchObject({ name: nested, mode: 0o754, mtime })
  const down = control()
  down.localPath = remote
  await transferDownloadShellDir(client, down, 'down', emit)
  expect(exec).toHaveBeenCalledTimes(3)
  if (gzip) {
    expect(archive[8]).toBe(4)
    expect(exec.mock.calls[1][0]).toContain("(gzip -d -c) 4>&-; printf 'L=%s\\n' \"$?\" >&4")
    expect(exec.mock.calls[1][0]).toContain("(tar -xf - -C '/target') 4>&- >&3; printf 'R=%s\\n' \"$?\" >&4")
    expect(exec.mock.calls[2][0]).toContain("(gzip -1 -c) 4>&- >&3; printf 'R=%s\\n' \"$?\" >&4")
  }
  expect(down).toMatchObject({ unit: 'bytes', transferred: bytes.length, total: bytes.length })
  expect(await fs.readFile(join(remote, rel))).toEqual(bytes)
  expect((await fs.stat(join(remote, rel))).mtimeMs).toBe(mtime * 1000)
  expect(await fs.readdir(join(remote, '空目录'))).toEqual([])
})

it('仅在探测正常完成 (done) 时缓存结果，瞬时 error/timeout 不毒化缓存', async () => {
  // 1. 瞬时 exec 失败不缓存：下次调用重新探测并恢复成功
  let attempt = 0
  const exec = vi.fn((_cmd: string, cb: (err: Error | null, ch?: Channel) => void) => {
    attempt += 1
    if (attempt === 1) return cb(new Error('MaxSessions transient'))
    const ch = new Channel()
    cb(null, ch)
    ch.finishRemote(Buffer.from('1 1\n'))
  })
  const client = { exec } as unknown as Client
  expect(await probeTarCaps(client)).toEqual({ tar: false, gzip: false })
  expect(await probeTarCaps(client)).toEqual({ tar: true, gzip: true })
  // 成功 (status === 'done') 后结果被缓存
  expect(await probeTarCaps(client)).toEqual({ tar: true, gzip: true })
  expect(exec).toHaveBeenCalledTimes(2)
})

it('下载期间取消立即销毁通道，并清除未提交文件', async () => {
  const ctl = control()
  let channel: Channel
  const { client } = ssh(ch => {
    channel = ch
    ch.push(Buffer.concat([head('partial', '0', 8000), Buffer.alloc(1500)]))
  })
  const task = downloadFolderTar(client, ctl, 'd', vi.fn(), false)
  await vi.waitFor(() => expect(ctl.transferred).toBe(1500))
  ctl.abortStream!()
  expect(channel!.destroyed).toBe(true)
  await expect(task).rejects.toBeInstanceOf(TransferCancelledError)
  expect(await fs.readdir(local)).toEqual([])
  expect(ctl.abortStream).toBeUndefined()
})

it('上传暂停后取消立即关通道', async () => {
  const ctl = control('upload')
  const full = join(local, 'data')
  await fs.writeFile(full, Buffer.alloc(500000))
  let channel: Channel
  const { client } = ssh(ch => {
    channel = ch
    ctl.paused = true
  })
  const task = uploadFolderTar(client, ctl, 'u', vi.fn(), '/dir',
    { files: [{ rel: 'data', full }], dirs: [] }, false)
  await vi.waitFor(() => expect(ctl.waiters.length).toBeGreaterThan(0))
  expect(ctl.transferred).toBe(0)
  ctl.abortStream!()
  expect(channel!.destroyed).toBe(true)
  await expect(task).rejects.toBeInstanceOf(TransferCancelledError)
})

it('暂停解包直至恢复', async () => {
  const ctl = control()
  ctl.paused = true
  const task = download(Buffer.concat([head('file'), eof]), 0, false, ctl)
  await vi.waitFor(() => expect(ctl.waiters.length).toBe(1))
  expect(await fs.readdir(local)).toEqual([])
  ctl.paused = false
  wake(ctl)
  await task
  expect(await fs.readdir(local)).toEqual(['file'])
})

const bad = head('bad')
bad[0] ^= 1
it.each([
  ['穿越', head('../evil')], ['绝对路径', head('/etc/passwd')],
  ['反斜线穿越', head('..\\evil')], ['盘符穿越', head('C:/../evil')],
  ['空名', head('')], ['坏校验和', bad],
  ['PAX 穿越', head('../' + 'a'.repeat(120))]
] as const)('拒绝%s且禁止回退', async (_, block) => {
  const task = download(Buffer.concat([head('first'), block, eof]))
  await expect(task).rejects.toBeInstanceOf(Error)
  await expect(task).rejects.not.toHaveProperty('canFallbackToSftp')
  expect(await fs.readdir(local)).toEqual([])
  expect(await fs.readdir(root)).toEqual(['local', 'remote'])
})

it.each([
  ['盘符非穿越名', head('C:/x')],
  ['非穿越反斜线', head('dir/a\\b')],
  ['字符设备', head('dev', '3')],
  ['块设备', head('blk', '4')],
  ['FIFO', head('pipe', '6')],
  ['全局PAX', head('pax', 'g')],
  ['GNU长链接K（先于路径校验）', head('/abs/or\\weird', 'K')]
] as const)('特殊条目或 Windows 不兼容名 %s 抛出 TarUnavailableError 允许回退', async (_, block) => {
  const task = download(Buffer.concat([head('first'), block, eof]))
  await expect(task).rejects.toMatchObject({ canFallbackToSftp: true })
  expect(await fs.readdir(local)).toEqual([])
  expect(await fs.readdir(root)).toEqual(['local', 'remote'])
})

it('GNU.sparse PAX 记录抛出 TarUnavailableError 允许回退', async () => {
  const paxLine = '22 GNU.sparse.major=1\n'
  const paxData = Buffer.from(paxLine, 'utf8')
  const pad = Buffer.alloc((512 - (paxData.length % 512)) % 512)
  const paxHeader = head('PaxHeader', 'x', paxData.length)
  const task = download(Buffer.concat([paxHeader, paxData, pad, head('sparse.img'), eof]))
  await expect(task).rejects.toMatchObject({ canFallbackToSftp: true })
  expect(await fs.readdir(local)).toEqual([])
})

it('commit() 跳过负 mtime 且容忍 utimes 失败不中途中断', async () => {
  const pre1970 = encodeHeader({ name: 'old.txt', type: '0', size: 0, mtime: -86400, mode: 0o644 })
  const utimesSpy = vi.spyOn(fs, 'utimes').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }))
  await download(Buffer.concat([pre1970, head('ok1'), head('ok2'), eof]))
  expect((await fs.readdir(local)).sort()).toEqual(['ok1', 'ok2', 'old.txt'])
  // pre-1970 文件跳过 utimes，仅对非负 mtime 文件调用且失败不中止提交
  expect(utimesSpy).toHaveBeenCalledTimes(2)
})

it.each([1, 513, 1024, 1536, 2047])('拒绝截断至 %i 字节的归档', async length => {
  const data = Buffer.concat([head('a', '0', 512), Buffer.alloc(512), eof])
  await expect(download(data.subarray(0, length))).rejects.toThrow(/截断/)
  expect(await fs.readdir(local)).toEqual([])
})

it('完整 gzip 后远端非零退出仍不发布，且抛出 TarUnavailableError 允许回退 SFTP', async () => {
  const data = gzipSync(Buffer.concat([head('a'), eof]))
  const task = download(data, 1, true)
  await expect(task).rejects.toMatchObject({ canFallbackToSftp: true, message: expect.stringMatching(/exit 1/) })
  expect(await fs.readdir(local)).toEqual([])
})

it('按 Windows 文件名规则避开冲突', async () => {
  await download(Buffer.concat([head('CON'), head('foo?'), head('FOO*'), eof]))
  expect((await fs.readdir(local)).sort()).toEqual(['FOO_ (1)', '_CON', 'foo_'])
})

async function send(_client: unknown, source: string, target: string) {
  await fs.copyFile(source, join(remote, basename(target)))
}

async function receive(_client: unknown, source: string, target: string) {
  await fs.copyFile(join(remote, basename(source)), target)
}

vi.mock('../../src/main/ssh/sftp/uploadOps', () => ({
  uploadFileChunked: (s: unknown, _ctl: unknown, from: string, to: string) => send(s, from, to)
}))
vi.mock('../../src/main/ssh/sftp/downloadOps', () => ({
  downloadFileChunked: (s: unknown, _ctl: unknown, from: string, to: string) => receive(s, from, to)
}))
vi.mock('../../src/main/ssh/shellFs', () => ({
  shellUploadFile: send,
  shellDownloadFile: receive,
  shellMkdir: vi.fn(),
  shellWalkRemote: () => names.map(relPath => ({ relPath, remotePath: '/target/' + relPath }))
}))

const sftp = {
  stat: (_path: string, cb: (err: null, stat: object) => void) => cb(null, { isFile: () => false }),
  readdir: (_path: string, cb: (err: null, files: object[]) => void) => cb(null, names.map(filename => ({
    filename, attrs: { isDirectory: () => false, isSymbolicLink: () => false }
  })))
} as unknown as SFTPWrapper

for (const shell of [true, false]) {
  const backend = shell ? 'ShellFS' : 'SFTP'
  async function run(client: Client, ctl: TransferControl) {
    if (shell) {
      const transfer = ctl.direction === 'upload' ? transferUploadShellDir : transferDownloadShellDir
      await transfer(client, ctl, 'task', vi.fn())
    } else {
      const transfer = ctl.direction === 'upload' ? transferUploadDir : transferDownloadDir
      await transfer(sftp, ctl, 'task', vi.fn(), undefined, client)
    }
    expect(ctl).toMatchObject({ transferred: 4, total: 4, unit: 'files' })
  }

  it.each(['1', '2'])(backend + ' 遇链接 %s 清理并回退下载', async type => {
    const data = Buffer.concat([head('a'), head('link', type), eof])
    await expect(download(data)).rejects.toMatchObject({ canFallbackToSftp: true })
    for (const name of names) await fs.writeFile(join(remote, name), name)
    const { client } = ssh(ch => ch.finishRemote(data))
    await run(client, control())
    expect(await fs.readdir(local)).toEqual(names)
    for (const name of names) expect(await fs.readFile(join(local, name), 'utf8')).toBe(name)
  })

  it.each([0, 127, 2])(backend + ' 无 tar 或启动失败 %i 后逐文件上传下载', async code => {
    const { client, exec } = ssh(ch => {
      if (code === 2) ch.stderr.write('tar: unrecognized option')
      ch.finishRemote(Buffer.alloc(0), code)
    }, code ? '1 0' : '0 0')
    for (const name of names) await fs.writeFile(join(local, name), name + '内容')
    await run(client, control('upload'))
    for (const name of names) await fs.unlink(join(local, name))
    await run(client, control())
    expect(exec).toHaveBeenCalledTimes(code ? 3 : 1)
    for (const name of names) expect(await fs.readFile(join(local, name), 'utf8')).toBe(name + '内容')
  })
}

it('压缩管道中 tar 启动失败，gzip 空包仍能回退', async () => {
  await expect(download(gzipSync(Buffer.alloc(0)), 2, true))
    .rejects.toMatchObject({ canFallbackToSftp: true })
  await expect(download(gzipSync(Buffer.alloc(0)), 0, true)).rejects.toThrow(/截断/)
  await expect(download(Buffer.alloc(0), 1)).rejects.toMatchObject({ canFallbackToSftp: true })
  expect(await fs.readdir(local)).toEqual([])
})

it('损坏的 gzip 尾部禁止提交或回退', async () => {
  const data = gzipSync(Buffer.concat([head('a'), eof]))
  const task = download(data.subarray(0, -3), 0, true)
  await expect(task).rejects.toBeInstanceOf(Error)
  await expect(task).rejects.not.toHaveProperty('canFallbackToSftp')
  expect(await fs.readdir(local)).toEqual([])
})

it('上传传完后远端磁盘错误禁止重传', async () => {
  const { client } = ssh(ch => ch.on('finish', () => {
    ch.stderr.write('disk full')
    ch.finishRemote(Buffer.alloc(0), 1)
  }))
  await expect(transferUploadShellDir(client, control('upload'), 'up', vi.fn())).rejects.toThrow('disk full')
})

it.each([[false, 4], [true, 3]] as const)('SFTP force=%s 文件数=%i 跳过探测', async (force, count) => {
  const { client, exec } = ssh(vi.fn())
  for (const name of names.slice(0, count)) await fs.writeFile(join(local, name), name)
  const ctl = control('upload')
  ctl.force = force
  await transferUploadDir(sftp, ctl, 'task', vi.fn(), undefined, client)
  expect(exec).not.toHaveBeenCalled()
  expect(await fs.readdir(remote)).toEqual(names.slice(0, count))
})

function resolvePosixShell(existsFn: (p: string) => boolean): string {
  if (process.platform !== 'win32') return 'sh'
  const sh = [
    'D:\\Git\\usr\\bin\\dash.exe',
    'D:\\Git\\bin\\sh.exe',
    'C:\\Program Files\\Git\\usr\\bin\\dash.exe',
    'C:\\Program Files\\Git\\bin\\sh.exe'
  ].find((c) => existsFn(c))
  if (!sh) throw new Error('未找到可用于测试 pipeCommand 的 POSIX sh/dash')
  return sh
}

it.each([
  [0, 0, 0],
  [0, 2, 2],
  [3, 0, 3],
  [3, 2, 2]
] as const)('pipeCommand 在 POSIX sh 中保留两侧退出码 left=%i right=%i => %i', async (leftRc, rightRc, expected) => {
  const { spawnSync } = await import('node:child_process')
  const { existsSync } = await import('node:fs')
  const sh = resolvePosixShell(existsSync)
  const cmd = pipeCommand(`cat >/dev/null; exit ${leftRc}`, `printf 'out'; exit ${rightRc}`)
  const res = spawnSync(sh, ['-c', cmd], { input: 'hello', encoding: 'utf8' })
  if (res.error) throw res.error
  expect(res.stdout).toBe('out')
  expect(res.status).toBe(expected)
})

it('pipeCommand 外层 mkdir 失败时不落入退出码解析分支', async () => {
  const { spawnSync } = await import('node:child_process')
  const { existsSync } = await import('node:fs')
  const sh = resolvePosixShell(existsSync)
  const cmd = `(exit 7) && ${pipeCommand('exit 0', 'exit 0')}`
  const res = spawnSync(sh, ['-c', cmd], { encoding: 'utf8' })
  if (res.error) throw res.error
  expect(res.status).toBe(7)
})
