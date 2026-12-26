import type { ConnectConfig, PublicKeyAuthMethod } from 'ssh2'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AppSettings, AuthType } from '@shared/types'
import { getKnownHost, hostKey, upsertKnownHost } from '../store/repository'
import type { PlainSecret } from '../store/vault'
import { createFallbackAgent, resolveAgentCandidates } from './connectConfig/agent'
import {
  clearCaTrustedHostVerifier,
  hostKeyFingerprint,
  hostKeyMismatches,
  isLegacyFingerprint,
  legacyHostKeyFingerprint,
  markCaTrustedHostVerifier
} from './connectConfig/hostKey'
import {
  readDefaultOpenSshKnownHosts,
  verifyOpenSshHostCert,
  verifyOpenSshKnownHostsKey
} from './connectConfig/knownHostsOpenSsh'
import {
  buildSshAlgorithms,
  hasExtraStrongKex,
  LEGACY_ALGORITHMS
} from './connectConfig/legacyAlgorithms'
import { loadMatchingSidecarCert, parseOpenSshCertBlob } from './connectConfig/opensshCert'
import { READY_TIMEOUT_MS } from './connectConfig/transport'

export {
  agentCacheKey,
  createFallbackAgent,
  OPENSSH_AGENT_PIPE,
  PAGEANT_AGENT_SPEC,
  resolveAgentCandidates
} from './connectConfig/agent'

export {
  consumeCaTrustedHostVerifier,
  hostKeyFingerprint,
  hostKeyMismatches,
  isLegacyFingerprint,
  legacyHostKeyFingerprint,
  probeHostFingerprint,
  takeHostKeyMismatch,
  type HostKeyFailureReason,
  type HostKeyMismatchRecord
} from './connectConfig/hostKey'
export {
  formatOpenSshHostAddress,
  matchCertPrincipal,
  matchKnownHostPatterns,
  parseOpenSshKnownHosts,
  readDefaultOpenSshKnownHosts,
  verifyOpenSshHostCert,
  verifyOpenSshKnownHostsKey
} from './connectConfig/knownHostsOpenSsh'
export {
  buildSshAlgorithms,
  isNegotiationError,
  LEGACY_ALGORITHMS
} from './connectConfig/legacyAlgorithms'
export {
  loadMatchingSidecarCert,
  parseOpenSshCertBlob,
  parseOpenSshCertText,
  sidecarCertPath,
  verifyOpenSshCertSignature
} from './connectConfig/opensshCert'
export {
  ensureOpenSshCertAuthShim,
  resolveCertInnerSigAlgo
} from './connectConfig/opensshCertAuthShim'
export {
  connectClient,
  connectWithOptionalProxy,
  forwardThrough,
  humanizeConnectError,
  READY_TIMEOUT_MS
} from './connectConfig/transport'

/**
 * 连接配置构建与建连原语 —— 会话管理（sessionManager）与「测试连接」共用。
 */

export interface ConnectTarget {
  host: string
  port: number
  username: string
  authType: AuthType
  privateKeyPath?: string
  /** 老设备兼容算法开关（旧固件只支持 group1-sha1 / ssh-dss / 3des-cbc 等） */
  legacyAlgorithms?: boolean
  /** 启用 SSH Agent 转发（默认关闭） */
  forwardAgent?: boolean
  /** 启用 OpenSSH 延迟压缩 zlib@openssh.com（默认关闭） */
  compression?: boolean
}

/** 展开路径中的 ~ */
export function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

/**
 * 组装 ssh2 连接配置：认证方式 + 主机指纹校验。
 * @param onFingerprint 指纹计算后回调（无论是否已有记录）
 */
export async function buildConnectConfig(
  target: ConnectTarget,
  secret: PlainSecret,
  settings: AppSettings,
  onFingerprint?: (fingerprint: string, meta?: { caTrusted?: boolean }) => void,
  /** 用户已确认「更新指纹」：本次直接放行并把新指纹写回记录 */
  options: {
    trustNewHostKey?: boolean
    /** 可选 OpenSSH known_hosts 路径（缺省读 ~/.ssh/known_hosts，测试可注入） */
    openSshKnownHostsPath?: string
    /** 可选当前 Unix 秒时间戳（证书有效期校验与边界测试用） */
    nowUnixSec?: bigint
  } = {}
): Promise<ConnectConfig> {
  const cfg: ConnectConfig = {
    host: target.host,
    port: target.port,
    username: target.username,
    readyTimeout: READY_TIMEOUT_MS,
    keepaliveInterval: 15000,
    keepaliveCountMax: 3,
    tryKeyboard: true
  }

  // 按主机选项挂载算法配置：
  // - 开启延迟压缩（zlib@openssh.com）时组装含压缩与现代强 KEX 的算法表；
  // - 仅开启老设备兼容算法时直接复用 LEGACY_ALGORITHMS 常量引用（保证现代算法优先）；
  // - 运行时支持额外后量子 KEX 时自动前置；其余默认路径不挂载多余字段，沿用 ssh2 curve25519 优先默认集。
  if (target.compression === true) {
    cfg.algorithms = buildSshAlgorithms({
      legacyAlgorithms: target.legacyAlgorithms,
      compression: true
    })
  } else if (target.legacyAlgorithms === true) {
    cfg.algorithms = LEGACY_ALGORITHMS
  } else if (hasExtraStrongKex()) {
    cfg.algorithms = buildSshAlgorithms({ legacyAlgorithms: false, compression: false })
  }

  const resolveAgentOrThrow = (purpose: 'auth' | 'forward'): ReturnType<typeof createFallbackAgent> => {
    const candidates = resolveAgentCandidates()
    if (candidates.length === 0) {
      throw new Error(
        purpose === 'forward'
          ? '无法启用 SSH Agent 转发：未检测到可用的 SSH Agent（SSH_AUTH_SOCK 未设置）'
          : '未检测到 SSH Agent（SSH_AUTH_SOCK 未设置）'
      )
    }
    return createFallbackAgent(candidates)
  }

  if (target.authType === 'none') {
    cfg.tryKeyboard = false
    cfg.authHandler = ['none']
  } else if (target.authType === 'password') {
    if (!secret.password) {
      throw new Error('该连接未保存密码，请编辑连接补全凭据，或改用「无密码」认证')
    }
    cfg.password = secret.password
    // 按 RFC 4252 §5.2 前置探测 none，支持未设密码的 OpenWrt / Dropbear 等设备直连
    cfg.authHandler = ['none', 'password', 'keyboard-interactive']
  } else if (target.authType === 'privateKey') {
    if (!target.privateKeyPath) throw new Error('该连接未指定私钥路径')
    const keyPath = expandHome(target.privateKeyPath)
    let rawKey: Buffer
    try {
      rawKey = await fs.readFile(keyPath)
    } catch {
      throw new Error(`私钥文件无法读取：${keyPath}`)
    }
    cfg.privateKey = rawKey
    if (secret.passphrase) cfg.passphrase = secret.passphrase

    // 若同目录存在匹配且有效期的 <key>-cert.pub 旁车用户证书，优先尝试证书认证并自动回退原私钥
    const sidecar = await loadMatchingSidecarCert(
      keyPath,
      rawKey,
      secret.passphrase,
      options.nowUnixSec
    )
    if (sidecar) {
      const certMethod: PublicKeyAuthMethod = {
        type: 'publickey',
        username: target.username,
        key: sidecar.certKeyWrapper
      }
      const rawMethod: PublicKeyAuthMethod = {
        type: 'publickey',
        username: target.username,
        key: rawKey,
        passphrase: secret.passphrase
      }
      cfg.authHandler = [certMethod, rawMethod]
    } else {
      cfg.authHandler = ['publickey']
    }
  } else {
    // SSH Agent：优先 SSH_AUTH_SOCK；Windows 下自动在 OpenSSH Agent 命名管道与 Pageant 间回退
    cfg.agent = resolveAgentOrThrow('auth')
    cfg.authHandler = ['agent']
  }

  if (target.forwardAgent === true) {
    cfg.agent = cfg.agent ?? resolveAgentOrThrow('forward')
    cfg.agentForward = true
  }

  if (settings.strictHostKey) {
    const [known, openSshKnownHosts] = await Promise.all([
      getKnownHost(target.host, target.port),
      readDefaultOpenSshKnownHosts(options.openSshKnownHostsPath)
    ])
    // 注意：这里刻意不设 cfg.hostHash。
    // ssh2 在设了 hostHash 时会把摘要转成 hex 再交给校验函数 —— 那时我们拿到的是
    // 「sha256 的 hex」，却拼了一个 "SHA256:" 前缀存起来，指纹永远是错的；
    // 现在统一用 hostKeyFingerprint(rawKey) 算，格式与 OpenSSH 的 SHA256:base64 一致。
    const hostVerifier = (key: Buffer): boolean => {
      clearCaTrustedHostVerifier(hostVerifier)
      let keyToCheck = key
      const hostCert = parseOpenSshCertBlob(key)
      if (hostCert) {
        keyToCheck = hostCert.embeddedPublicKeyBlob
        const certFp = hostKeyFingerprint(keyToCheck)
        const certRes = verifyOpenSshHostCert(
          openSshKnownHosts,
          target.host,
          target.port,
          hostCert,
          options.nowUnixSec
        )
        onFingerprint?.(certFp, { caTrusted: certRes.status === 'trusted' })
        if (certRes.status === 'trusted') {
          if (known?.fingerprint !== certFp) {
            markCaTrustedHostVerifier(hostVerifier)
          }
          hostKeyMismatches.delete(hostKey(target.host, target.port))
          return true
        }
        if (certRes.status === 'revoked' || certRes.status === 'invalid') {
          hostKeyMismatches.set(hostKey(target.host, target.port), {
            host: target.host,
            port: target.port,
            actual: certFp,
            known: known?.fingerprint ?? null,
            reason: certRes.status === 'revoked' ? 'revoked' : 'cert-invalid',
            detail: certRes.reason,
            at: Date.now()
          })
          return false
        }
      }

      const fp = hostKeyFingerprint(keyToCheck)
      if (!hostCert) onFingerprint?.(fp)

      // OpenSSH known_hosts 的 @revoked 优先级高于一切（含 trustNewHostKey）
      const openSshStatus = verifyOpenSshKnownHostsKey(
        openSshKnownHosts,
        target.host,
        target.port,
        keyToCheck
      )
      if (openSshStatus === 'revoked') {
        hostKeyMismatches.set(hostKey(target.host, target.port), {
          host: target.host,
          port: target.port,
          actual: fp,
          known: known?.fingerprint ?? null,
          reason: 'revoked',
          detail: '该主机公钥已被 OpenSSH known_hosts 中的 @revoked 规则吊销',
          at: Date.now()
        })
        return false
      }

      if (!known) {
        void upsertKnownHost({
          host: target.host,
          port: target.port,
          fingerprint: fp,
          addedAt: Date.now()
        })
        return true
      }
      const legacy = isLegacyFingerprint(known.fingerprint)
        ? legacyHostKeyFingerprint(keyToCheck)
        : null
      if (known.fingerprint === fp || (legacy !== null && known.fingerprint === legacy)) {
        // 旧格式记录：校验通过后静默迁移成 OpenSSH 风格，免得一直背着历史包袱
        if (known.fingerprint !== fp) {
          void upsertKnownHost({
            host: target.host,
            port: target.port,
            fingerprint: fp,
            addedAt: known.addedAt
          })
        }
        hostKeyMismatches.delete(hostKey(target.host, target.port))
        return true
      }

      // 用户点了「更新指纹」：接受并把这个记录改写为新值
      if (options.trustNewHostKey) {
        void upsertKnownHost({
          host: target.host,
          port: target.port,
          fingerprint: fp,
          addedAt: Date.now()
        })
        return true
      }
      // 记录冲突事实供上层展示「旧 → 新」，然后按标准方式拒绝握手
      hostKeyMismatches.set(hostKey(target.host, target.port), {
        host: target.host,
        port: target.port,
        actual: fp,
        known: known.fingerprint,
        reason: 'mismatch',
        at: Date.now()
      })
      return false
    }
    cfg.hostVerifier = hostVerifier
  }

  return cfg
}
