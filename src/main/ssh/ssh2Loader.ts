/**
 * ssh2 懒加载入口。
 *
 * 为什么不当顶层 import：
 * `ssh2` 本体含完整加密协议栈与几十个子模块，主进程冷启动同步 require 耗时约 270ms、
 * 常驻内存增加约 9.6MB。应用刚打开时用户尚未发起任何 SSH 建连或私钥解析，
 * 把加载推迟到首次真正调用 SSH 能力时，可把这段耗时与内存从启动路径彻底摘除。
 *
 * 与 serialLoader.ts 保持同一写法：使用非字面量模块名配合 createRequire，
 * 避免打包器把 `ssh2` 的内部 require 提升到入口顶层。
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'

type Ssh2Module = typeof import('ssh2')

let cachedReq: NodeRequire | null = null
let cachedSsh2: Ssh2Module | null = null
let cachedConstants: Record<string, unknown> | null = null
let cachedProtocolInternals: Ssh2ProtocolInternals | null | undefined

export interface Ssh2ProtocolInternals {
  Protocol: { prototype: Record<string, unknown> }
  utils: {
    convertSignature: (signature: Buffer, keyType: string) => Buffer | false | undefined
    sendPacket: (proto: unknown, packet: Buffer, bypass?: boolean) => boolean
    writeUInt32BE: (buf: Buffer, value: number, offset: number) => number
  }
  MESSAGE: { USERAUTH_REQUEST: number }
}

function runtimeRequire(): NodeRequire {
  if (!cachedReq) {
    cachedReq = createRequire(typeof __filename === 'string' ? __filename : join(process.cwd(), 'package.json'))
  }
  return cachedReq
}

export function loadSsh2(): Ssh2Module {
  if (cachedSsh2) return cachedSsh2
  const name = 'ssh2'
  cachedSsh2 = runtimeRequire()(name) as Ssh2Module
  return cachedSsh2
}

export function loadSsh2Constants(): Record<string, unknown> {
  if (cachedConstants) return cachedConstants
  const name = 'ssh2/lib/protocol/constants'
  cachedConstants = runtimeRequire()(name) as Record<string, unknown>
  return cachedConstants
}

/** 懒加载 ssh2 协议层内部模块（仅用于特性守卫后的 OpenSSH 证书签名修补，失败返回 null） */
export function loadSsh2ProtocolInternals(): Ssh2ProtocolInternals | null {
  if (cachedProtocolInternals !== undefined) return cachedProtocolInternals
  try {
    const req = runtimeRequire()
    const protocolPath = 'ssh2/lib/protocol/Protocol.js'
    const utilsPath = 'ssh2/lib/protocol/utils.js'
    const Protocol = req(protocolPath) as unknown
    const protoObj =
      typeof Protocol === 'function' && typeof (Protocol as { prototype?: unknown }).prototype === 'object'
        ? ((Protocol as { prototype?: Record<string, unknown> }).prototype ?? null)
        : null
    const utils = req(utilsPath) as Partial<Ssh2ProtocolInternals['utils']>
    const constants = loadSsh2Constants() as { MESSAGE?: { USERAUTH_REQUEST?: unknown } }
    if (
      protoObj &&
      typeof protoObj.authPK === 'function' &&
      typeof utils?.convertSignature === 'function' &&
      typeof utils?.sendPacket === 'function' &&
      typeof utils?.writeUInt32BE === 'function' &&
      typeof constants?.MESSAGE?.USERAUTH_REQUEST === 'number'
    ) {
      cachedProtocolInternals = {
        Protocol: { prototype: protoObj },
        utils: utils as Ssh2ProtocolInternals['utils'],
        MESSAGE: { USERAUTH_REQUEST: constants.MESSAGE.USERAUTH_REQUEST }
      }
      return cachedProtocolInternals
    }
  } catch {
    /* ssh2 内部布局变化时静默降级，由调用方安全回退普通私钥认证 */
  }
  cachedProtocolInternals = null
  return null
}
