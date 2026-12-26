import type { ConnectConfig } from 'ssh2'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { AppSettings, AuthType } from '@shared/types'
import { getKnownHost, hostKey, upsertKnownHost } from '../store/repository'
import type { PlainSecret } from '../store/vault'
import { createFallbackAgent, resolveAgentCandidates } from './connectConfig/agent'
import {
  hostKeyFingerprint,
  hostKeyMismatches,
  isLegacyFingerprint,
  legacyHostKeyFingerprint
} from './connectConfig/hostKey'
import { LEGACY_ALGORITHMS } from './connectConfig/legacyAlgorithms'
import { READY_TIMEOUT_MS } from './connectConfig/transport'

export {
  agentCacheKey,
  createFallbackAgent,
  OPENSSH_AGENT_PIPE,
  PAGEANT_AGENT_SPEC,
  resolveAgentCandidates
} from './connectConfig/agent'

export {
  hostKeyFingerprint,
  hostKeyMismatches,
  isLegacyFingerprint,
  legacyHostKeyFingerprint,
  probeHostFingerprint,
  takeHostKeyMismatch
} from './connectConfig/hostKey'
export { isNegotiationError, LEGACY_ALGORITHMS } from './connectConfig/legacyAlgorithms'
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
  onFingerprint?: (fingerprint: string) => void,
  /** 用户已确认「更新指纹」：本次直接放行并把新指纹写回记录 */
  options: { trustNewHostKey?: boolean } = {}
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

  // 老设备兼容：仅在连接显式开启时挂载，且直接复用同一个常量对象
  if (target.legacyAlgorithms === true) cfg.algorithms = LEGACY_ALGORITHMS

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
    try {
      cfg.privateKey = await fs.readFile(keyPath)
    } catch {
      throw new Error(`私钥文件无法读取：${keyPath}`)
    }
    if (secret.passphrase) cfg.passphrase = secret.passphrase
    cfg.authHandler = ['publickey']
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
    const known = await getKnownHost(target.host, target.port)
    // 注意：这里刻意不设 cfg.hostHash。
    // ssh2 在设了 hostHash 时会把摘要转成 hex 再交给校验函数 —— 那时我们拿到的是
    // 「sha256 的 hex」，却拼了一个 "SHA256:" 前缀存起来，指纹永远是错的；
    // 现在统一用 hostKeyFingerprint(rawKey) 算，格式与 OpenSSH 的 SHA256:base64 一致。
    cfg.hostVerifier = (key: Buffer): boolean => {
      const fp = hostKeyFingerprint(key)
      onFingerprint?.(fp)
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
        ? legacyHostKeyFingerprint(key)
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
        at: Date.now()
      })
      return false
    }
  }

  return cfg
}
