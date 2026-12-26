import { createHmac, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server, utils, type ParsedKey } from 'ssh2'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AppSettings } from '@shared/types'

vi.mock('electron', () => ({
  app: {
    getPath: () => tmpdir(),
    getVersion: () => '2.9.6-test'
  }
}))
vi.mock('../../src/main/store/repository', () => ({
  getKnownHost: vi.fn(async () => undefined),
  getSettings: vi.fn(async () => ({ strictHostKey: true })),
  hostKey: (host: string, port: number) => `${host.trim().toLowerCase()}:${port}`,
  upsertKnownHost: vi.fn(async () => {})
}))

import {
  buildConnectConfig,
  buildSshAlgorithms,
  connectClient,
  ensureOpenSshCertAuthShim,
  formatOpenSshHostAddress,
  loadMatchingSidecarCert,
  matchCertPrincipal,
  matchKnownHostPatterns,
  parseOpenSshCertBlob,
  parseOpenSshCertText,
  takeHostKeyMismatch,
  verifyOpenSshHostCert,
  verifyOpenSshKnownHostsKey
} from '../../src/main/ssh/connectConfig'
import * as knownHostsOpenSsh from '../../src/main/ssh/connectConfig/knownHostsOpenSsh'
import { encodeSshString } from '../../src/main/ssh/connectConfig/opensshCert'
import { hostKeyMismatchMessage } from '../../src/main/ssh/session/connectOps'
import { SshConnectionPool, sshPoolKey, type SshHop } from '../../src/main/ssh/connectionPool'
import { loadSsh2ProtocolInternals } from '../../src/main/ssh/ssh2Loader'
import { testConnection } from '../../src/main/ssh/testConnection'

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

function buildSignedCertForKey(opts: {
  certTypeName: string
  subjectPubKey: ParsedKey
  caKey: ParsedKey
  certType: 1 | 2
  principals?: string[]
  validAfter: bigint
  validBefore: bigint
}): { blob: Buffer; text: string } {
  const pubBlob = opts.subjectPubKey.getPublicSSH()
  // 跳过开头的 string(keyType) 直接取余下公钥字段（Ed25519 pk / ECDSA curve+Q / RSA e+n）
  const typeLen = pubBlob.readUInt32BE(0)
  const keyBody = pubBlob.subarray(4 + typeLen)
  const nonce = randomBytes(32)
  const principalsBuf = Buffer.concat((opts.principals ?? []).map((p) => encodeSshString(p)))
  const caPubBlob = opts.caKey.getPublicSSH()
  const signedPayload = Buffer.concat([
    encodeSshString(opts.certTypeName),
    encodeSshString(nonce),
    keyBody,
    writeU64(1n),
    writeU32(opts.certType),
    encodeSshString('cert-wire-test'),
    encodeSshString(principalsBuf),
    writeU64(opts.validAfter),
    writeU64(opts.validBefore),
    encodeSshString(Buffer.alloc(0)),
    encodeSshString(Buffer.alloc(0)),
    encodeSshString(Buffer.alloc(0)),
    encodeSshString(caPubBlob)
  ])
  const sig = opts.caKey.sign(signedPayload)
  if (sig instanceof Error) throw sig
  const sigContainer = Buffer.concat([encodeSshString('ssh-ed25519'), encodeSshString(sig)])
  const blob = Buffer.concat([signedPayload, encodeSshString(sigContainer)])
  return { blob, text: `${opts.certTypeName} ${blob.toString('base64')} wire@portix\n` }
}

function readWireString(buf: Buffer, offset: number): { data: Buffer; next: number } {
  const len = buf.readUInt32BE(offset)
  return { data: buf.subarray(offset + 4, offset + 4 + len), next: offset + 4 + len }
}

function ecdsaSshToDerForVerify(sshSig: Buffer): Buffer {
  const r = readWireString(sshSig, 0)
  const s = readWireString(sshSig, r.next)
  const encInt = (raw: Buffer): Buffer => {
    let start = 0
    while (start < raw.length - 1 && raw[start] === 0) start++
    const v = raw.subarray(start)
    const pad = (v[0] & 0x80) !== 0
    return Buffer.concat([Buffer.from([0x02, v.length + (pad ? 1 : 0)]), ...(pad ? [Buffer.from([0x00])] : []), v])
  }
  const body = Buffer.concat([encInt(r.data), encInt(s.data)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}

describe('OpenSSH 证书线协议签名、CA 连接池隔离与吊销/无效证书报错', () => {
  it('Protocol.authPK 对 Ed25519 / ECDSA P-256 / RSA 证书输出符合 OpenSSH PROTOCOL.certkeys 的内层签名算法与格式', async () => {
    expect(ensureOpenSshCertAuthShim()).toBe(true)
    const internals = loadSsh2ProtocolInternals()!
    const dir = await makeTempDir()
    const caKey = genEd25519().parsed
    const now = 1_700_000_000n

    const edPair = genEd25519()
    const ecdsaRaw = utils.generateKeyPairSync('ecdsa', { bits: 256 })
    const ecdsaParsed = utils.parseKey(ecdsaRaw.private) as ParsedKey
    const rsaRaw = utils.generateKeyPairSync('rsa', { bits: 2048 })
    const rsaParsed = utils.parseKey(rsaRaw.private) as ParsedKey

    const cases: Array<{
      name: string
      priv: string
      parsed: ParsedKey
      certTypeName: string
      expectedOuterAlgo: string
      expectedInnerAlgo: string
      verifyHash?: string
      isEcdsa?: boolean
    }> = [
      {
        name: 'ed25519',
        priv: edPair.private,
        parsed: edPair.parsed,
        certTypeName: 'ssh-ed25519-cert-v01@openssh.com',
        expectedOuterAlgo: 'ssh-ed25519-cert-v01@openssh.com',
        expectedInnerAlgo: 'ssh-ed25519'
      },
      {
        name: 'ecdsa256',
        priv: ecdsaRaw.private,
        parsed: ecdsaParsed,
        certTypeName: 'ecdsa-sha2-nistp256-cert-v01@openssh.com',
        expectedOuterAlgo: 'ecdsa-sha2-nistp256-cert-v01@openssh.com',
        expectedInnerAlgo: 'ecdsa-sha2-nistp256',
        isEcdsa: true
      },
      {
        name: 'rsa',
        priv: rsaRaw.private,
        parsed: rsaParsed,
        certTypeName: 'ssh-rsa-cert-v01@openssh.com',
        expectedOuterAlgo: 'rsa-sha2-256-cert-v01@openssh.com',
        expectedInnerAlgo: 'rsa-sha2-256',
        verifyHash: 'sha256'
      }
    ]

    for (const item of cases) {
      const keyPath = join(dir, `id_${item.name}`)
      await fs.writeFile(keyPath, item.priv, 'utf8')
      const cert = buildSignedCertForKey({
        certTypeName: item.certTypeName,
        subjectPubKey: item.parsed,
        caKey,
        certType: 1,
        principals: ['ops'],
        validAfter: now - 60n,
        validBefore: now + 60n
      })
      await fs.writeFile(`${keyPath}-cert.pub`, cert.text, 'utf8')

      const matched = await loadMatchingSidecarCert(keyPath, Buffer.from(item.priv), undefined, now)
      expect(matched).not.toBeNull()
      expect(matched!.certKeyWrapper.type).toBe(item.expectedOuterAlgo)

      // 直接调用 Protocol.prototype.authPK 捕获真实线包字节
      let sentPacket: Buffer | null = null
      let capturedToSign: Buffer | null = null
      const fakeProto = {
        _server: false,
        _kex: { sessionID: Buffer.from('0123456789abcdef0123456789abcdef') },
        _authsQueue: [] as string[],
        _cipher: {
          encrypt: (pkt: Buffer) => {
            sentPacket = Buffer.from(pkt)
          }
        },
        _packetRW: {
          write: {
            allocStart: 0,
            alloc: (len: number) => Buffer.alloc(len),
            finalize: (pkt: Buffer) => pkt
          }
        }
      }
      const authPK = internals.Protocol.prototype.authPK as (
        this: typeof fakeProto,
        user: string,
        key: ParsedKey,
        algo: string | undefined,
        cb: (buf: Buffer, done: (sig: Buffer) => void) => void
      ) => void
      authPK.call(fakeProto, 'ops', matched!.certKeyWrapper, undefined, (buf, done) => {
        capturedToSign = Buffer.from(buf)
        const sig = matched!.certKeyWrapper.sign(buf)
        if (sig instanceof Error) throw sig
        done(sig)
      })

      expect(sentPacket).not.toBeNull()
      expect(capturedToSign).not.toBeNull()
      const pkt = sentPacket!
      expect(pkt[0]).toBe(50) // SSH_MSG_USERAUTH_REQUEST
      const userField = readWireString(pkt, 1)
      const svcField = readWireString(pkt, userField.next)
      const methodField = readWireString(pkt, svcField.next)
      expect(pkt[methodField.next]).toBe(1) // hasSig = TRUE
      const outerAlgoField = readWireString(pkt, methodField.next + 1)
      const pubBlobField = readWireString(pkt, outerAlgoField.next)
      const sigContainerField = readWireString(pkt, pubBlobField.next)
      expect(sigContainerField.next).toBe(pkt.length)

      // 外层是证书算法名，内层签名容器必须是基础签名算法名（无 -cert-v01@openssh.com）
      expect(outerAlgoField.data.toString('utf8')).toBe(item.expectedOuterAlgo)
      const innerAlgoField = readWireString(sigContainerField.data, 0)
      const rawSigField = readWireString(sigContainerField.data, innerAlgoField.next)
      expect(rawSigField.next).toBe(sigContainerField.data.length)
      expect(innerAlgoField.data.toString('utf8')).toBe(item.expectedInnerAlgo)

      if (item.isEcdsa) {
        // ECDSA 必须是 SSH mpint(r)||mpint(s) 格式而非 ASN.1 DER (0x30)
        expect(rawSigField.data[0]).not.toBe(0x30)
        const der = ecdsaSshToDerForVerify(rawSigField.data)
        expect(item.parsed.verify(capturedToSign!, der)).toBe(true)
      } else {
        expect(item.parsed.verify(capturedToSign!, rawSigField.data, item.verifyHash)).toBe(true)
      }

      // 端到端回环 ssh2.Server 仅接受证书认证，按 OpenSSH PROTOCOL.certkeys 解析并验签
      const hostKey = genEd25519()
      let verifiedCertAuth = false
      const certServer = new Server({ hostKeys: [hostKey.private] }, (client) => {
        client.on('authentication', (ctx) => {
          if (ctx.method !== 'publickey' || ctx.key.algo !== item.expectedOuterAlgo) {
            ctx.reject(['publickey'])
            return
          }
          if (!ctx.signature) {
            ctx.accept()
            return
          }
          const parsedCert = parseOpenSshCertBlob(ctx.key.data)
          if (!parsedCert) {
            ctx.reject(['publickey'])
            return
          }
          const innerAlgo = readWireString(ctx.signature, 0)
          const sigBytes = readWireString(ctx.signature, innerAlgo.next)
          if (innerAlgo.data.toString('utf8') !== item.expectedInnerAlgo) {
            ctx.reject(['publickey'])
            return
          }
          const embeddedKey = utils.parseKey(parsedCert.embeddedPublicKeyBlob)
          if (embeddedKey instanceof Error || Array.isArray(embeddedKey)) {
            ctx.reject(['publickey'])
            return
          }
          const sigForVerify = item.isEcdsa ? ecdsaSshToDerForVerify(sigBytes.data) : sigBytes.data
          if (embeddedKey.verify(ctx.blob, sigForVerify, item.verifyHash) === true) {
            verifiedCertAuth = true
            ctx.accept()
            return
          }
          ctx.reject(['publickey'])
        })
      })
      await new Promise<void>((resolve, reject) => {
        certServer.once('error', reject)
        certServer.listen(0, '127.0.0.1', () => resolve())
      })
      try {
        const addr = certServer.address()
        if (!addr || typeof addr === 'string') throw new Error('bind failed')
        const cfg = await buildConnectConfig(
          {
            host: '127.0.0.1',
            port: addr.port,
            username: 'ops',
            authType: 'privateKey',
            privateKeyPath: keyPath
          },
          {},
          { strictHostKey: false } as AppSettings,
          undefined,
          { nowUnixSec: now }
        )
        const client = await connectClient(cfg)
        client.end()
        expect(verifiedCertAuth).toBe(true)
      } finally {
        certServer.close()
      }
    }
  })

  it('CA 信任主机证书未落在 known-hosts.json 时绕过连接池，避免 trustedChain 与 refresh() 永久失配', async () => {
    const dir = await makeTempDir()
    const caKey = genEd25519().parsed
    const hostPair = genEd25519()
    const now = 1_700_000_000n
    const hostCert = buildSignedEd25519Cert({
      subjectPubKey: hostPair.parsed,
      caKey,
      certType: 2,
      principals: ['127.0.0.1'],
      validAfter: now - 60n,
      validBefore: now + 60n
    })
    const khPath = join(dir, 'known_hosts')
    await fs.writeFile(
      khPath,
      `@cert-authority * ssh-ed25519 ${caKey.getPublicSSH().toString('base64')}\n`,
      'utf8'
    )

    const caFlags: boolean[] = []
    const cfg = await buildConnectConfig(
      { host: '127.0.0.1', port: 22, username: 'ops', authType: 'none' },
      {},
      { strictHostKey: true } as AppSettings,
      (_fp, meta) => {
        caFlags.push(Boolean(meta?.caTrusted))
      },
      { openSshKnownHostsPath: khPath, nowUnixSec: now }
    )
    expect(cfg.hostVerifier?.(hostCert.blob)).toBe(true)
    expect(caFlags).toEqual([true])

    // 经 consumeCaTrustedHostVerifier 消费后，连接池将其视作 acceptOnce 不残留不可复用桶项
    const { consumeCaTrustedHostVerifier } = await import('../../src/main/ssh/connectConfig')
    expect(consumeCaTrustedHostVerifier(cfg.hostVerifier)).toBe(true)
    expect(consumeCaTrustedHostVerifier(cfg.hostVerifier)).toBe(false)

    // 验证当 pool 使用 acceptOnce 标记时重复 acquire 不会残留幽灵连接
    const pool = new SshConnectionPool({
      idleGraceMs: 30_000,
      connectHop: async () => ({
        client: {
          setMaxListeners: vi.fn(),
          on: vi.fn(),
          once: vi.fn(),
          off: vi.fn(),
          listenerCount: () => 1,
          end: vi.fn()
        } as unknown as Parameters<SshConnectionPool['acquire']>[0][0]['config'] as never,
        acceptOnce: true
      })
    })
    const hop: SshHop = {
      host: '127.0.0.1',
      port: 22,
      username: 'ops',
      strictHostKey: true,
      config: cfg
    }
    const l1 = await pool.acquire([hop])
    const l2 = await pool.acquire([hop])
    expect(pool.connectionCount).toBe(0)
    l1.release()
    l2.release()
  })

  it('@revoked 与无效主机证书记录原因且不建议更新指纹、testConnection 不暴露可更新 hostKeyMismatch', async () => {
    const dir = await makeTempDir()
    const caKey = genEd25519().parsed
    const hostPair = genEd25519()
    const now = 1_700_000_000n
    const expiredCert = buildSignedEd25519Cert({
      subjectPubKey: hostPair.parsed,
      caKey,
      certType: 2,
      principals: ['revoked.example.com'],
      validAfter: now - 120n,
      validBefore: now - 10n
    })
    const validCert = buildSignedEd25519Cert({
      subjectPubKey: hostPair.parsed,
      caKey,
      certType: 2,
      principals: ['revoked.example.com'],
      validAfter: now - 60n,
      validBefore: now + 60n
    })
    const khPath = join(dir, 'known_hosts')
    const caLine = `ssh-ed25519 ${caKey.getPublicSSH().toString('base64')}`
    const hostLine = `ssh-ed25519 ${hostPair.parsed.getPublicSSH().toString('base64')}`

    // 1. 过期主机证书 -> reason = 'cert-invalid'
    await fs.writeFile(khPath, `@cert-authority * ${caLine}\n`, 'utf8')
    const cfgInvalid = await buildConnectConfig(
      { host: 'revoked.example.com', port: 22, username: 'ops', authType: 'none' },
      {},
      { strictHostKey: true } as AppSettings,
      undefined,
      { openSshKnownHostsPath: khPath, nowUnixSec: now }
    )
    expect(cfgInvalid.hostVerifier?.(expiredCert.blob)).toBe(false)
    const invalidRec = takeHostKeyMismatch('revoked.example.com', 22)
    expect(invalidRec?.reason).toBe('cert-invalid')
    expect(invalidRec?.detail).toContain('过期')
    const invalidMsg = hostKeyMismatchMessage({ host: 'revoked.example.com', port: 22 }, invalidRec!, false)
    expect(invalidMsg).toContain('主机证书校验失败')
    expect(invalidMsg).not.toContain('更新')

    // 2. @revoked 吊销 -> reason = 'revoked'
    await fs.writeFile(khPath, `@cert-authority * ${caLine}\n@revoked * ${hostLine}\n`, 'utf8')
    const cfgRevoked = await buildConnectConfig(
      { host: 'revoked.example.com', port: 22, username: 'ops', authType: 'none' },
      {},
      { strictHostKey: true } as AppSettings,
      undefined,
      { openSshKnownHostsPath: khPath, nowUnixSec: now }
    )
    expect(cfgRevoked.hostVerifier?.(validCert.blob)).toBe(false)
    const revokedRec = takeHostKeyMismatch('revoked.example.com', 22)
    expect(revokedRec?.reason).toBe('revoked')
    const revokedMsg = hostKeyMismatchMessage({ host: 'revoked.example.com', port: 22 }, revokedRec!, false)
    expect(revokedMsg).toContain('已被吊销')
    expect(revokedMsg).toContain('禁止通过更新指纹绕过')
    const jumpRevokedMsg = hostKeyMismatchMessage({ host: 'revoked.example.com', port: 22 }, revokedRec!, true)
    expect(jumpRevokedMsg).toContain('跳板机主机密钥已被吊销')

    // 3. 真实回环 ssh2.Server 端到端校验 testConnection：@revoked 不暴露 hostKeyMismatch，普通冲突才暴露
    const server = new Server({ hostKeys: [hostPair.private] }, (client) => {
      client.on('error', () => {})
      client.on('authentication', (ctx) => ctx.accept())
    })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('bind failed')
      const repo = await import('../../src/main/store/repository')

      const khSpy = vi
        .spyOn(knownHostsOpenSsh, 'readDefaultOpenSshKnownHosts')
        .mockResolvedValueOnce(`@revoked * ${hostLine}\n`)
      const resRevoked = await testConnection({
        host: '127.0.0.1',
        port: addr.port,
        username: 'ops',
        authType: 'none'
      })
      khSpy.mockRestore()
      expect(resRevoked.ok).toBe(false)
      expect(resRevoked.hostKeyMismatch).toBeUndefined()
      expect(resRevoked.error).toContain('已被吊销')
      expect(resRevoked.error).toContain('禁止信任或更新指纹')

      vi.mocked(repo.getKnownHost).mockResolvedValueOnce({
        host: '127.0.0.1',
        port: addr.port,
        fingerprint: 'SHA256:other',
        addedAt: 0
      })
      const khEmpty = vi
        .spyOn(knownHostsOpenSsh, 'readDefaultOpenSshKnownHosts')
        .mockResolvedValueOnce('')
      const resMismatch = await testConnection({
        host: '127.0.0.1',
        port: addr.port,
        username: 'ops',
        authType: 'none'
      })
      khEmpty.mockRestore()
      expect(resMismatch.ok).toBe(false)
      expect(resMismatch.hostKeyMismatch).toBeDefined()
      expect(resMismatch.hostKeyMismatch?.known).toBe('SHA256:other')
    } finally {
      server.close()
    }
  })
})
