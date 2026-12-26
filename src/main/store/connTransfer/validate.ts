import { randomUUID } from 'node:crypto'
import type {
  AuthType,
  ConnKind,
  ProxyConfig,
  SerialCharset,
  SerialConfig,
  SerialDataBits,
  SerialFlowControl,
  SerialNewline,
  SerialParity,
  SerialStopBits
} from '@shared/types'
import { SERIAL_MAX_BAUD, SERIAL_MIN_BAUD } from '@shared/serialBaud'
import { normalizeCharDelayMs, normalizeLineDelayMs } from '@shared/serialTiming'
import {
  AUTH_TYPES,
  MAX_KEY_BYTES,
  b64,
  str,
  type CleanPayload,
  type ExportedConn,
  type Payload
} from './types'

const SERIAL_CHARSETS: SerialCharset[] = ['utf-8', 'gbk', 'gb18030']
const SERIAL_NEWLINES: SerialNewline[] = ['cr', 'lf', 'crlf']
const SERIAL_PARITIES: SerialParity[] = ['none', 'even', 'odd', 'mark', 'space']
const SERIAL_FLOWS: SerialFlowControl[] = ['none', 'hardware', 'software']
const SERIAL_DATA_BITS: SerialDataBits[] = [5, 6, 7, 8]
const SERIAL_STOP_BITS: SerialStopBits[] = [1, 1.5, 2]
/* 波特率区间从 @shared/serialBaud 引入：在线切波特率与导入校验必须用同一组数字，
 * 否则会出现「界面允许 3000000，导入却判非法」这种自相矛盾 */

/** 逐条校验文件内容：不合法的连接丢弃并计数，字段统一截断长度 */
export function cleanPayload(raw: unknown): CleanPayload {
  const r = raw as Partial<Payload> | null
  if (!r || typeof r !== 'object' || !Array.isArray(r.connections)) {
    throw new Error('文件内容不完整')
  }

  const keys = new Map<string, { name: string; data: Buffer }>()
  if (r.keys && typeof r.keys === 'object') {
    for (const [ref, k] of Object.entries(r.keys)) {
      const name = str(k?.name, 128)
      const data = b64(k?.data)
      if (!name || !data || data.length === 0 || data.length > MAX_KEY_BYTES) continue
      keys.set(ref, { name: name.replace(/[^\w.-]/g, '_') || 'key', data })
    }
  }

  const connections: ExportedConn[] = []
  let invalid = 0
  for (const item of r.connections as unknown[]) {
    const c = item as Partial<ExportedConn> | null
    const name = str(c?.name)?.trim()
    const kind: ConnKind = c?.kind === 'serial' ? 'serial' : 'ssh'
    const group = str(c?.group, 255)?.trim() || '默认'
    const tags = Array.isArray(c?.tags)
      ? c.tags.filter((t): t is string => typeof t === 'string').slice(0, 50).map((t) => t.slice(0, 64))
      : []

    /*
     * 串口连接走单独一条校验：它没有 host / username / 端口号，
     * 用 SSH 那套「host 非空 + port 1..65535」去卡，串口连接会被整条丢掉，
     * 而且计入 invalid —— 用户会看到「N 条字段不合法」却不知道是自己的串口。
     */
    if (kind === 'serial') {
      const serial = cleanSerial(c?.serial)
      if (!c || !name || !serial) {
        invalid++
        continue
      }
      connections.push({
        ref: str(c.ref, 64) ?? randomUUID(),
        name,
        kind,
        host: '',
        port: 0,
        username: '',
        authType: 'password',
        serial,
        group,
        tags,
        color: str(c.color, 32),
        remark: str(c.remark, 2000)
      })
      continue
    }

    const host = str(c?.host, 255)?.trim()
    const username = str(c?.username, 255)?.trim()
    const port = Number(c?.port)
    const authType = c?.authType
    if (
      !c || !name || !host || !username ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      !AUTH_TYPES.includes(authType as AuthType)
    ) {
      invalid++
      continue
    }
    const keyRef = str(c.keyRef, 64)
    connections.push({
      ref: str(c.ref, 64) ?? randomUUID(),
      name,
      kind,
      host,
      port,
      username,
      authType: authType as AuthType,
      group,
      tags,
      color: str(c.color, 32),
      remark: str(c.remark, 2000),
      proxy: cleanProxy(c.proxy),
      proxyJump: Array.isArray(c.proxyJump)
        ? c.proxyJump.filter((x): x is string => typeof x === 'string').slice(0, 10)
        : undefined,
      keyRef: keyRef && keys.has(keyRef) ? keyRef : undefined,
      password: str(c.password, 1024),
      passphrase: str(c.passphrase, 1024),
      legacyAlgorithms: c.legacyAlgorithms === true ? true : undefined,
      forwardAgent: c.forwardAgent === true ? true : undefined,
      compression: c.compression === true ? true : undefined
    })
  }
  return {
    exportedAt: typeof r.exportedAt === 'number' ? r.exportedAt : undefined,
    connections,
    keys,
    invalid
  }
}

function cleanProxy(v: unknown): ProxyConfig | undefined {
  const p = v as Partial<ProxyConfig> | null
  if (!p || (p.type !== 'socks5' && p.type !== 'http')) return undefined
  const host = str(p.host, 255)?.trim()
  const port = Number(p.port)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return {
    type: p.type,
    host,
    port,
    username: str(p.username, 255),
    password: str(p.password, 1024)
  }
}

/**
 * 校验并归一化文件里的串口参数。
 *
 * 逐字段白名单而不是「照抄」：文件是别人给的 JSON，baudRate: 0 或 dataBits: 9
 * 会让 serialport 在 open 时抛异常，而且报错信息是原生层的，用户看不出是哪条连接坏了。
 * 这里当场判掉，计入 invalid，问题在导入时就暴露。
 */
function cleanSerial(v: unknown): SerialConfig | undefined {
  const s = v as Partial<SerialConfig> | null
  if (!s || typeof s !== 'object') return undefined
  const path = str(s.path, 255)?.trim()
  if (!path) return undefined
  const baud = Number(s.baudRate)
  if (!Number.isInteger(baud) || baud < SERIAL_MIN_BAUD || baud > SERIAL_MAX_BAUD) return undefined
  return {
    path,
    baudRate: baud,
    dataBits: SERIAL_DATA_BITS.includes(s.dataBits as SerialDataBits)
      ? (s.dataBits as SerialDataBits)
      : 8,
    stopBits: SERIAL_STOP_BITS.includes(s.stopBits as SerialStopBits)
      ? (s.stopBits as SerialStopBits)
      : 1,
    parity: SERIAL_PARITIES.includes(s.parity as SerialParity) ? (s.parity as SerialParity) : 'none',
    flowControl: SERIAL_FLOWS.includes(s.flowControl as SerialFlowControl)
      ? (s.flowControl as SerialFlowControl)
      : 'none',
    charset: SERIAL_CHARSETS.includes(s.charset as SerialCharset)
      ? (s.charset as SerialCharset)
      : 'utf-8',
    newline: SERIAL_NEWLINES.includes(s.newline as SerialNewline)
      ? (s.newline as SerialNewline)
      : 'cr',
    // 自动复位是危险开关，默认关；文件里明确写了 true 才开
    autoReset: s.autoReset === true,
    // 发送节奏：导入的 JSON 是别人给的，这里照样按上限收敛，不做「照抄」
    charDelayMs: normalizeCharDelayMs(s.charDelayMs),
    lineDelayMs: normalizeLineDelayMs(s.lineDelayMs),
    usbSerialNumber: str(s.usbSerialNumber, 128),
    usbPnpId: str(s.usbPnpId, 255),
    pathPending: s.pathPending === true
  }
}
