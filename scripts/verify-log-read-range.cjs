const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const path = require('node:path')
const { before, describe, it } = require('node:test')
const esbuild = require('esbuild')
const iconv = require('iconv-lite')

const root = path.join(__dirname, '..')
const page = 1024 * 1024
let SftpManager

before(async () => {
  const outfile = path.join(root, '.tsc-verify/log-read-range.cjs')
  await esbuild.build({
    entryPoints: [path.join(root, 'src/main/ssh/sftpManager.ts')],
    platform: 'node', bundle: true, format: 'cjs', outfile,
    alias: { '@shared': path.join(root, 'src/shared') },
    plugins: [{
      name: 'offline-session',
      setup(build) {
        build.onResolve({ filter: /^(electron|\.\/sessionManager)$/ }, ({ path }) => ({ path, namespace: 'offline' }))
        build.onLoad({ filter: /.*/, namespace: 'offline' }, () => ({
          contents: 'exports.app = { getPath: () => __dirname }; exports.sessionManager = {}'
        }))
      }
    }]
  })
  SftpManager = require(outfile).SftpManager
})

function remote(backend, raw, { lag = 0, fail = false, size = raw.length } = {}) {
  const manager = new SftpManager()
  const reads = []
  const handles = new Set()
  const later = (callback) => lag ? setTimeout(callback, lag) : setImmediate(callback)
  manager.resolveBackend = async () => backend
  manager.stat = async () => ({ size, mtime: 7000, isDirectory: false })
  manager.shellClient = async () => ({
    exec(command, callback) {
      const match = /^tail -c \+(\d+) '.*' \| head -c (\d+)$/.exec(command)
      assert.ok(match, command)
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
  manager.getSftp = async () => ({
    stat: (_path, done) => done(null, { size, mtime: 7 }),
    open(_path, _mode, done) {
      const handle = Buffer.from('log')
      handles.add(handle)
      done(null, handle)
    },
    read(handle, buffer, offset, length, position, done) {
      assert.ok(handles.has(handle))
      later(() => {
        if (fail) return done(new Error('read failed'))
        const count = position >= raw.length ? 0 : raw.copy(buffer, offset, position, position + Math.min(length, 32 * 1024))
        reads.push(count)
        done(null, count)
      })
    },
    close(handle, done) {
      handles.delete(handle)
      done(null)
    }
  })
  return { read: (start, length) => manager.readRange('session', '/field log', start, length), reads, handles }
}

for (const backend of ['shell', 'sftp']) describe(backend, () => {
  for (const [character, bytes] of [['中', 'd6d0'], ['丂', '8140'], ['𠀀', '95328236']]) {
    const encoded = Buffer.from(bytes, 'hex')
    for (let cut = 1; cut < encoded.length; cut++) {
      it(`${character} 的第 ${cut} 字节落在 1 MiB 页末，首次打开尾页再向上拼接`, async () => {
        const prefix = 'A'.repeat(page - cut)
        const suffix = '中文\n'
        const raw = Buffer.concat([Buffer.from(prefix), encoded, Buffer.from('d6d0cec40a', 'hex')])
        const { read } = remote(backend, raw)
        const tail = await read(page, page)
        const head = await read(0, page)
        assert.deepEqual([head.offset, tail.offset, tail.size, tail.mtime], [0, page, raw.length, 7000])
        assert.ok(head.content + tail.content === prefix + character + suffix,
          `页缝 ${JSON.stringify(head.content.slice(-5) + '|' + tail.content.slice(0, 6))}`)
        assert.equal(tail.content, character + suffix)
        assert.equal(tail.encoding, 'gb18030')
        assert.deepEqual(await read(page, page), tail)
      })
    }
  }

  it('从末尾完整读取 1 MiB，再向上翻至不足一页的文件头', async () => {
    const middle = 'A'.repeat(page - 3)
    const end = 'B'.repeat(page - 2)
    const raw = Buffer.concat([
      Buffer.from('d6d0cec4', 'hex'), Buffer.from(middle), Buffer.from('95328236', 'hex'), Buffer.from(end)
    ])
    const { read } = remote(backend, raw)
    const tail = await read(raw.length - page, page)
    const previous = await read(tail.offset - page, page)
    const head = await read(0, previous.offset)
    assert.equal(head.offset, 0)
    assert.equal(previous.offset, 3)
    assert.equal(tail.offset, page + 3)
    assert.ok(head.content + previous.content + tail.content === '中文' + middle + '𠀀' + end)
    const sequential = await Promise.all([read(3, page), read(page + 3, page)])
    assert.deepEqual(sequential, [previous, tail])
  })

  for (const [encoding, bom] of [['utf-8', ''], ['utf-8', 'efbbbf'], ['utf-16le', 'fffe'], ['utf-16be', 'feff']]) {
    it(`${encoding} BOM=${bom} 单字节倒序读取，保留正文中的 U+FEFF`, async () => {
      const text = '中😀\ufeff文'
      const raw = Buffer.concat([Buffer.from(bom, 'hex'), iconv.encode(text, encoding, { addBOM: false })])
      const { read } = remote(backend, raw)
      const parts = []
      for (let offset = raw.length - 1; offset >= 0; offset--) {
        const part = await read(offset, 1)
        assert.equal(part.offset, offset)
        parts.unshift(part.content)
      }
      assert.equal(parts.join(''), text)
    })
  }

  it('长串连续双字节字符的奇偶对齐', async () => {
    const raw = Buffer.alloc(200001, 0x20)
    raw.fill(Buffer.from('cec4', 'hex'), 1)
    const { read } = remote(backend, raw)
    const right = await read(180000, 5)
    const left = await read(179995, 5)
    assert.equal(left.content + right.content, '文'.repeat(5))
  })

  it('连续高位字节直到换行，冷读尾页无需扫描整行', async () => {
    const raw = Buffer.alloc(12 * page, Buffer.from('cec4', 'hex'))
    raw[0] = 0x20
    raw[raw.length - 1] = 0x0a
    const { read, reads } = remote(backend, raw)
    const tail = await read(raw.length - 10, page)
    assert.equal(tail.content, iconv.decode(raw.subarray(raw.length - 11), 'gb18030'))
    assert.ok(reads.reduce((sum, size) => sum + size, 0) < page / 8)
  })

  it('跟踪写入时 EOF 仅有半个 GBK 字符，完整正文仍按 GBK 显示', async () => {
    const raw = Buffer.from('d6d00acec4d6', 'hex')
    const { read } = remote(backend, raw)
    const part = await read(3, page)
    assert.equal(part.content, '文\ufffd')
    assert.equal(part.encoding, 'gb18030')
  })

  it('stat 后文件缩短，预读遇到 EOF 时保留窗口尾部解码状态', async () => {
    const raw = Buffer.from('d6d0cec4', 'hex')
    const { read } = remote(backend, raw, { size: page })
    assert.equal((await read(0, 3)).content + (await read(3, 1)).content, '中文')
  })

  it('UTF-8 和 GB18030 都能解码的片段，沿用文件头的编码线索', async () => {
    const raw = Buffer.alloc(16000, 0x20)
    raw.write('d6d0', 0, 'hex')
    raw.write('c2a9', raw.length - 2, 'hex')
    assert.equal((await remote(backend, raw).read(raw.length - 2, page)).content, '漏')
    raw[0] = 0xff
    assert.equal((await remote(backend, raw).read(raw.length - 2, page)).content, '©')
  })

  it('冷读尾部的小窗口只传输附近字节和文件头，保留远端报错', async () => {
    const raw = Buffer.alloc(12 * page, 0x20)
    raw.write('d6d0', 0, 'hex')
    raw.write('8140', raw.length - 2, 'hex')
    const { read, reads } = remote(backend, raw, { lag: 100 })
    const tail = await read(raw.length - 2, page)
    assert.equal(tail.content, '丂')
    assert.ok(reads.reduce((sum, size) => sum + size, 0) < page / 8)
    const failing = remote(backend, raw, { fail: true })
    await assert.rejects(failing.read(raw.length - 2, 1), /failed|失败/)
    assert.equal(failing.handles.size, 0)
  })

  it('固定字节契约覆盖负数、小数、零长、超过 EOF 和 8 MiB 限额', async () => {
    const raw = Buffer.alloc(9 * page, 0x61)
    const { read } = remote(backend, raw)
    assert.equal((await read(-2, 2.9)).content, 'aa')
    assert.equal((await read(2.9, 0)).offset, 2)
    assert.deepEqual(await read(raw.length + 9, 8), {
      offset: raw.length, size: raw.length, mtime: 7000, content: '', encoding: 'utf-8'
    })
    assert.equal((await read(0, raw.length)).content.length, 8 * page)
  })
})
