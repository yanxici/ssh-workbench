import { createHash } from 'node:crypto'
import type { AuthType, ConnKind, ProxyConfig, SerialConfig } from '@shared/types'

export const TRANSFER_FORMAT = 'ssh-workbench-connections'
export const VERSION = 1
export const MAX_FILE_BYTES = 64 * 1024 * 1024
export const MAX_KEY_BYTES = 64 * 1024
export const MIN_PASSPHRASE = 4
export const AUTH_TYPES: AuthType[] = ['password', 'privateKey', 'agent', 'none']
export const SCRYPT = { N: 1 << 15, r: 8, p: 1 }

export interface ExportedConn {
  /** 导出方的连接 id，仅用于还原跳板机引用 */
  ref: string
  name: string
  /** 连接类型；缺省按 ssh 处理（v1 导出文件没有这个字段） */
  kind?: ConnKind
  host: string
  port: number
  username: string
  authType: AuthType
  /** 串口参数；kind = 'serial' 时必填，host / port / username 为空值 */
  serial?: SerialConfig
  group: string
  tags: string[]
  color?: string
  remark?: string
  /** 导出凭据时含代理密码 */
  proxy?: ProxyConfig
  /** 跳板机链，元素为其他导出项的 ref */
  proxyJump?: string[]
  /** 私钥引用（keys 表的键） */
  keyRef?: string
  /** 老设备兼容算法（仅 SSH） */
  legacyAlgorithms?: boolean
  /** SSH Agent 转发（仅 SSH） */
  forwardAgent?: boolean
  /** SSH 延迟压缩（仅 SSH） */
  compression?: boolean
  password?: string
  passphrase?: string
}

export interface Payload {
  exportedAt: number
  connections: ExportedConn[]
  /** ref -> { 文件名, base64 内容 }：上千台共用一把私钥时只存一份 */
  keys: Record<string, { name: string; data: string }>
}

export interface CleanPayload {
  exportedAt?: number
  connections: ExportedConn[]
  keys: Map<string, { name: string; data: Buffer }>
  /** 字段不合法被丢弃的连接数 */
  invalid: number
}

export type Envelope = Record<string, unknown>

export function str(v: unknown, max = 512): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined
}

export function b64(v: unknown): Buffer | undefined {
  return typeof v === 'string' ? Buffer.from(v, 'base64') : undefined
}

export function sha16(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16)
}
