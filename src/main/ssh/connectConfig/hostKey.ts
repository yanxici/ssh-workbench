import type { ConnectConfig } from 'ssh2'
import { createHash } from 'node:crypto'
import { hostKey } from '../../store/repository'
import { loadSsh2 } from '../ssh2Loader'
import { isNegotiationError, LEGACY_ALGORITHMS } from './legacyAlgorithms'

/**
 * 最近一次主机指纹冲突（host:port → 实际指纹 / 已知指纹）。
 *
 * 不能靠「在 hostVerifier 里 throw」把冲突抛给上层：那个回调是在 ssh2 的
 * 密钥交换流程里被同步调用的，抛异常会打断协议状态机，错误信息也变成
 * 一句含糊的 "Host denied"。所以校验器只负责记录事实并返回 false，
 * 连接随后以标准方式失败，上层再到这里取真正的旧/新指纹。
 */
export type HostKeyFailureReason = 'mismatch' | 'revoked' | 'cert-invalid'

export interface HostKeyMismatchRecord {
  host: string
  port: number
  actual: string
  known: string | null
  reason?: HostKeyFailureReason
  detail?: string
  at: number
}

export const hostKeyMismatches = new Map<string, HostKeyMismatchRecord>()

// 标记在本次握手中通过 @cert-authority 信任且未落在 known-hosts.json 同指纹记录的 verifier，
// 供连接池识别并跳过入池，避免后续 refresh() 与 trustedChain 永久不匹配。
const caTrustedVerifiers = new WeakSet<object>()

export function markCaTrustedHostVerifier(verifier: unknown): void {
  if (typeof verifier === 'function') caTrustedVerifiers.add(verifier)
}

export function clearCaTrustedHostVerifier(verifier: unknown): void {
  if (typeof verifier === 'function') caTrustedVerifiers.delete(verifier)
}

export function consumeCaTrustedHostVerifier(verifier: unknown): boolean {
  if (typeof verifier !== 'function') return false
  const hit = caTrustedVerifiers.has(verifier)
  if (hit) caTrustedVerifiers.delete(verifier)
  return hit
}

/** 取某 host:port 的指纹冲突/吊销/证书无效记录（成功后不会自动清除，按时间判断新鲜度） */
export function takeHostKeyMismatch(
  host: string,
  port: number,
  maxAgeMs = 60_000
): {
  actual: string
  known: string | null
  reason?: HostKeyFailureReason
  detail?: string
} | null {
  /* 与 known-hosts 共用同一个归一化函数，避免两边大小写规则漂移 */
  const key = hostKey(host, port)
  const hit = hostKeyMismatches.get(key)
  if (!hit) return null
  if (Date.now() - hit.at > maxAgeMs) {
    hostKeyMismatches.delete(key)
    return null
  }
  return {
    actual: hit.actual,
    known: hit.known,
    ...(hit.reason ? { reason: hit.reason } : {}),
    ...(hit.detail ? { detail: hit.detail } : {})
  }
}

/**
 * 把原始主机公钥算成 OpenSSH 风格的指纹：`SHA256:<base64(sha256(key))>`。
 *
 * 必须是「先 sha256、再 base64」——直接 base64 原始公钥会得到一个看起来很像、
 * 但与 `ssh-keygen -lf` 完全对不上的值，排查时极具误导性。
 */
export function hostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

/**
 * 旧版本的错误格式指纹（SHA256 十六进制）。
 *
 * 历史实现给 ssh2 设了 `hostHash = 'sha256'`，ssh2 会把摘要转成 hex 字符串
 * 再交给校验函数，代码又对它做了一次 base64 —— 存下来的是 `SHA256:<hex>`。
 * 这是非标准格式，但老用户的数据里全是它；升级后如果只认新格式，
 * 每台设备都会「指纹不匹配」而连不上。所以校验时两种都认，
 * 命中旧格式就顺手把记录迁移成标准格式。
 */
export function legacyHostKeyFingerprint(key: Buffer): string {
  return `SHA256:${createHash('sha256').update(key).digest('hex')}`
}

/** 记录里的指纹是否是旧版本写下的错误格式 */
export function isLegacyFingerprint(fingerprint: string): boolean {
  return /^SHA256:[0-9a-f]{64}$/.test(fingerprint)
}

/**
 * 计算某个 host:port 当前的主机指纹（独立握手一次再断开）。
 *
 * 「更新指纹」需要先知道设备现在的指纹是什么，才能向用户展示「旧 → 新」的对比；
 * 而真正的连接流程一旦发现不匹配就会拒绝握手，拿不到这个值。
 * 所以这里用 hostVerifier 只做记录、不做拦截，握手成功后立刻断开。
 */
function probeOnce(
  host: string,
  port: number,
  timeoutMs: number,
  legacy: boolean
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const { Client } = loadSsh2()
    const client = new Client()
    let fingerprint: string | null = null
    let settled = false
    const done = (err: Error | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        client.end()
      } catch {
        /* ignore */
      }
      if (err) reject(err)
      else if (fingerprint) resolve(fingerprint)
      else reject(new Error('未能获取主机密钥指纹'))
    }
    const timer = setTimeout(
      () => done(new Error(`获取主机指纹超时（${Math.round(timeoutMs / 1000)}s）`)),
      timeoutMs
    )
    client.on('error', (err: Error) => {
      // 认证失败一定发生在主机密钥之后：这时指纹已经拿到了，别把成功当失败
      if (fingerprint) done(null)
      else done(err)
    })
    client.once('ready', () => done(null))
    const cfg: ConnectConfig = {
      host,
      port,
      username: 'fingerprint-probe',
      hostVerifier: (key: Buffer): boolean => {
        fingerprint = hostKeyFingerprint(key)
        return true
      },
      readyTimeout: timeoutMs
    }
    if (legacy) cfg.algorithms = LEGACY_ALGORITHMS
    // 只等握手：主机密钥交换完成即可拿到指纹，随后（多半是认证被拒）立刻收工。
    client
      .on('handshake', () => {
        if (fingerprint) done(null)
      })
      .connect(cfg)
  })
}

/**
 * 探测某个 host:port 当前的主机指纹（独立握手一次再断开）。
 *
 * 先用默认算法握手；如果设备太老、算法根本谈不拢（no matching / Unable to
 * negotiate），自动换 LEGACY_ALGORITHMS 再试一次。探测只取公钥指纹，既不认证
 * 也不免密登录，所以这一层自动回退不改变安全模型 —— 它只是让「设置 → 已知
 * 主机」这种没有连接配置可依的入口也能探到老设备。
 */
export async function probeHostFingerprint(
  host: string,
  port: number,
  timeoutMs = 10000
): Promise<string> {
  try {
    return await probeOnce(host, port, timeoutMs, false)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (!isNegotiationError(msg)) throw err
    return probeOnce(host, port, timeoutMs, true)
  }
}
