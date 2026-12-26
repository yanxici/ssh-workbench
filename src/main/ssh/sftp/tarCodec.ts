import { createReadStream, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { checkpoint } from './transferHelpers'
import type { TransferControl } from './types'

export class TarUnavailableError extends Error {
  readonly canFallbackToSftp = true
}

export interface TarEntry {
  name: string
  size: number
  mtime: number
  mode: number
  type: string
}

export function padding(size: number): number {
  return (512 - (size % 512)) % 512
}

function checksum(buf: Buffer): number {
  return buf.reduce((sum, byte, i) => sum + (i >= 148 && i < 156 ? 32 : byte), 0)
}

function header(entry: TarEntry, prefix = ''): Buffer {
  const buf = Buffer.alloc(512)
  const octal = (offset: number, width: number, value: number): void => {
    const digits = value.toString(8)
    if (!/^[0-7]+$/.test(digits) || digits.length >= width) throw new Error('tar 数值越界')
    buf.write(digits.padStart(width - 1, '0'), offset)
  }
  buf.write(entry.name, 0, 100)
  octal(100, 8, entry.mode & 0o777)
  octal(108, 8, 0)
  octal(116, 8, 0)
  octal(124, 12, entry.size)
  octal(136, 12, entry.mtime)
  buf.write(entry.type, 156, 1)
  buf.write('ustar\0' + '00', 257)
  buf.write(prefix, 345, 155)
  octal(148, 7, checksum(buf))
  buf[155] = 32
  return buf
}

function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`
  const bytes = Buffer.byteLength(body)
  let len = bytes + 1
  while (len !== bytes + String(len).length) len = bytes + String(len).length
  return len + body
}

export function encodeHeader(entry: TarEntry): Buffer {
  let { name, size, mtime } = entry
  let prefix = ''
  let pax = ''
  if (Buffer.byteLength(name) > 100) {
    const split = name.split('/')
    while (split.length > 1 && Buffer.byteLength(split.join('/')) > 100) {
      prefix = [prefix, split.shift()].filter(Boolean).join('/')
    }
    name = split.join('/')
    if (Buffer.byteLength(name) > 100 || Buffer.byteLength(prefix) > 155) {
      pax += paxRecord('path', entry.name)
      name = 'PaxEntry'
      prefix = ''
    }
  }
  if (size > 0o77777777777) {
    pax += paxRecord('size', String(size))
    size = 0
  }
  if (mtime < 0 || mtime > 0o77777777777 || !Number.isInteger(mtime)) {
    pax += paxRecord('mtime', String(mtime))
    mtime = Math.max(0, Math.min(Math.floor(mtime), 0o77777777777))
  }
  const block = header({ ...entry, name, size, mtime }, prefix)
  if (!pax) return block
  const data = Buffer.from(pax)
  return Buffer.concat([
    header({ name: 'PaxHeader', type: 'x', size: data.length, mtime, mode: 0o644 }),
    data, Buffer.alloc(padding(data.length)), block
  ])
}

export function decodeHeader(buf: Buffer): TarEntry {
  const field = (start: number, width: number): string =>
    buf.toString('utf8', start, start + width).split('\0')[0]
  const number = (start: number, width: number): number => {
    if (buf[start] === 0x80) {
      const n = buf.subarray(start + 1, start + width).reduce((v, b) => v * 256 + b, 0)
      if (Number.isSafeInteger(n)) return n
    }
    const digits = field(start, width).trim()
    if (!/^[0-7]+$/.test(digits)) throw new Error('tar 数值无效')
    return parseInt(digits, 8)
  }
  if (number(148, 8) !== checksum(buf)) throw new Error('tar 校验和错误')
  const prefix = field(257, 6) === 'ustar' ? field(345, 155) : ''
  const name = field(0, 100)
  if (!name) throw new Error('tar 空文件名')
  return {
    name: prefix ? prefix + '/' + name : name,
    type: field(156, 1) || '0',
    size: number(124, 12),
    mtime: number(136, 12),
    mode: number(100, 8)
  }
}

export function parsePax(data: Buffer): Partial<TarEntry> {
  const attrs: Partial<TarEntry> = {}
  while (data.length) {
    const space = data.indexOf(32)
    const len = Number(data.toString('ascii', 0, space))
    if (space < 1 || !Number.isSafeInteger(len) || len <= space + 3 ||
        len > data.length || data[len - 1] !== 10) throw new Error('PAX 长度错误')
    const line = data.toString('utf8', space + 1, len - 1)
    const eq = line.indexOf('=')
    if (eq < 1) throw new Error('PAX 字段错误')
    const key = line.slice(0, eq)
    const value = line.slice(eq + 1)
    if (key === 'path') attrs.name = value
    if (key === 'size') {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value)) throw new Error('PAX 大小错误')
      attrs.size = +value
    }
    if (key === 'mtime') {
      if (!/^-?\d+(\.\d+)?$/.test(value)) throw new Error('PAX 时间错误')
      attrs.mtime = +value
    }
    if (key.startsWith('GNU.sparse')) throw new TarUnavailableError('不支持稀疏归档')
    data = data.subarray(len)
  }
  return attrs
}

export interface UploadTree {
  files: Array<{ full: string; rel: string }>
  dirs: string[]
}

export async function scanEntries(ctl: TransferControl, tree: UploadTree): Promise<TarEntry[]> {
  const entries: TarEntry[] = []
  for (const name of [...tree.dirs, ...tree.files.map(f => f.rel)]) {
    await checkpoint(ctl)
    const stat = await fs.lstat(join(ctl.localPath, name))
    const dir = entries.length < tree.dirs.length
    if (dir ? !stat.isDirectory() : !stat.isFile()) throw new Error('上传文件类型已改变')
    entries.push({
      name, mode: stat.mode, type: dir ? '5' : '0',
      mtime: Math.floor(stat.mtimeMs / 1000), size: dir ? 0 : stat.size
    })
  }
  return entries
}

export async function* packTar(
  ctl: TransferControl,
  entries: TarEntry[],
  progress: (bytes: number) => void
): AsyncGenerator<Buffer> {
  for (const entry of entries) {
    await checkpoint(ctl)
    yield encodeHeader(entry)
    if (entry.type === '5') continue
    let remaining = entry.size
    const source: AsyncIterable<Buffer> = createReadStream(join(ctl.localPath, entry.name))
    for await (const chunk of source) {
      await checkpoint(ctl)
      remaining -= chunk.length
      if (remaining < 0) throw new Error('上传文件变大')
      yield chunk
      progress(chunk.length)
    }
    if (remaining) throw new Error('上传文件被截断')
    if (padding(entry.size)) yield Buffer.alloc(padding(entry.size))
  }
  yield Buffer.alloc(1024)
}
