import { promises as fs } from 'node:fs'
import type { ParsedKey } from 'ssh2'
import { loadSsh2 } from '../ssh2Loader'
import { ensureOpenSshCertAuthShim } from './opensshCertAuthShim'

/**
 * OpenSSH v01 证书二进制解析、签名校验与私钥旁车证书（<key>-cert.pub）匹配。
 *
 * 遵循 OpenSSH PROTOCOL.certkeys 线格式，覆盖 Ed25519 / RSA / ECDSA P-256/384/521。
 */

export type OpenSshCertKind = 'user' | 'host'

export interface ParsedOpenSshCert {
  certTypeName: string
  baseKeyType: string
  rawBlob: Buffer
  embeddedPublicKeyBlob: Buffer
  serial: bigint
  certType: OpenSshCertKind
  keyId: string
  validPrincipals: string[]
  validAfter: bigint
  validBefore: bigint
  criticalOptions: Map<string, Buffer>
  extensions: Map<string, Buffer>
  signatureKeyBlob: Buffer
  signatureAlgo: string
  signatureBlob: Buffer
  signedData: Buffer
}

export interface MatchedSidecarCert {
  certPath: string
  cert: ParsedOpenSshCert
  /** 供 ssh2 authHandler 尝试证书认证的包装私钥（失败时自动回退原始私钥） */
  certKeyWrapper: ParsedKey
}

const CERT_BASE_TYPES: Readonly<Record<string, string>> = {
  'ssh-ed25519-cert-v01@openssh.com': 'ssh-ed25519',
  'ssh-rsa-cert-v01@openssh.com': 'ssh-rsa',
  'ecdsa-sha2-nistp256-cert-v01@openssh.com': 'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384-cert-v01@openssh.com': 'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521-cert-v01@openssh.com': 'ecdsa-sha2-nistp521'
}

class WireReader {
  offset = 0
  constructor(private readonly buf: Buffer) {}

  readUint32(): number | null {
    if (this.offset + 4 > this.buf.length) return null
    const val = this.buf.readUInt32BE(this.offset)
    this.offset += 4
    return val
  }

  readUint64(): bigint | null {
    if (this.offset + 8 > this.buf.length) return null
    const val = this.buf.readBigUInt64BE(this.offset)
    this.offset += 8
    return val
  }

  readBytes(): Buffer | null {
    const len = this.readUint32()
    if (len === null || this.offset + len > this.buf.length) return null
    const slice = this.buf.subarray(this.offset, this.offset + len)
    this.offset += len
    return slice
  }

  readUtf8(): string | null {
    const bytes = this.readBytes()
    return bytes ? bytes.toString('utf8') : null
  }
}

export function encodeSshString(data: Buffer | string): Buffer {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8')
  const out = Buffer.allocUnsafe(4 + buf.length)
  out.writeUInt32BE(buf.length, 0)
  buf.copy(out, 4)
  return out
}

function parseStringList(buf: Buffer): string[] | null {
  const reader = new WireReader(buf)
  const list: string[] = []
  while (reader.offset < buf.length) {
    const item = reader.readUtf8()
    if (item === null) return null
    list.push(item)
  }
  return list
}

function parseOptionMap(buf: Buffer): Map<string, Buffer> | null {
  const reader = new WireReader(buf)
  const map = new Map<string, Buffer>()
  while (reader.offset < buf.length) {
    const name = reader.readUtf8()
    const value = reader.readBytes()
    if (name === null || value === null) return null
    map.set(name, value)
  }
  return map
}

function readEmbeddedPublicKey(reader: WireReader, baseKeyType: string): Buffer | null {
  if (baseKeyType === 'ssh-ed25519') {
    const pk = reader.readBytes()
    if (!pk) return null
    return Buffer.concat([encodeSshString(baseKeyType), encodeSshString(pk)])
  }
  if (baseKeyType === 'ssh-rsa') {
    const e = reader.readBytes()
    const n = reader.readBytes()
    if (!e || !n) return null
    return Buffer.concat([encodeSshString(baseKeyType), encodeSshString(e), encodeSshString(n)])
  }
  if (baseKeyType.startsWith('ecdsa-sha2-nistp')) {
    const curve = reader.readBytes()
    const q = reader.readBytes()
    if (!curve || !q) return null
    return Buffer.concat([encodeSshString(baseKeyType), encodeSshString(curve), encodeSshString(q)])
  }
  return null
}

/** 解析原始二进制 OpenSSH 证书 blob；非证书或格式损坏返回 null */
export function parseOpenSshCertBlob(rawBlob: Buffer): ParsedOpenSshCert | null {
  const reader = new WireReader(rawBlob)
  const certTypeName = reader.readUtf8()
  if (!certTypeName) return null
  const baseKeyType = CERT_BASE_TYPES[certTypeName]
  if (!baseKeyType) return null

  const nonce = reader.readBytes()
  if (!nonce) return null
  const embeddedPublicKeyBlob = readEmbeddedPublicKey(reader, baseKeyType)
  if (!embeddedPublicKeyBlob) return null

  const serial = reader.readUint64()
  const rawType = reader.readUint32()
  const keyId = reader.readUtf8()
  const principalsRaw = reader.readBytes()
  const validAfter = reader.readUint64()
  const validBefore = reader.readUint64()
  const criticalRaw = reader.readBytes()
  const extRaw = reader.readBytes()
  const reserved = reader.readBytes()
  const signatureKeyBlob = reader.readBytes()
  if (
    serial === null ||
    (rawType !== 1 && rawType !== 2) ||
    keyId === null ||
    principalsRaw === null ||
    validAfter === null ||
    validBefore === null ||
    criticalRaw === null ||
    extRaw === null ||
    reserved === null ||
    signatureKeyBlob === null
  ) {
    return null
  }

  const signedEnd = reader.offset
  const sigContainer = reader.readBytes()
  if (!sigContainer || reader.offset !== rawBlob.length) return null

  const sigReader = new WireReader(sigContainer)
  const signatureAlgo = sigReader.readUtf8()
  const signatureBlob = sigReader.readBytes()
  if (!signatureAlgo || !signatureBlob || sigReader.offset !== sigContainer.length) return null

  const validPrincipals = parseStringList(principalsRaw)
  const criticalOptions = parseOptionMap(criticalRaw)
  const extensions = parseOptionMap(extRaw)
  if (!validPrincipals || !criticalOptions || !extensions) return null

  return {
    certTypeName,
    baseKeyType,
    rawBlob,
    embeddedPublicKeyBlob,
    serial,
    certType: rawType === 1 ? 'user' : 'host',
    keyId,
    validPrincipals,
    validAfter,
    validBefore,
    criticalOptions,
    extensions,
    signatureKeyBlob,
    signatureAlgo,
    signatureBlob,
    signedData: rawBlob.subarray(0, signedEnd)
  }
}

/** 解析文本形态 OpenSSH 证书（`<cert-type> <base64> [comment]`） */
export function parseOpenSshCertText(text: string): ParsedOpenSshCert | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  const parts = trimmed.split(/\s+/)
  if (parts.length < 2) return null
  const [declaredType, b64] = parts
  if (!CERT_BASE_TYPES[declaredType]) return null
  const raw = Buffer.from(b64, 'base64')
  if (raw.length === 0) return null
  const parsed = parseOpenSshCertBlob(raw)
  if (!parsed || parsed.certTypeName !== declaredType) return null
  return parsed
}

function encodeDerInt(raw: Buffer): Buffer {
  let start = 0
  while (start < raw.length - 1 && raw[start] === 0) start++
  const trimmed = raw.subarray(start)
  const needsPad = (trimmed[0] & 0x80) !== 0
  const len = trimmed.length + (needsPad ? 1 : 0)
  const out = Buffer.allocUnsafe(2 + len)
  out[0] = 0x02
  out[1] = len
  if (needsPad) {
    out[2] = 0x00
    trimmed.copy(out, 3)
  } else {
    trimmed.copy(out, 2)
  }
  return out
}

function ecdsaSshSigToDer(sigBlob: Buffer): Buffer | null {
  const reader = new WireReader(sigBlob)
  const r = reader.readBytes()
  const s = reader.readBytes()
  if (!r || !s || reader.offset !== sigBlob.length) return null
  const rDer = encodeDerInt(r)
  const sDer = encodeDerInt(s)
  const bodyLen = rDer.length + sDer.length
  const lenHeader =
    bodyLen < 128
      ? Buffer.from([0x30, bodyLen])
      : Buffer.from([0x30, 0x81, bodyLen])
  return Buffer.concat([lenHeader, rDer, sDer])
}

/** 用证书内嵌的 CA 公钥对证书载荷执行密码学验签 */
export function verifyOpenSshCertSignature(cert: ParsedOpenSshCert): boolean {
  const { utils } = loadSsh2()
  const caKey = utils.parseKey(cert.signatureKeyBlob)
  if (caKey instanceof Error) return false

  let hashAlgo: string | undefined
  let sigToVerify = cert.signatureBlob

  if (cert.signatureAlgo === 'rsa-sha2-256') {
    if (caKey.type !== 'ssh-rsa') return false
    hashAlgo = 'sha256'
  } else if (cert.signatureAlgo === 'rsa-sha2-512') {
    if (caKey.type !== 'ssh-rsa') return false
    hashAlgo = 'sha512'
  } else if (cert.signatureAlgo === 'ssh-rsa') {
    // 兼容旧版 OpenSSH < 7.2 CA 签发的 SHA-1 证书，记录显式告警便于审计收敛
    if (caKey.type !== 'ssh-rsa') return false
    console.warn('[ssh-cert] 检测到已弃用的 SHA-1 ssh-rsa 证书签名算法，建议升级 CA 至 rsa-sha2-256/512 或 ed25519')
    hashAlgo = 'sha1'
  } else if (cert.signatureAlgo === 'ssh-ed25519') {
    if (caKey.type !== 'ssh-ed25519') return false
  } else if (cert.signatureAlgo.startsWith('ecdsa-sha2-nistp')) {
    if (caKey.type !== cert.signatureAlgo) return false
    const der = ecdsaSshSigToDer(cert.signatureBlob)
    if (!der) return false
    sigToVerify = der
  } else {
    return false
  }

  const verified = caKey.verify(cert.signedData, sigToVerify, hashAlgo)
  return verified === true
}

export function sidecarCertPath(keyPath: string): string {
  return `${keyPath}-cert.pub`
}

/**
 * 读取并校验与私钥配对的旁车用户证书（`<keyPath>-cert.pub`）。
 * 要求：证书存在且格式合法、类型为 user、内嵌公钥与私钥严格匹配、签名通过、处于有效期内。
 * 任意一项不满足返回 null（调用方安全退回普通私钥认证）。
 */
export async function loadMatchingSidecarCert(
  keyPath: string,
  privateKeyData: Buffer | string,
  passphrase?: string,
  nowUnixSec: bigint = BigInt(Math.floor(Date.now() / 1000))
): Promise<MatchedSidecarCert | null> {
  const certPath = sidecarCertPath(keyPath)
  let text: string
  try {
    text = await fs.readFile(certPath, 'utf8')
  } catch {
    return null
  }

  const cert = parseOpenSshCertText(text)
  if (!cert || cert.certType !== 'user') return null
  if (nowUnixSec < cert.validAfter || nowUnixSec >= cert.validBefore) return null
  if (!verifyOpenSshCertSignature(cert)) return null

  if (!ensureOpenSshCertAuthShim()) return null

  const { utils } = loadSsh2()
  const parsedKey = utils.parseKey(privateKeyData, passphrase)
  if (parsedKey instanceof Error || !parsedKey.isPrivateKey()) return null
  if (!cert.embeddedPublicKeyBlob.equals(parsedKey.getPublicSSH())) return null

  // RSA 证书使用 rsa-sha2-256-cert-v01@openssh.com（OpenSSH 8.8+ 已默认禁用 SHA-1）
  const isRsaCert = cert.certTypeName === 'ssh-rsa-cert-v01@openssh.com'
  const authKeyType = isRsaCert ? 'rsa-sha2-256-cert-v01@openssh.com' : cert.certTypeName

  // 继承 ParsedKey 内部状态符号，保持签名逻辑委托给原私钥，仅替换公钥类型、证书 blob 与 RSA 哈希算法
  const certKeyWrapper = Object.create(parsedKey) as ParsedKey
  const descriptors: PropertyDescriptorMap = {
    type: { value: authKeyType, enumerable: true, configurable: true },
    getPublicSSH: { value: () => cert.rawBlob, enumerable: true, configurable: true }
  }
  if (isRsaCert) {
    descriptors.sign = {
      value: (data: Buffer, algo?: string) => parsedKey.sign(data, algo ?? 'sha256'),
      enumerable: true,
      configurable: true
    }
  }
  Object.defineProperties(certKeyWrapper, descriptors)

  return { certPath, cert, certKeyWrapper }
}
