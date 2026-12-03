/**
 * 基准数据生成器：固定 seed，同一参数每次产出逐字节相同的文件。
 * 测试数据只落在临时目录，manifest 记录 seed / 字节数 / SHA-256 / 事件数。
 */
const crypto = require('node:crypto')
const fs = require('node:fs')

function createRng(seed) {
  let state = seed >>> 0
  return () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x100000000
  }
}

function fillRandom(buf, rng) {
  for (let i = 0; i < buf.length; i += 1) buf[i] = Math.floor(rng() * 256)
  return buf
}

async function writeChunk(stream, chunk) {
  if (!stream.write(chunk)) {
    await new Promise((resolve) => stream.once('drain', resolve))
  }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256')
    const stream = fs.createReadStream(file)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', () => resolve(hash.digest('hex')))
  })
}

/** 随机 / 文本 ZMODEM 负载；1GB 也不在内存里攒整份。 */
async function writeZmodemFile(file, bytes, kind, seed) {
  const rng = createRng(seed)
  const stream = fs.createWriteStream(file, { highWaterMark: 4 * 1024 * 1024 })
  const block = 1024 * 1024
  const randomTemplate = fillRandom(Buffer.alloc(64 * 1024), rng)
  let written = 0
  let line = 0
  try {
    while (written < bytes) {
      const want = Math.min(block, bytes - written)
      let chunk
      if (kind === 'random') {
        chunk = Buffer.allocUnsafe(want)
        let offset = 0
        while (offset < want) {
          const take = Math.min(randomTemplate.length, want - offset)
          randomTemplate.copy(chunk, offset, 0, take)
          offset += take
          // 每个模板副本只改前 16 字节，避免 1GB 文件是 64KB 的完全重复
          const stamp = Buffer.alloc(16)
          for (let i = 0; i < 16; i += 1) stamp[i] = Math.floor(rng() * 256)
          stamp.copy(chunk, offset - take, 0, Math.min(16, take))
        }
      } else {
        const lines = []
        let size = 0
        while (size < want) {
          const row = `2026-12-03T12:00:00.000Z line=${String(line).padStart(9, '0')} payload=${(line * 2654435761 >>> 0).toString(16).padStart(8, '0')} device=bootloader status=ok\n`
          lines.push(row)
          size += Buffer.byteLength(row)
          line += 1
        }
        chunk = Buffer.from(lines.join(''), 'utf8').subarray(0, want)
      }
      await writeChunk(stream, chunk)
      written += chunk.length
    }
  } finally {
    await new Promise((resolve, reject) => {
      stream.end(() => resolve())
      stream.on('error', reject)
    })
  }
}

async function writeTftpFile(file, bytes, seed) {
  const rng = createRng(seed)
  const stream = fs.createWriteStream(file)
  const chunk = 1024 * 1024
  let written = 0
  const header = Buffer.from('PORTIX-TFTP-FIRMWARE\n', 'utf8')
  try {
    await writeChunk(stream, header)
    written += header.length
    while (written < bytes) {
      const want = Math.min(chunk, bytes - written)
      const buf = Buffer.allocUnsafe(want)
      fillRandom(buf, rng)
      await writeChunk(stream, buf)
      written += want
    }
  } finally {
    await new Promise((resolve, reject) => {
      stream.end(() => resolve())
      stream.on('error', reject)
    })
  }
}

/**
 * 生成约 `bytes` 的 asciinema v2 文件，时间轴固定 durationSec。
 * 事件数按目标大小推导；ANSI 转义在 JSON 里会膨胀成 6 字节的 \u001b，
 * 所以用「先生成、再按实际字节微调事件数」的方式逼近目标。
 */
async function writeCastFile(file, bytes, durationSec, _seed) {
  const header = JSON.stringify({
    version: 2,
    width: 120,
    height: 32,
    timestamp: 1764720000,
    title: 'bench'
  })
  const estimatedEvents = Math.max(1000, Math.round(bytes / (bytes > 60 * 1024 * 1024 ? 1700 : 860)))
  const stream = fs.createWriteStream(file, { highWaterMark: 4 * 1024 * 1024 })
  let written = 0
  let events = 0
  let duration = 0
  try {
    await writeChunk(stream, header + '\n')
    written += Buffer.byteLength(header) + 1
    const levels = ['INFO', 'WARN', 'ERROR', 'DEBUG', 'TRACE']
    const colors = ['32', '33', '31', '36', '35']
    const fill = 'abcdefghijklmnopqrstuvwxyz0123456789'
    for (let i = 0; i < estimatedEvents && written < bytes; i += 1) {
      const t = Math.round((i / Math.max(1, estimatedEvents - 1)) * durationSec * 1000) / 1000
      const kind = i % 57 === 0 ? 'i' : 'o'
      const level = levels[i % levels.length]
      const color = colors[i % colors.length]
      const targetLen = Math.max(80, Math.round(bytes / estimatedEvents) - 30)
      const body = fill.repeat(Math.ceil(targetLen / fill.length) + 1).slice(0, targetLen)
      const data =
        kind === 'i'
          ? `ls -la /tmp/device-${i}\r`
          : `\u001b[${color}m[${level}]\u001b[0m ${i} dev=${(i * 1103515245 >>> 0).toString(16)} ${body} quote=\\" slash=\\\\ \r\n`
      const row = JSON.stringify([t, kind, data])
      await writeChunk(stream, row + '\n')
      written += Buffer.byteLength(row) + 1
      events += 1
      duration = t
    }
  } finally {
    await new Promise((resolve, reject) => {
      stream.end(() => resolve())
      stream.on('error', reject)
    })
  }
  return { events, duration }
}

module.exports = {
  createRng,
  fillRandom,
  sha256File,
  writeCastFile,
  writeTftpFile,
  writeZmodemFile
}
