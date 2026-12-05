import { deflateRawSync } from 'node:zlib'

/**
 * 极简 ZIP 打包（deflate 压缩，无 zip64）—— 零依赖，可独立测试。
 *
 * 用于「诊断报告一键打包」：把报告 / 会话日志 / 命令历史 / 配置备份
 * 打成标准 zip，任何解压工具（含研发同学的电脑）可直接打开。
 *
 * 结构（单盘、无注释）：
 *   [local header + data] × N → [central directory] → [EOCD]
 * 文件名统一标记 UTF-8（flag 0x0800），中文路径不乱码。
 */

export interface ZipEntry {
  /** 归档内路径，如 "诊断报告.md"、"会话日志/xxx.cast" */
  name: string
  data: Buffer
}

/**
 * 把任意字符串清洗成安全的归档内路径（防 ZIP Slip）。
 *
 * 解压工具会按条目名往磁盘写文件，名称里出现 `..` 就会写到目标目录之外
 * （著名的 Zip Slip）。条目名来自连接名、备份目录名、备份内文件名，
 * 三者都可能被用户或远端设备构造，所以必须在入库前统一清洗。
 *
 * 只做最小变换：斜杠当分隔符保留，`..` 段变成 `_`，去掉盘符与开头的斜杠。
 */
export function zipEntryName(raw: string): string {
  const out = String(raw ?? '')
    .replace(/\\/g, '/')
    .split('/')
    // 先丢掉空段再逐段净化：反过来的话空串会被 map 成 '_'，备份路径里的
    // `//` 就变成 `/_/`（`配置备份/b1/_/etc/...`），而 out || 'file' 也成了死代码
    .filter((seg) => seg !== '')
    .map((seg) => {
      /*
       * 逐段净化，不能只换 `..`：
       *   - ".. " / ".. ." → Windows 解压时剥掉尾随空格与点，还原成 ".."（ZIP Slip）
       *   - "b1/C:\win.ini" → 中间段的盘符冒号会变成 NTFS 数据流或非法名
       *   - 控制字符会把解压工具的路径拼错
       * 顺序很关键：先剥控制字符与非法字符，再剥尾随点/空格，最后才判 ../. 。
       */
      // eslint-disable-next-line no-control-regex
      const cleaned = seg.replace(/[<>:"|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/, '')
      if (cleaned === '' || cleaned === '.' || cleaned === '..') return '_'
      if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) return '_' + cleaned
      return cleaned
    })
    .join('/')
  // 空结果（原来 zipEntryName('/') 返回 ''，写进归档就是一个根条目）
  return out || 'file'
}

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const VERSION = 20 // 2.0：支持 deflate
const FLAG_UTF8 = 0x0800
const METHOD_DEFLATE = 8

/* ------------------------------ CRC32 ------------------------------ */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    table[i] = c >>> 0
  }
  return table
})()

export function crc32(buf: Buffer): number {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/* ------------------------------ DOS 时间 ------------------------------ */

function dosDateTime(date: Date): { time: number; date: number } {
  const year = Math.max(date.getFullYear(), 1980)
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  }
}

/* ------------------------------ 打包 ------------------------------ */

/**
 * ZIP 的 EOCD 里条目数是 u16，第 65536 个条目开始只能截断 ——
 * 截断不报错，解压侧表现为「少文件」。所以在入参处就拒绝，别产出坏包。
 */
export const MAX_ZIP_ENTRIES = 65_535

export function createZip(entries: ZipEntry[], now = new Date()): Buffer {
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `备份文件数量 ${entries.length} 超过 ZIP 上限 ${MAX_ZIP_ENTRIES}，请分批备份`
    )
  }
  const { time, date } = dosDateTime(now)
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    // 兜底再洗一遍：调用方直接传 entry.name 时也必须安全（空名写进归档就是根条目）
    const nameBuf = Buffer.from(zipEntryName(entry.name), 'utf8')
    const raw = entry.data
    const compressed = deflateRawSync(raw)
    const crc = crc32(raw)

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIG, 0)
    local.writeUInt16LE(VERSION, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(METHOD_DEFLATE, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBuf, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_SIG, 0)
    central.writeUInt16LE(VERSION, 4) // version made by
    central.writeUInt16LE(VERSION, 6) // version needed
    central.writeUInt16LE(FLAG_UTF8, 8)
    central.writeUInt16LE(METHOD_DEFLATE, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(compressed.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk start
    central.writeUInt16LE(0, 36) // internal attrs
    central.writeUInt32LE(0o644 << 16, 38) // external attrs（普通文件）
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)

    offset += local.length + nameBuf.length + compressed.length
  }

  const centralBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(centralBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)

  return Buffer.concat([...locals, centralBuf, eocd])
}
