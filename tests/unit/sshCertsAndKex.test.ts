import { createHmac, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server, utils, type ParsedKey } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/types'

vi.mock('../../src/main/store/repository', () => ({
  getKnownHost: vi.fn(async () => undefined),
  hostKey: (host: string, port: number) => `${host.trim().toLowerCase()}:${port}`,
  upsertKnownHost: vi.fn(async () => {})
}))

import {
  buildConnectConfig,
  buildSshAlgorithms,
  connectClient,
  formatOpenSshHostAddress,
  loadMatchingSidecarCert,
  matchCertPrincipal,
  matchKnownHostPatterns,
  parseOpenSshCertBlob,
  parseOpenSshCertText,
  verifyOpenSshHostCert,
  verifyOpenSshKnownHostsKey
} from '../../src/main/ssh/connectConfig'
import { encodeSshString } from '../../src/main/ssh/connectConfig/opensshCert'
import { sshPoolKey, type SshHop } from '../../src/main/ssh/connectionPool'

/** 规避 ssh2 1.17.0 generateKeyPairSync('ed25519') 约 1/128 概率产出畸形 OpenSSH 私钥的上游抖动 */
function genEd25519(): { private: string; parsed: ParsedKey } {
  for (let i = 0; i < 16; i += 1) {
    const pair = utils.generateKeyPairSync('ed25519')
    const parsed = utils.parseKey(pair.private)
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) {
      return { private: pair.private, parsed }
    }
  }
  throw new Error('failed to generate valid ed25519 test key')
}

function writeU32(val: number): Buffer {
  const b = Buffer.allocUnsafe(4)
  b.writeUInt32BE(val, 0)
  return b
}

function writeU64(val: bigint): Buffer {
  const b = Buffer.allocUnsafe(8)
  b.writeBigUInt64BE(val, 0)
  return b
}

function extractEd25519RawPub(parsed: ParsedKey): Buffer {
  const blob = parsed.getPublicSSH()
  const typeLen = blob.readUInt32BE(0)
  const pkLen = blob.readUInt32BE(4 + typeLen)
  return blob.subarray(8 + typeLen, 8 + typeLen + pkLen)
}

/** 构造真实可密码学验签的 OpenSSH Ed25519 证书（user / host） */
function buildSignedEd25519Cert(opts: {
  subjectPubKey: ParsedKey
  caKey: ParsedKey
  certType: 1 | 2
  keyId?: string
  principals?: string[]
  validAfter: bigint
  validBefore: bigint
  criticalOptions?: Array<[string, string]>
  tamper?: boolean
}): { blob: Buffer; text: string } {
  const certTypeName = 'ssh-ed25519-cert-v01@openssh.com'
  const nonce = randomBytes(32)
  const rawPk = extractEd25519RawPub(opts.subjectPubKey)
  const principalsBuf = Buffer.concat((opts.principals ?? []).map((p) => encodeSshString(p)))
  const criticalBuf = Buffer.concat(
    (opts.criticalOptions ?? []).map(([k, v]) =>
      Buffer.concat([encodeSshString(k), encodeSshString(encodeSshString(v))])
    )
  )
  const caPubBlob = opts.caKey.getPublicSSH()
  const signedPayload = Buffer.concat([
    encodeSshString(certTypeName),
    encodeSshString(nonce),
    encodeSshString(rawPk),
    writeU64(1n),
    writeU32(opts.certType),
    encodeSshString(opts.keyId ?? 'test-cert'),
    encodeSshString(principalsBuf),
    writeU64(opts.validAfter),
    writeU64(opts.validBefore),
    encodeSshString(criticalBuf),
    encodeSshString(Buffer.alloc(0)),
    encodeSshString(Buffer.alloc(0)),
    encodeSshString(caPubBlob)
  ])
  const sig = opts.caKey.sign(signedPayload)
  if (sig instanceof Error) throw sig
  const finalSig = opts.tamper ? Buffer.from(sig.map((b, i) => (i === 0 ? b ^ 0xff : b))) : sig
  const sigContainer = Buffer.concat([encodeSshString('ssh-ed25519'), encodeSshString(finalSig)])
  const blob = Buffer.concat([signedPayload, encodeSshString(sigContainer)])
  return { blob, text: `${certTypeName} ${blob.toString('base64')} test@portix\n` }
}

const tempDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'portix-ssh-cert-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.clearAllMocks()
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('OpenSSH 旁车证书匹配与回退', () => {
  it('匹配的 <key>-cert.pub 通过校验并按「证书优先 → 原私钥回退」执行认证', async () => {
    const dir = await makeTempDir()
    const caKey = genEd25519()
    const userKey = genEd25519()
    const caParsed = caKey.parsed
    const userParsed = userKey.parsed
    const now = 1_700_000_000n

    const keyPath = join(dir, 'id_ed25519')
    await fs.writeFile(keyPath, userKey.private, 'utf8')
    const { text } = buildSignedEd25519Cert({
      subjectPubKey: userParsed,
      caKey: caParsed,
      certType: 1,
      principals: ['ops'],
      validAfter: now - 60n,
      validBefore: now + 60n
    })
    await fs.writeFile(`${keyPath}-cert.pub`, text, 'utf8')

    const matched = await loadMatchingSidecarCert(keyPath, Buffer.from(userKey.private), undefined, now)
    expect(matched).not.toBeNull()
    expect(matched?.cert.certTypeName).toBe('ssh-ed25519-cert-v01@openssh.com')

    // 真实回环 ssh2 Server 仅认原始公钥：客户端应先探证书再自动回退原始私钥登录成功
    const hostKey = genEd25519()
    const algosSeen: string[] = []
    const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
      client.on('authentication', (ctx) => {
        if (ctx.method === 'publickey') {
          algosSeen.push(ctx.key.algo)
          if (ctx.key.algo === 'ssh-ed25519' && ctx.key.data.equals(userParsed.getPublicSSH())) {
            ctx.accept()
            return
          }
        }
        ctx.reject(['publickey'])
      })
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('bind failed')
      const cfg = await buildConnectConfig(
        { host: '127.0.0.1', port: addr.port, username: 'ops', authType: 'privateKey', privateKeyPath: keyPath },
        {},
        { strictHostKey: false } as AppSettings,
        undefined,
        { nowUnixSec: now }
      )
      expect(Array.isArray(cfg.authHandler)).toBe(true)
      const client = await connectClient(cfg)
      client.end()
      expect(algosSeen[0]).toBe('ssh-ed25519-cert-v01@openssh.com')
      expect(algosSeen).toContain('ssh-ed25519')
    } finally {
      server.close()
    }
  })

  it('反例：公钥不匹配、已过期、签名篡改或 host 类型的旁车证书全部被拒并退回原私钥', async () => {
    const dir = await makeTempDir()
    const caParsed = genEd25519().parsed
    const userPair = genEd25519()
    const otherPair = genEd25519()
    const userParsed = userPair.parsed
    const otherParsed = otherPair.parsed
    const now = 1_700_000_000n

    const keyPath = join(dir, 'id_ed25519')
    await fs.writeFile(keyPath, userPair.private, 'utf8')

    // 1. 旁车证书绑了另一把公钥
    const wrongPub = buildSignedEd25519Cert({
      subjectPubKey: otherParsed,
      caKey: caParsed,
      certType: 1,
      validAfter: now - 60n,
      validBefore: now + 60n
    })
    await fs.writeFile(`${keyPath}-cert.pub`, wrongPub.text, 'utf8')
    expect(await loadMatchingSidecarCert(keyPath, Buffer.from(userPair.private), undefined, now)).toBeNull()

    // 2. 已过期证书
    const expired = buildSignedEd25519Cert({
      subjectPubKey: userParsed,
      caKey: caParsed,
      certType: 1,
      validAfter: now - 120n,
      validBefore: now - 10n
    })
    await fs.writeFile(`${keyPath}-cert.pub`, expired.text, 'utf8')
    expect(await loadMatchingSidecarCert(keyPath, Buffer.from(userPair.private), undefined, now)).toBeNull()

    // 3. 签名篡改
    const tampered = buildSignedEd25519Cert({
      subjectPubKey: userParsed,
      caKey: caParsed,
      certType: 1,
      validAfter: now - 60n,
      validBefore: now + 60n,
      tamper: true
    })
    await fs.writeFile(`${keyPath}-cert.pub`, tampered.text, 'utf8')
    expect(await loadMatchingSidecarCert(keyPath, Buffer.from(userPair.private), undefined, now)).toBeNull()

    // 4. host 证书冒充 user 证书
    const hostCert = buildSignedEd25519Cert({
      subjectPubKey: userParsed,
      caKey: caParsed,
      certType: 2,
      validAfter: now - 60n,
      validBefore: now + 60n
    })
    await fs.writeFile(`${keyPath}-cert.pub`, hostCert.text, 'utf8')
    expect(await loadMatchingSidecarCert(keyPath, Buffer.from(userPair.private), undefined, now)).toBeNull()
  })
})

describe('OpenSSH known_hosts @cert-authority / @revoked 主机校验', () => {
  it('支持 @cert-authority 校验、通配/否定/HashedName 与严格 @revoked 拒绝', async () => {
    const dir = await makeTempDir()
    const caParsed = genEd25519().parsed
    const otherCa = genEd25519().parsed
    const hostParsed = genEd25519().parsed
    const caLinePub = `ssh-ed25519 ${caParsed.getPublicSSH().toString('base64')}`
    const hostLinePub = `ssh-ed25519 ${hostParsed.getPublicSSH().toString('base64')}`
    const now = 1_700_000_000n

    const validCert = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: caParsed,
        certType: 2,
        principals: ['app.example.com'],
        validAfter: now - 60n,
        validBefore: now + 60n
      }).blob
    )!
    const wildcardCert = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: caParsed,
        certType: 2,
        principals: ['*.example.com'],
        validAfter: now - 60n,
        validBefore: now + 60n
      }).blob
    )!

    // 1. 合法 CA 签发主机证书通过
    const khCa = `@cert-authority *.example.com,!blocked.example.com ${caLinePub}\n`
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, validCert, now).status).toBe('trusted')
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, wildcardCert, now).status).toBe('trusted')
    // 否定模式排除 blocked.example.com
    expect(verifyOpenSshHostCert(khCa, 'blocked.example.com', 22, wildcardCert, now).status).toBe('no-authority')

    // 2. 反例：未知 CA 回退 no-authority；critical options / 错误 principal / 过期 / 篡改 / user 证书全部拒绝
    const wrongCaCert = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: otherCa,
        certType: 2,
        principals: ['app.example.com'],
        validAfter: now - 60n,
        validBefore: now + 60n
      }).blob
    )!
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, wrongCaCert, now).status).toBe('no-authority')

    const critCert = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: caParsed,
        certType: 2,
        principals: ['app.example.com'],
        validAfter: now - 60n,
        validBefore: now + 60n,
        criticalOptions: [['force-command', 'id']]
      }).blob
    )!
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, critCert, now).status).toBe('invalid')

    const wrongPrincipal = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: caParsed,
        certType: 2,
        principals: ['other.example.com'],
        validAfter: now - 60n,
        validBefore: now + 60n
      }).blob
    )!
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, wrongPrincipal, now).status).toBe('invalid')

    const expired = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: caParsed,
        certType: 2,
        principals: ['app.example.com'],
        validAfter: now - 120n,
        validBefore: now - 5n
      }).blob
    )!
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, expired, now).status).toBe('invalid')

    const userAsHost = parseOpenSshCertBlob(
      buildSignedEd25519Cert({
        subjectPubKey: hostParsed,
        caKey: caParsed,
        certType: 1,
        principals: ['app.example.com'],
        validAfter: now - 60n,
        validBefore: now + 60n
      }).blob
    )!
    expect(verifyOpenSshHostCert(khCa, 'app.example.com', 22, userAsHost, now).status).toBe('invalid')

    // 3. 反例：@revoked 命中主机密钥或 CA 密钥必拒，即使叠加 @cert-authority 与 trustNewHostKey=true
    const khRevokedHost = `${khCa}@revoked * ${hostLinePub}\n`
    expect(verifyOpenSshHostCert(khRevokedHost, 'app.example.com', 22, validCert, now).status).toBe('revoked')

    const khRevokedCa = `${khCa}@revoked * ${caLinePub}\n`
    expect(verifyOpenSshHostCert(khRevokedCa, 'app.example.com', 22, validCert, now).status).toBe('revoked')

    // 端到端通过 buildConnectConfig 的 hostVerifier 验证：trustNewHostKey=true 仍不能绕过 @revoked
    const khPath = join(dir, 'known_hosts')
    await fs.writeFile(khPath, khRevokedHost, 'utf8')
    const cfg = await buildConnectConfig(
      { host: 'app.example.com', port: 22, username: 'ops', authType: 'none' },
      {},
      { strictHostKey: true } as AppSettings,
      undefined,
      { trustNewHostKey: true, openSshKnownHostsPath: khPath, nowUnixSec: now }
    )
    expect(cfg.hostVerifier?.(validCert.rawBlob)).toBe(false)
    expect(cfg.hostVerifier?.(hostParsed.getPublicSSH())).toBe(false)

    // HashedName 与非 22 端口校验
    const salt = Buffer.from('0123456789abcdef0123')
    const target = formatOpenSshHostAddress('db.internal', 2222)
    expect(target).toBe('[db.internal]:2222')
    const hashed = `|1|${salt.toString('base64')}|${createHmac('sha1', salt).update(target).digest('base64')}`
    expect(matchKnownHostPatterns(hashed, target)).toBe(true)
    expect(matchKnownHostPatterns(hashed, 'db.internal')).toBe(false)
    expect(
      verifyOpenSshKnownHostsKey(`@revoked ${hashed} ${hostLinePub}\n`, 'db.internal', 2222, hostParsed.getPublicSSH())
    ).toBe('revoked')

    expect(matchCertPrincipal('*.example.com', 'a.example.com')).toBe(true)
    expect(matchCertPrincipal('*.example.com', 'example.com')).toBe(false)
    expect(parseOpenSshCertText('not-a-cert')).toBeNull()
  })
})

describe('延迟压缩 zlib@openssh.com 与现代强 KEX 优先级', () => {
  it('默认禁用压缩且强 KEX 前置；开启 compression 后优先 zlib@openssh.com 并隔离连接池键', () => {
    const modern = buildSshAlgorithms()
    expect(modern.compress).toEqual(['none'])
    expect(modern.kex?.[0]).toMatch(/^(mlkem768x25519|sntrup761x25519|curve25519-sha256)/)
    expect(modern.kex).not.toContain('diffie-hellman-group1-sha1')

    const compressed = buildSshAlgorithms({ compression: true })
    expect(compressed.compress?.[0]).toBe('zlib@openssh.com')
    expect(compressed.compress).toContain('none')

    const legacyAndCompressed = buildSshAlgorithms({ legacyAlgorithms: true, compression: true })
    expect(legacyAndCompressed.compress?.[0]).toBe('zlib@openssh.com')
    expect(legacyAndCompressed.kex?.[0]).toMatch(/^(mlkem768x25519|sntrup761x25519|curve25519-sha256)/)
    expect(legacyAndCompressed.kex).toContain('diffie-hellman-group14-sha1')

    const baseHop: SshHop = {
      host: '10.0.0.2',
      port: 22,
      username: 'ops',
      authType: 'none',
      config: { authHandler: ['none'] },
      strictHostKey: true
    }
    expect(sshPoolKey(baseHop)).not.toBe(sshPoolKey({ ...baseHop, compression: true }))
  })
})
