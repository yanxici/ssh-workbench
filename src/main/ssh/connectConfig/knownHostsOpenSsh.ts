import { createHmac, timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { hostKeyFingerprint } from './hostKey'
import { verifyOpenSshCertSignature, type ParsedOpenSshCert } from './opensshCert'

/**
 * OpenSSH `known_hosts` 增强解析与主机 CA / 吊销校验。
 *
 * 支持：
 * - `@cert-authority` 主机 CA 权威信任（含签名、类型、principal、有效期与关键选项检查）
 * - `@revoked` 严格吊销拒绝（命中主机密钥或签名 CA 密钥均高于一切策略直接拒绝）
 * - HashedName (`|1|salt|hmac-sha1`)、通配符 (`*` / `?`)、否定模式 (`!pattern`)、非 22 端口 `[host]:port`
 */

export type KnownHostMarker = 'cert-authority' | 'revoked'

export interface OpenSshKnownHostEntry {
  marker?: KnownHostMarker
  patterns: string
  keyType: string
  keyBlob: Buffer
  fingerprint: string
}

export type OpenSshKeyCheckStatus = 'revoked' | 'matched' | 'mismatch' | 'unknown'

export type HostCertVerifyResult =
  | { status: 'trusted'; caFingerprint: string }
  | { status: 'no-authority' }
  | { status: 'revoked'; reason: string }
  | { status: 'invalid'; reason: string }

/** 按 OpenSSH 规则格式化主机地址：22 端口用裸主机名，其余端口用 `[host]:port` */
export function formatOpenSshHostAddress(host: string, port: number): string {
  const normalized = host.trim().toLowerCase()
  return port === 22 ? normalized : `[${normalized}]:${port}`
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchSinglePattern(pattern: string, target: string): boolean {
  if (!pattern) return false
  if (pattern.includes('*') || pattern.includes('?')) {
    const regexStr = escapeRegex(pattern).replace(/\\\*/g, '.*').replace(/\\\?/g, '.')
    return new RegExp(`^${regexStr}$`, 'i').test(target)
  }
  return pattern.toLowerCase() === target.toLowerCase()
}

/** 匹配 OpenSSH known_hosts 的 host 字段（支持 HashedName、逗号多模式、通配与 `!` 否定） */
export function matchKnownHostPatterns(patternsField: string, target: string): boolean {
  if (patternsField.startsWith('|1|')) {
    const parts = patternsField.split('|')
    if (parts.length !== 4 || parts[1] !== '1') return false
    const salt = Buffer.from(parts[2], 'base64')
    const expected = Buffer.from(parts[3], 'base64')
    if (salt.length === 0 || expected.length !== 20) return false
    const actual = createHmac('sha1', salt).update(target, 'utf8').digest()
    return actual.length === expected.length && timingSafeEqual(actual, expected)
  }

  let matched = false
  for (const raw of patternsField.split(',')) {
    const item = raw.trim()
    if (!item) continue
    const negated = item.startsWith('!')
    const pat = negated ? item.slice(1) : item
    if (matchSinglePattern(pat, target)) {
      if (negated) return false
      matched = true
    }
  }
  return matched
}

/** 匹配 OpenSSH 证书 principal（精确不区分大小写，或 `*.suffix` 域名通配） */
export function matchCertPrincipal(pattern: string, host: string): boolean {
  const pat = pattern.trim().toLowerCase()
  const target = host.trim().toLowerCase()
  if (!pat || !target) return false
  if (pat === target) return true
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2)
    if (!suffix || target.length <= suffix.length + 1) return false
    const dotIdx = target.length - suffix.length - 1
    return target[dotIdx] === '.' && target.endsWith(suffix)
  }
  return false
}

/** 解析 OpenSSH known_hosts 文本，忽略注释与空行，容忍单行畸形 */
export function parseOpenSshKnownHosts(text: string): OpenSshKnownHostEntry[] {
  const entries: OpenSshKnownHostEntry[] = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const tokens = line.split(/\s+/)
    let idx = 0
    let marker: KnownHostMarker | undefined
    if (tokens[0] === '@cert-authority') {
      marker = 'cert-authority'
      idx = 1
    } else if (tokens[0] === '@revoked') {
      marker = 'revoked'
      idx = 1
    } else if (tokens[0].startsWith('@')) {
      // 未知标记按 OpenSSH 语义忽略该行
      continue
    }
    if (tokens.length < idx + 3) continue
    const patterns = tokens[idx]
    const keyType = tokens[idx + 1]
    const keyB64 = tokens[idx + 2]
    const keyBlob = Buffer.from(keyB64, 'base64')
    if (keyBlob.length === 0) continue
    entries.push({
      marker,
      patterns,
      keyType,
      keyBlob,
      fingerprint: hostKeyFingerprint(keyBlob)
    })
  }
  return entries
}

/**
 * 校验普通主机公钥与 OpenSSH `known_hosts` 的匹配状态。
 * 任意匹配目标地址的 `@revoked` 条目只要命中同一公钥，立即返回 `'revoked'`。
 */
export function verifyOpenSshKnownHostsKey(
  text: string,
  host: string,
  port: number,
  rawHostKeyBlob: Buffer
): OpenSshKeyCheckStatus {
  if (!text.trim()) return 'unknown'
  const target = formatOpenSshHostAddress(host, port)
  const fp = hostKeyFingerprint(rawHostKeyBlob)
  const entries = parseOpenSshKnownHosts(text)

  let status: OpenSshKeyCheckStatus = 'unknown'
  for (const entry of entries) {
    if (!matchKnownHostPatterns(entry.patterns, target)) continue
    if (entry.marker === 'cert-authority') continue
    const sameKey = entry.fingerprint === fp && entry.keyBlob.equals(rawHostKeyBlob)
    if (entry.marker === 'revoked') {
      if (sameKey) return 'revoked'
      continue
    }
    if (sameKey) {
      status = 'matched'
    } else if (status === 'unknown') {
      status = 'mismatch'
    }
  }
  return status
}

/**
 * 依据 OpenSSH `known_hosts` 中的 `@cert-authority` 与 `@revoked` 规则校验主机证书。
 * 规则：
 * 1. 主机公钥或签名 CA 公钥任一命中 `@revoked` -> 立即返回 `revoked`（高于 `@cert-authority`）；
 * 2. 无匹配 `@cert-authority` 或签发 CA 不在可信列表中 -> 返回 `no-authority`（回退常规主机密钥校验）；
 * 3. 校验 host 证书类型、严禁未知 critical options、校验 principal 与有效期并执行密码学验签。
 */
export function verifyOpenSshHostCert(
  text: string,
  host: string,
  port: number,
  cert: ParsedOpenSshCert,
  nowUnixSec: bigint = BigInt(Math.floor(Date.now() / 1000))
): HostCertVerifyResult {
  if (!text.trim()) return { status: 'no-authority' }
  const target = formatOpenSshHostAddress(host, port)
  const hostFp = hostKeyFingerprint(cert.embeddedPublicKeyBlob)
  const caFp = hostKeyFingerprint(cert.signatureKeyBlob)
  const entries = parseOpenSshKnownHosts(text)

  const trustedCaBlobs: Buffer[] = []
  for (const entry of entries) {
    if (!matchKnownHostPatterns(entry.patterns, target)) continue
    if (entry.marker === 'revoked') {
      const revokedHost =
        entry.fingerprint === hostFp && entry.keyBlob.equals(cert.embeddedPublicKeyBlob)
      const revokedCa =
        entry.fingerprint === caFp && entry.keyBlob.equals(cert.signatureKeyBlob)
      if (revokedHost || revokedCa) {
        return {
          status: 'revoked',
          reason: revokedCa ? '签发该主机证书的 CA 密钥已被 @revoked 吊销' : '该主机公钥已被 @revoked 吊销'
        }
      }
      continue
    }
    if (entry.marker === 'cert-authority') {
      trustedCaBlobs.push(entry.keyBlob)
    }
  }

  if (trustedCaBlobs.length === 0) return { status: 'no-authority' }

  const caTrusted = trustedCaBlobs.some((blob) => blob.equals(cert.signatureKeyBlob))
  if (!caTrusted) return { status: 'no-authority' }

  if (cert.certType !== 'host') {
    return { status: 'invalid', reason: '证书类型不是主机证书（CertType != host）' }
  }
  if (cert.criticalOptions.size > 0) {
    return { status: 'invalid', reason: '主机证书包含不支持的关键选项（critical options）' }
  }
  if (
    cert.validPrincipals.length > 0 &&
    !cert.validPrincipals.some((principal) => matchCertPrincipal(principal, host))
  ) {
    return { status: 'invalid', reason: `主机证书 principal 与目标主机 ${host} 不匹配` }
  }
  if (nowUnixSec < cert.validAfter || nowUnixSec >= cert.validBefore) {
    return { status: 'invalid', reason: '主机证书尚未生效或已过期' }
  }
  if (!verifyOpenSshCertSignature(cert)) {
    return { status: 'invalid', reason: '主机证书 CA 签名验证失败' }
  }

  return { status: 'trusted', caFingerprint: caFp }
}

/** 读取本机 OpenSSH `~/.ssh/known_hosts`（文件不存在时返回空串，绝不阻塞建连） */
export async function readDefaultOpenSshKnownHosts(customPath?: string): Promise<string> {
  const file = customPath ?? join(homedir(), '.ssh', 'known_hosts')
  try {
    return await fs.readFile(file, 'utf8')
  } catch {
    return ''
  }
}
