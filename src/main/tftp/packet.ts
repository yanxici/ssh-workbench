import { networkInterfaces } from 'node:os'
import type { TftpLogEvent } from '@shared/types'

export const OP_RRQ = 1
export const OP_WRQ = 2
export const OP_DATA = 3
export const OP_ACK = 4
export const OP_ERROR = 5
export const OP_OACK = 6

export const ERR_NOT_FOUND = 1
export const ERR_ACCESS = 2
export const ERR_ILLEGAL = 4
export const ERR_UNKNOWN_TID = 5

/** 默认块大小（RFC 1350 固定 512，选项协商后可变） */
export const DEFAULT_BLOCK_SIZE = 512
/** blksize 上限：以太网 MTU 1500 - IP/UDP 头 28 - TFTP 头 4 */
export const MAX_BLOCK_SIZE = 1468
export const MIN_BLOCK_SIZE = 8
export const DEFAULT_WINDOW_SIZE = 1
export const MIN_WINDOW_SIZE = 1
export const MAX_WINDOW_SIZE = 16
/** 重传间隔与次数：现场网线直连，2 秒足够；超过 5 次基本就是网线/网口不对 */
export const RETRY_TIMEOUT_MS = 2000
export const MAX_RETRIES = 5
/** buffered 模式的滑动预读窗口；刻意不是整文件，避免大镜像把 RSS 拉高 */
export const READ_WINDOW_BYTES = 512 * 1024

export type TftpIoMode = 'legacy' | 'buffered'

export function resolveTftpIoMode(
  raw: string | undefined = process.env.PORTIX_TFTP_IO_MODE
): TftpIoMode {
  return raw === 'legacy' ? 'legacy' : 'buffered'
}

export interface TftpIoStats {
  mode: TftpIoMode
  readCalls: number
  readBytes: number
  windowRefills: number
  sendCalls: number
}

export type TftpLogHandler = (event: TftpLogEvent) => void

export interface RrqRequest {
  filename: string
  mode: string
  options: Map<string, string>
}

export interface TftpNativeRrq {
  filename: string
  mode: string
  options: Array<{ key: string; value: string }>
}

export interface TftpNativeCodec {
  tftpParseRrqNative: (payload: Buffer) => TftpNativeRrq | null
  tftpErrorPacketNative: (code: number, message: string) => Buffer | null
  tftpDataPacketNative: (block: number, payload: Buffer) => Buffer | null
  tftpOackPacketNative: (options: Array<[string, string]>) => Buffer | null
  tftpClampBlockSizeNative: (raw: string | undefined) => number | null
  tftpClampWindowSizeNative: (raw: string | undefined) => number | null
}

export interface TftpPacketCodec {
  parseRrq: (payload: Buffer) => RrqRequest | null
  errorPacket: (code: number, message: string) => Buffer
  dataPacket: (block: number, payload: Buffer) => Buffer
  oackPacket: (options: Array<[string, string]>) => Buffer
  clampBlockSize: (raw: string | undefined) => number
  clampWindowSize: (raw: string | undefined) => number
}

export function createTftpPacketCodec(nativeCodec: TftpNativeCodec): TftpPacketCodec {
  /** 解析 RRQ：filename\0mode\0(key\0value\0)* */
  function parseRrq(payload: Buffer): RrqRequest | null {
    const native = nativeCodec.tftpParseRrqNative(payload)
    if (native) {
      return {
        filename: native.filename,
        mode: native.mode,
        options: new Map(native.options.map(({ key, value }) => [key, value]))
      }
    }
    const parts = payload.toString('latin1').split('\0')
    // 末尾一定有一个空串（结尾的 \0），所以至少 3 段
    if (parts.length < 3) return null
    const filename = parts[0]
    const mode = parts[1].toLowerCase()
    if (!filename) return null
    const options = new Map<string, string>()
    for (let i = 2; i + 1 < parts.length; i += 2) {
      const key = parts[i].toLowerCase()
      if (!key) continue
      options.set(key, parts[i + 1])
    }
    return { filename, mode, options }
  }

  function errorPacket(code: number, message: string): Buffer {
    const native = nativeCodec.tftpErrorPacketNative(code, message)
    if (native) return native
    const msg = Buffer.from(message, 'latin1')
    const buf = Buffer.alloc(4 + msg.length + 1)
    buf.writeUInt16BE(OP_ERROR, 0)
    buf.writeUInt16BE(code, 2)
    msg.copy(buf, 4)
    return buf
  }

  function dataPacket(block: number, payload: Buffer): Buffer {
    const native = nativeCodec.tftpDataPacketNative(block, payload)
    if (native) return native
    const buf = Buffer.alloc(4 + payload.length)
    buf.writeUInt16BE(OP_DATA, 0)
    buf.writeUInt16BE(block & 0xffff, 2)
    payload.copy(buf, 4)
    return buf
  }

  function oackPacket(options: Array<[string, string]>): Buffer {
    const native = nativeCodec.tftpOackPacketNative(options)
    if (native) return native
    const body = options.map(([k, v]) => `${k}\0${v}\0`).join('')
    const head = Buffer.alloc(2)
    head.writeUInt16BE(OP_OACK, 0)
    return Buffer.concat([head, Buffer.from(body, 'latin1')])
  }

  function clampBlockSize(raw: string | undefined): number {
    const native = nativeCodec.tftpClampBlockSizeNative(raw)
    if (native !== null) return native
    if (!raw) return DEFAULT_BLOCK_SIZE
    const n = Number.parseInt(raw, 10)
    if (!Number.isFinite(n)) return DEFAULT_BLOCK_SIZE
    if (n < MIN_BLOCK_SIZE) return MIN_BLOCK_SIZE
    if (n > MAX_BLOCK_SIZE) return MAX_BLOCK_SIZE
    return n
  }

  function clampWindowSize(raw: string | undefined): number {
    const native = nativeCodec.tftpClampWindowSizeNative(raw)
    if (native !== null) return native
    const size = Number.parseInt(raw ?? '', 10)
    if (Number.isNaN(size)) return DEFAULT_WINDOW_SIZE
    return Math.min(MAX_WINDOW_SIZE, Math.max(MIN_WINDOW_SIZE, size))
  }

  return {
    parseRrq,
    errorPacket,
    dataPacket,
    oackPacket,
    clampBlockSize,
    clampWindowSize
  }
}

/**
 * 本机可用于 serverip 的 IPv4。
 *
 * 排除回环与 APIPA（169.254.x.x）：刷机时 PC 与板子是网线直连，用户常手动
 * 设一个 192.168.x.x 的地址，那一块才是板子能到达的。把 127.0.0.1 列出来
 * 只会让人抄错。
 */
export function localAddresses(): string[] {
  const out: string[] = []
  const ifaces = networkInterfaces()
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      if (info.address.startsWith('169.254.')) continue
      out.push(info.address)
    }
  }
  return out
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}
