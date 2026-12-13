import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, truncateSync, unlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, posix } from 'node:path'
import { EventEmitter } from 'node:events'
import type { Client, SFTPWrapper } from 'ssh2'
import { shellWalkRemote, shellWriteText } from '../../src/main/ssh/shellFs'
import {
  transferDownloadShell, transferDownloadShellDir, transferUploadShell
} from '../../src/main/ssh/sftp/shellTransferOps'
import type { TransferProgressEvent } from '@shared/types'
import { transferDownload } from '../../src/main/ssh/sftp/downloadOps'
import { transferDownloadDir } from '../../src/main/ssh/sftp/folderTransferOps'
import { uniqueLocalPath } from '../../src/main/ssh/sftp/pathHelpers'
import { writeRemoteText } from '../../src/main/ssh/sftp/remoteWriteOps'
import { TransferQueue } from '../../src/main/ssh/sftp/transferQueue'
import type { SftpBackendContext, SftpSessionManager } from '../../src/main/ssh/sftp/types'
import { transferUpload } from '../../src/main/ssh/sftp/uploadOps'

vi.mock('../../src/main/ssh/shellFs/dirOps', () => ({ shellWalkRemote: vi.fn() }))
vi.mock('../../src/main/native', () => ({ encodeText: (value: string) => Buffer.from(value) }))
vi.mock('../../src/main/store/transferRecord', () => ({ recordFromEvent: vi.fn() }))

let root: string
let local: string
let remote: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'portix-transfer-'))
  local = join(root, 'local')
  remote = join(root, 'remote')
  mkdirSync(remote)
})
afterEach(() => rmSync(root, { recursive: true }))

const file = (name: string) => join(remote, name)
const content = (path: string) => readFileSync(path, 'utf8')
const backupFiles = () => readdirSync(remote).filter((name) => name.includes('.portix-bak-'))
const partials = () => readdirSync(remote).filter((name) => name.endsWith('.part'))

type Callback = (error: Error | null, value?: unknown) => void
interface Faults {
  refuseRename?: (from: string, to: string) => boolean
  refuseWrite?: (name: string) => boolean
  refuseStat?: boolean
  shortWrite?: boolean
  size?: number
  onOpen?: () => void
}

// 单文件直接落盘。另用区分大小写的 POSIX 路径表模拟 Windows 无法创建的远端名称。
function server(faults: Faults = {}, tree = new Map<string, string | null>()) {
  const bytes = (name: string) => tree.has(name) ? Buffer.from(tree.get(name)!) : readFileSync(file(name))
  const opened = new Set<string>()
  const sftp = {
    stat(name: string, cb: Callback) {
      if (faults.refuseStat) return cb(new Error('Permission denied'))
      cb(null, statSync(file(name)))
    },
    readFile(name: string, cb: Callback) {
      cb(null, bytes(name))
    },
    open(name: string, mode: string, cb: Callback) {
      faults.onOpen?.()
      if (mode === 'w') writeFileSync(file(name), '')
      opened.add(name)
      cb(null, Buffer.from(name))
    },
    close(handle: Buffer, cb: Callback) {
      opened.delete(handle.toString())
      cb(null)
    },
    fstat(handle: Buffer, cb: Callback) {
      cb(null, { isFile: () => true, size: faults.size ?? bytes(handle.toString()).length })
    },
    read(handle: Buffer, buf: Buffer, offset: number, length: number, pos: number, cb: Callback) {
      const source = bytes(handle.toString())
      cb(null, source.subarray(pos, pos + length).copy(buf, offset))
    },
    write(handle: Buffer, buf: Buffer, offset: number, length: number, pos: number, cb: Callback) {
      const name = handle.toString()
      if (faults.refuseWrite?.(name)) return cb(new Error('disk full'))
      if (faults.shortWrite) length = Math.min(length, 3)
      const old = bytes(name)
      const next = Buffer.alloc(Math.max(old.length, pos + length))
      old.copy(next)
      buf.copy(next, pos, offset, offset + length)
      writeFileSync(file(name), next)
      cb(null)
    },
    unlink(name: string, cb: Callback) {
      unlinkSync(file(name))
      cb(null)
    },
    rename(from: string, to: string, cb: Callback) {
      if (faults.refuseRename?.(from, to)) return cb(new Error('rename denied'))
      renameSync(file(from), file(to))
      cb(null)
    },
    readdir(dir: string, cb: Callback) {
      const entries = [...tree].filter(([name]) => posix.dirname(name) === dir)
      cb(null, entries.map(([name, data]) => ({
        filename: posix.basename(name),
        attrs: { isDirectory: () => data === null, isSymbolicLink: () => false }
      })))
    }
  } as unknown as SFTPWrapper
  const ctx = {
    resolveBackend: async () => 'sftp', getSftp: async () => sftp
  } as unknown as SftpBackendContext
  return { sftp, ctx, opened }
}

function transfer(
  sftp: SFTPWrapper,
  direction: 'upload' | 'download',
  name: string,
  dir = false,
  client?: Client
) {
  const sessions = { list: () => [] } as unknown as SftpSessionManager
  const queue = new TransferQueue(sessions, async () => sftp)
  const run = dir ? transferDownloadDir : direction === 'upload' ? transferUpload : transferDownload
  const runShell = dir ? transferDownloadShellDir
    : direction === 'upload' ? transferUploadShell : transferDownloadShell
  return new Promise<TransferProgressEvent>((resolve) => {
    queue.setProgressHandler((event) => {
      if (event.status === 'error' || event.status === 'done') resolve(event)
    })
    queue.enqueue(
      (ctl) => client
        ? runShell(client, ctl, 'task', (event) => queue.emit(event))
        : run(sftp, ctl, 'task', (event) => queue.emit(event)),
      'session', 'task', direction, local, name
    )
  })
}

function seed(name: string) {
  writeFileSync(file(name), 'original')
  writeFileSync(file(name + '.bak'), 'my backup')
  writeFileSync(local, 'replacement')
}

it('拒绝改名但允许删除时，停止覆盖并保留原件及用户备份', async () => {
  seed('config.ini')
  const { sftp } = server({ refuseRename: () => true })
  const result = await transfer(sftp, 'upload', 'config.ini')
  expect(result.status).toBe('error')
  expect(content(file('config.ini'))).toBe('original')
  expect(content(file('config.ini.bak'))).toBe('my backup')
  expect(readdirSync(remote).sort()).toEqual(['config.ini', 'config.ini.bak'])
  expect(result.error).toContain('备份')
})

it.each([false, true])('提交失败后尝试恢复，恢复失败时报告可用副本（拒绝恢复=%s）', async (failRestore) => {
  seed('config.ini')
  const { sftp } = server({ refuseRename: (from) => from.endsWith('.part') ||
    (failRestore && from.includes('.portix-bak-')) })
  const result = await transfer(sftp, 'upload', 'config.ini')
  expect(result.status).toBe('error')
  expect(content(file('config.ini.bak'))).toBe('my backup')
  expect(partials()).toEqual([])
  if (failRestore) {
    expect(backupFiles()).toHaveLength(1)
    expect(content(file(backupFiles()[0]))).toBe('original')
    expect(result.error).toContain(backupFiles()[0])
  } else {
    expect(backupFiles()).toEqual([])
    expect(content(file('config.ini'))).toBe('original')
  }
})

it('覆盖上传成功后清理自己的随机备份', async () => {
  seed('config.ini')
  const result = await transfer(server().sftp, 'upload', 'config.ini')
  expect(result.status).toBe('done')
  expect(content(file('config.ini'))).toBe('replacement')
  expect(content(file('config.ini.bak'))).toBe('my backup')
  expect(readdirSync(remote)).toHaveLength(2)
})

it('保存文本保留用户原始 .bak 并清理临时副本', async () => {
  seed('a.txt')
  await writeRemoteText(server().ctx, 's', 'a.txt', '新内容')
  expect(content(file('a.txt'))).toBe('新内容')
  expect(content(file('a.txt.bak'))).toBe('my backup')
  expect(backupFiles()).toEqual([])
})

it('写入前属性查询或备份失败会停止，正文失败恢复被截断的原文', async () => {
  seed('a.txt')
  let failed = false
  for (const faults of [
    { refuseStat: true },
    { refuseWrite: (name: string) => name.includes('.portix-bak-') },
    {
      refuseWrite(name: string) {
        if (name !== 'a.txt' || failed) return false
        failed = true
        return true
      }
    }
  ]) {
    const { ctx, opened } = server(faults)
    await expect(writeRemoteText(ctx, 's', 'a.txt', 'new')).rejects.toThrow()
    expect(opened.size).toBe(0)
    expect(content(file('a.txt'))).toBe('original')
    expect(content(file('a.txt.bak'))).toBe('my backup')
  }
  expect(failed).toBe(true)
})

it.each(['upload', 'download'] as const)('%s 提前结束保留 3/8 错误进度，续传偏移计入实际大小', async (direction) => {
  const upload = direction === 'upload'
  if (upload) writeFileSync(local, 'abcdefgh')
  else {
    writeFileSync(file('a'), 'abc')
    writeFileSync(local + '.part', 'ab')
  }
  const { sftp, opened } = server(upload ? { onOpen: () => truncateSync(local, 3) } : { size: 8 })
  const result = await transfer(sftp, direction, 'a')
  expect(result).toMatchObject({ status: 'error', transferred: 3, total: 8 })
  expect(existsSync(upload ? file('a') : local)).toBe(false)
  expect(existsSync(local + '.part')).toBe(false)
  expect(partials()).toEqual([])
  expect(opened.size).toBe(0)
})

it.each(['upload', 'download'] as const)('%s 正常提交 0 字节文件', async (direction) => {
  const upload = direction === 'upload'
  writeFileSync(upload ? local : file('empty'), '')
  const result = await transfer(server().sftp, direction, 'empty')
  expect(result).toMatchObject({ status: 'done', transferred: 0, total: 0 })
  expect(statSync(upload ? file('empty') : local).size).toBe(0)
})

it('远端返回写入成功但临时文件只有 3 字节，禁止覆盖原件', async () => {
  seed('config.ini')
  writeFileSync(local, 'abcdefgh')
  const result = await transfer(server({ shortWrite: true }).sftp, 'upload', 'config.ini')
  expect(result).toMatchObject({ status: 'error', transferred: 3, total: 8 })
  expect(content(file('config.ini'))).toBe('original')
  expect(partials()).toEqual([])
})

it('批内分配折叠大小写，也避开在途临时文件', () => {
  const allocated = new Set<string>()
  expect(basename(uniqueLocalPath(root, 'A.txt', allocated))).toBe('A.txt')
  expect(basename(uniqueLocalPath(root, 'a.txt', allocated))).toBe('a (1).txt')
  expect(basename(uniqueLocalPath(root, 'A.txt.part', allocated))).toBe('A.txt (1).part')
})

it.each(['sftp', 'shell'])('%s 目录下载保留大小写和清洗冲突的文件、子目录及嵌套内容', async (backend) => {
  const entries = [
    ['A.txt', 'A.txt'], ['a.txt', 'a (1).txt'],
    ['a:b.txt', 'a_b.txt'], ['a?b.txt', 'a_b (1).txt'],
    ['Logs', 'Logs'], ['logs', 'logs (1)'], ['a:b', 'a_b'], ['a?b', 'a_b (1)']
  ]
  const tree = new Map<string, string | null>()
  for (const [name] of entries) {
    if (name.endsWith('.txt')) tree.set('/root/' + name, name)
    else {
      tree.set('/root/' + name, null)
      tree.set('/root/' + name + '/item', name)
    }
  }
  const client = backend === 'shell' ? shellServer({}, tree) : undefined
  const result = await transfer(server({}, tree).sftp, 'download', '/root', true, client)
  expect(result).toMatchObject({ status: 'done', transferred: 8, total: 8 })
  expect(readdirSync(local).sort()).toEqual(entries.map(([, target]) => target).sort())
  for (const [name, target] of entries) {
    const path = name.endsWith('.txt') ? join(local, target) : join(local, target, 'item')
    expect(content(path)).toBe(name)
  }
})

// 模拟 SSH 通道的 stdin、退出码和背压，仍经过真正的 execChannel 与文件提交逻辑。
function shellServer(
  faults: { short?: boolean; failWrite?: boolean; refuseRename?: boolean } = {},
  tree = new Map<string, string | null>()
): Client {
  if (tree.size) {
    vi.mocked(shellWalkRemote).mockResolvedValueOnce([...tree].map(([name, data]) => ({
      remotePath: name,
      relPath: name.slice('/root/'.length),
      size: data?.length ?? 0,
      isDir: data === null
    })))
  }
  return {
    exec(cmd: string, callback: (error: null, channel: EventEmitter) => void) {
      const [name, target] = [...cmd.matchAll(/'([^']*)'/g)].map((match) => match[1])
      const bytes = () => tree.has(name) ? Buffer.from(tree.get(name)!) : readFileSync(file(name))
      const chunks: Buffer[] = []
      const channel = Object.assign(new EventEmitter(), {
        stderr: new EventEmitter(),
        write(data: Buffer) {
          chunks.push(data)
          setImmediate(() => channel.emit('drain'))
          return false
        },
        end() {
          const data = Buffer.concat(chunks)
          writeFileSync(file(name), faults.short || faults.failWrite ? data.subarray(0, 3) : data)
          channel.emit('close', faults.failWrite ? 1 : 0)
        },
        close: () => channel.emit('close', null)
      })
      callback(null, channel)
      if (cmd.startsWith('cat > ')) return
      if (cmd.startsWith('wc -c')) channel.emit('data', Buffer.from(String(bytes().length)))
      else if (cmd.startsWith('cat -- ')) channel.emit('data', faults.short ? bytes().subarray(0, 3) : bytes())
      else if (cmd.startsWith('[ -e ')) return void channel.emit('close', existsSync(file(name)) ? 0 : 1)
      else if (cmd.startsWith('mv -f -- ')) {
        if (faults.refuseRename) return void channel.emit('close', 1)
        renameSync(file(name), file(target))
      } else if (cmd.startsWith('cp -f -- ') || cmd.startsWith("cat '")) {
        writeFileSync(file(target), bytes())
      } else if (cmd.startsWith('rm -f -- ')) {
        if (existsSync(file(name))) unlinkSync(file(name))
      } else throw new Error('Unhandled command ' + cmd)
      channel.emit('close', 0)
    }
  } as unknown as Client
}

it('Shell 保存既有备份和正文，写入失败仍可恢复', async () => {
  seed('a.txt')
  writeFileSync(file('a.txt.swb-bak'), 'legacy')
  await shellWriteText(shellServer(), 'a.txt', Buffer.from('first edit'))
  expect(content(file('a.txt'))).toBe('first edit')
  expect(backupFiles()).toEqual([])
  await expect(shellWriteText(shellServer({ failWrite: true }), 'a.txt', Buffer.from('second')))
    .rejects.toThrow('写入')
  expect(content(file('a.txt'))).toBe('first edit')
  expect(content(file('a.txt.bak'))).toBe('my backup')
  expect(content(file('a.txt.swb-bak'))).toBe('legacy')
})

it('Shell 拒绝改名时保留原件和用户备份，成功覆盖后移除临时文件', async () => {
  seed('config.ini')
  const { sftp } = server()
  const attempt = (client: Client) => transfer(sftp, 'upload', 'config.ini', false, client)
  expect((await attempt(shellServer({ refuseRename: true }))).status).toBe('error')
  expect(content(file('config.ini'))).toBe('original')
  expect((await attempt(shellServer())).status).toBe('done')
  expect(content(file('config.ini'))).toBe('replacement')
  expect(content(file('config.ini.bak'))).toBe('my backup')
  expect(readdirSync(remote)).toHaveLength(2)
})

it.each(['upload', 'download'] as const)('Shell %s 退出码为零也要核实传输长度', async (direction) => {
  writeFileSync(direction === 'upload' ? local : file('a'), 'abcdefgh')
  const result = await transfer(server().sftp, direction, 'a', false, shellServer({ short: true }))
  expect(result).toMatchObject({ status: 'error', transferred: 3, total: 8 })
  expect(existsSync(direction === 'upload' ? file('a') : local)).toBe(false)
  expect(existsSync(local + '.part')).toBe(false)
  expect(readdirSync(remote).some((name) => name.endsWith('.swb-part'))).toBe(false)
})

it('保存与回滚均失败时，报告仍含原文的独立备份', async () => {
  seed('a.txt')
  const { ctx } = server({ refuseWrite: (name) => name === 'a.txt' })
  const result = writeRemoteText(ctx, 's', 'a.txt', 'new')
  await expect(result).rejects.toThrow('手动恢复')
  expect(backupFiles()).toHaveLength(1)
  const backup = backupFiles()[0]
  await expect(result).rejects.toThrow(backup)
  expect(content(file(backup))).toBe('original')
  expect(content(file('a.txt.bak'))).toBe('my backup')
})

it.each(['upload', 'download'] as const)('Shell %s 正常处理空文件', async (direction) => {
  const upload = direction === 'upload'
  writeFileSync(upload ? local : file('empty'), '')
  const result = await transfer(server().sftp, direction, 'empty', false, shellServer())
  expect(result).toMatchObject({ status: 'done', transferred: 0, total: 0 })
  expect(statSync(upload ? file('empty') : local).size).toBe(0)
})
