import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import { DOWNLOAD_FILE_LIMIT, MAX_WALK_DEPTH } from './constants'
import { createDownloadAllocator } from './pathHelpers'
import { decodeHeader, padding, parsePax, TarUnavailableError, type TarEntry } from './tarCodec'
import { checkpoint, commitTransfer } from './transferHelpers'
import type { TransferControl } from './types'

function relativeName(name: string, dir: boolean): string {
  if (!name || name.includes('\0') || name.startsWith('/')) {
    throw new Error('tar 路径无效')
  }
  if (name.split(/[/\\]/).some(p => p === '..')) {
    throw new Error('tar 路径越界')
  }
  if (name.includes('\\')) {
    throw new TarUnavailableError('tar 路径含反斜线')
  }
  const parts = name.split('/').filter(p => p !== '.')
  if (dir && parts.at(-1) === '') parts.pop()
  if (parts.some(p => /^[a-z]:/i.test(p))) {
    throw new TarUnavailableError('tar 路径含盘符语法')
  }
  if ((!dir && !parts.length) || parts.some(p => !p)) {
    throw new Error('tar 路径越界')
  }
  if (parts.length > MAX_WALK_DEPTH + 1) throw new Error('tar 目录过深')
  return parts.join('/')
}

export class EmptyTarError extends Error {}

class Reader {
  private started = false
  private chunk: Buffer = Buffer.alloc(0)
  private readonly iterator: AsyncIterator<Buffer>

  constructor(source: AsyncIterable<Buffer>, private readonly ctl: TransferControl) {
    this.iterator = source[Symbol.asyncIterator]()
  }

  private async available(): Promise<boolean> {
    await checkpoint(this.ctl)
    while (!this.chunk.length) {
      const next = await this.iterator.next()
      if (next.done) {
        if (!this.started) throw new EmptyTarError('tar 归档被截断')
        return false
      }
      this.started = true
      this.chunk = next.value
      await checkpoint(this.ctl)
    }
    return true
  }

  async take(size: number): Promise<Buffer> {
    if (!(await this.available())) throw new Error('tar 归档被截断')
    const part = this.chunk.subarray(0, size)
    this.chunk = this.chunk.subarray(part.length)
    return part
  }

  async read(size: number): Promise<Buffer> {
    const buf = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const part = await this.take(size - offset)
      offset += part.copy(buf, offset)
    }
    return buf
  }

  async finish(): Promise<void> {
    if ((await this.read(512)).some(Boolean)) throw new Error('tar 结束标记错误')
    let extra = 0
    while (await this.available()) {
      if (this.chunk.some(Boolean)) throw new Error('tar 尾部数据无效')
      extra += this.chunk.length
      this.chunk = Buffer.alloc(0)
    }
    if (extra % 512) throw new Error('tar 尾部被截断')
  }
}

export class TarExtractor {
  private stage = ''
  private readonly dirs = new Set<string>()
  private readonly files: Array<{ temp: string; target: string; mtime: number }> = []
  private readonly allocate: (name: string) => string
  private readonly seen = new Set<string>()

  constructor(private readonly ctl: TransferControl, private readonly progress: (n: number) => void) {
    this.allocate = createDownloadAllocator(ctl.localPath)
  }

  async extract(source: AsyncIterable<Buffer>): Promise<void> {
    const reader = new Reader(source, this.ctl)
    let attrs: Partial<TarEntry> | undefined
    for (;;) {
      const block = await reader.read(512)
      if (!block.some(Boolean)) {
        if (attrs) throw new Error('tar 扩展头缺少条目')
        await reader.finish()
        return
      }
      const entry = decodeHeader(block)
      if (entry.type === 'x' || entry.type === 'L') {
        if (entry.size > 1024 * 1024) throw new Error('tar 扩展头过大')
        const data = await reader.read(entry.size)
        const fields = entry.type === 'L'
          ? { name: data.toString().replace(/\0$/, '') }
          : parsePax(data)
        attrs = { ...attrs, ...fields }
      } else {
        Object.assign(entry, attrs)
        attrs = undefined
        await this.entry(reader, entry)
      }
      await reader.read(padding(entry.size))
    }
  }

  private async entry(reader: Reader, entry: TarEntry): Promise<void> {
    const { type, size, mtime } = entry
    if (type === '1' || type === '2' || type === 'K') throw new TarUnavailableError('tar 包含链接')
    if (type !== '5' && type !== '0') throw new TarUnavailableError('不支持的 tar 文件类型')
    const name = relativeName(entry.name, type === '5')
    if (this.seen.has(name)) throw new Error('tar 路径重复')
    this.seen.add(name)
    if (this.seen.size > DOWNLOAD_FILE_LIMIT * 2) throw new TarUnavailableError('目录条目过多')
    if (type === '5') {
      if (size) throw new Error('tar 目录长度错误')
      if (name) this.dirs.add(this.allocate(name))
      return
    }
    if (this.files.length >= DOWNLOAD_FILE_LIMIT) throw new TarUnavailableError('文件数超过上限')
    if (!Number.isFinite(new Date(mtime * 1000).getTime())) throw new Error('tar 时间无效')
    if (!this.stage) {
      await fs.mkdir(this.ctl.localPath, { recursive: true })
      this.stage = await fs.mkdtemp(join(this.ctl.localPath, '.tar-'))
    }
    const target = this.allocate(name)
    const temp = join(this.stage, String(this.files.length))
    const file = await fs.open(temp, 'wx')
    try {
      let remaining = size
      while (remaining) {
        const part = await reader.take(Math.min(remaining, 65536))
        await file.writeFile(part)
        remaining -= part.length
        this.progress(part.length)
      }
    } finally {
      await file.close()
    }
    this.files.push({ temp, target, mtime })
    this.dirs.add(dirname(target))
  }

  // 等两个管道进程都成功后再发布，避免晚到的链接导致逐文件回退产生副本。
  async commit(): Promise<void> {
    const ctl = this.ctl
    await checkpoint(ctl)
    await fs.mkdir(ctl.localPath, { recursive: true })
    for (const dir of this.dirs) {
      await checkpoint(ctl)
      await fs.mkdir(dir, { recursive: true })
    }
    for (const file of this.files) {
      try {
        await commitTransfer(ctl, async () => {
          await fs.rename(file.temp, file.target)
          if (file.mtime >= 0) {
            const time = new Date(file.mtime * 1000)
            await fs.utimes(file.target, time, time).catch(() => undefined)
          }
        })
      } finally {
        // 字节模式默认只提交一次，目录中后续文件仍须允许取消。
        if (file !== this.files.at(-1)) ctl.committing = false
      }
    }
    if (!this.files.length) ctl.note = '该文件夹里没有文件，已创建目录结构'
  }

  async cleanup(): Promise<void> {
    if (this.stage) await fs.rm(this.stage, { recursive: true, force: true })
  }
}
