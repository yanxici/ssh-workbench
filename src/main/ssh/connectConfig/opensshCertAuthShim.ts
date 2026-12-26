import { loadSsh2, loadSsh2ProtocolInternals } from '../ssh2Loader'

/**
 * OpenSSH v01 用户证书线协议签名修补（特性守卫）。
 *
 * 原版 ssh2 1.17.0 的 `Protocol.prototype.authPK` 存在三处协议缺陷导致 OpenSSH sshd 拒签：
 * 1. 把外层证书算法名（`*-cert-v01@openssh.com`）直接写进内层 signature blob，
 *    而 PROTOCOL.certkeys 要求内层必须是基础签名算法名（如 `ssh-ed25519` / `ecdsa-sha2-nistp256` / `rsa-sha2-256`）；
 * 2. `convertSignature(sig, keyType)` 不认识 `ecdsa-sha2-nistp*-cert-v01@openssh.com`，
 *    直接把 ASN.1 DER 签名原样发出而非 SSH `mpint(r) || mpint(s)`；
 * 3. `getKeyAlgos` 仅识别 `ssh-rsa`，对 RSA 证书不选 SHA-256。
 *
 * 本修补仅在 `cbSign` 存在且算法命中 `CERT_INNER_SIG_ALGOS` 时接管，
 * 探测包与所有普通密钥（Ed25519/ECDSA/RSA/DSA）100% 透传原版 `authPK`。
 */

export const CERT_INNER_SIG_ALGOS: Readonly<Record<string, string>> = {
  'ssh-ed25519-cert-v01@openssh.com': 'ssh-ed25519',
  'ecdsa-sha2-nistp256-cert-v01@openssh.com': 'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384-cert-v01@openssh.com': 'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521-cert-v01@openssh.com': 'ecdsa-sha2-nistp521',
  'rsa-sha2-256-cert-v01@openssh.com': 'rsa-sha2-256',
  'rsa-sha2-512-cert-v01@openssh.com': 'rsa-sha2-512',
  'ssh-rsa-cert-v01@openssh.com': 'ssh-rsa'
}

export function resolveCertInnerSigAlgo(keyAlgo: string): string | null {
  return CERT_INNER_SIG_ALGOS[keyAlgo] ?? null
}

const SHIM_TAG = Symbol('portix.opensshCertAuthShim')

type SignCallback = (toSign: Buffer, done: (signature: Buffer) => void) => void

interface ProtocolPacketWriter {
  allocStart: number
  alloc: (payloadLen: number) => Buffer
  finalize: (packet: Buffer) => Buffer
}

interface ProtocolSelf {
  _server?: boolean
  _kex?: { sessionID?: Buffer }
  _packetRW?: { write?: ProtocolPacketWriter }
  _authsQueue?: string[]
  _debug?: (msg: string) => void
}

type AuthPkFn = ((
  this: ProtocolSelf,
  username: string,
  pubKey: unknown,
  keyAlgo?: string | SignCallback,
  cbSign?: SignCallback
) => void) & { [SHIM_TAG]?: boolean }

function looksCompatibleOrigAuthPk(fn: AuthPkFn): boolean {
  const src = Function.prototype.toString.call(fn)
  return (
    src.includes('_packetRW.write.alloc') &&
    src.includes('_kex.sessionID') &&
    src.includes('_authsQueue') &&
    src.includes('convertSignature')
  )
}

/** 安装并返回 OpenSSH 证书签名修补是否就绪；不兼容上游版本时返回 false 以安全回退原私钥 */
export function ensureOpenSshCertAuthShim(): boolean {
  const internals = loadSsh2ProtocolInternals()
  if (!internals) return false
  const { Protocol, utils, MESSAGE } = internals
  const { parseKey } = loadSsh2().utils
  if (typeof parseKey !== 'function') return false

  const current = Protocol.prototype.authPK as AuthPkFn | undefined
  if (typeof current !== 'function') return false
  if (current[SHIM_TAG]) return true
  if (!looksCompatibleOrigAuthPk(current)) return false

  const origAuthPK = current
  const { convertSignature, sendPacket, writeUInt32BE } = utils

  const patched: AuthPkFn = function authPK(
    this: ProtocolSelf,
    username: string,
    pubKey: unknown,
    keyAlgo?: string | SignCallback,
    cbSign?: SignCallback
  ): void {
    let resolvedAlgo: string | undefined
    let signCb: SignCallback | undefined
    if (typeof keyAlgo === 'function') {
      signCb = keyAlgo
      resolvedAlgo = undefined
    } else {
      resolvedAlgo = keyAlgo
      signCb = cbSign
    }

    if (typeof signCb !== 'function') {
      origAuthPK.call(this, username, pubKey, resolvedAlgo, signCb)
      return
    }

    const parsed = parseKey(pubKey as Parameters<typeof parseKey>[0])
    if (parsed instanceof Error) {
      origAuthPK.call(this, username, pubKey, resolvedAlgo, signCb)
      return
    }

    const effectiveAlgo = resolvedAlgo || parsed.type
    const innerSigAlgo = resolveCertInnerSigAlgo(effectiveAlgo)
    if (!innerSigAlgo) {
      origAuthPK.call(this, username, pubKey, resolvedAlgo, signCb)
      return
    }

    if (this._server) {
      throw new Error('Client-only method called in server mode')
    }
    const sessionID = this._kex?.sessionID
    const writer = this._packetRW?.write
    if (!Buffer.isBuffer(sessionID) || !writer || !Array.isArray(this._authsQueue)) {
      throw new Error('Unsupported ssh2 Protocol state for OpenSSH certificate auth')
    }

    const pubKeyBlob = parsed.getPublicSSH()
    const userLen = Buffer.byteLength(username)
    const outerAlgoLen = Buffer.byteLength(effectiveAlgo)
    const innerAlgoLen = Buffer.byteLength(innerSigAlgo)
    const pubKeyLen = pubKeyBlob.length
    const sesLen = sessionID.length

    const toSignLen =
      4 + sesLen + 1 + 4 + userLen + 4 + 14 + 4 + 9 + 1 + 4 + outerAlgoLen + 4 + pubKeyLen
    const toSign = Buffer.allocUnsafe(toSignLen)
    let p = 0
    writeUInt32BE(toSign, sesLen, p)
    toSign.set(sessionID, (p += 4))
    p += sesLen
    toSign[p] = MESSAGE.USERAUTH_REQUEST
    writeUInt32BE(toSign, userLen, ++p)
    toSign.write(username, (p += 4), userLen, 'utf8')
    writeUInt32BE(toSign, 14, (p += userLen))
    toSign.write('ssh-connection', (p += 4), 14, 'utf8')
    writeUInt32BE(toSign, 9, (p += 14))
    toSign.write('publickey', (p += 4), 9, 'utf8')
    toSign[(p += 9)] = 1
    writeUInt32BE(toSign, outerAlgoLen, ++p)
    toSign.write(effectiveAlgo, (p += 4), outerAlgoLen, 'utf8')
    writeUInt32BE(toSign, pubKeyLen, (p += outerAlgoLen))
    toSign.set(pubKeyBlob, (p += 4))

    signCb(toSign, (rawSignature: Buffer) => {
      const signature = convertSignature(rawSignature, innerSigAlgo)
      if (!signature || !Buffer.isBuffer(signature)) {
        throw new Error('Error while converting certificate handshake signature')
      }

      const sigLen = signature.length
      let wp = writer.allocStart
      const packet = writer.alloc(
        1 +
          4 +
          userLen +
          4 +
          14 +
          4 +
          9 +
          1 +
          4 +
          outerAlgoLen +
          4 +
          pubKeyLen +
          4 +
          4 +
          innerAlgoLen +
          4 +
          sigLen
      )
      packet[wp] = MESSAGE.USERAUTH_REQUEST
      writeUInt32BE(packet, userLen, ++wp)
      packet.write(username, (wp += 4), userLen, 'utf8')
      writeUInt32BE(packet, 14, (wp += userLen))
      packet.write('ssh-connection', (wp += 4), 14, 'utf8')
      writeUInt32BE(packet, 9, (wp += 14))
      packet.write('publickey', (wp += 4), 9, 'utf8')
      packet[(wp += 9)] = 1
      writeUInt32BE(packet, outerAlgoLen, ++wp)
      packet.write(effectiveAlgo, (wp += 4), outerAlgoLen, 'utf8')
      writeUInt32BE(packet, pubKeyLen, (wp += outerAlgoLen))
      packet.set(pubKeyBlob, (wp += 4))
      writeUInt32BE(packet, 4 + innerAlgoLen + 4 + sigLen, (wp += pubKeyLen))
      writeUInt32BE(packet, innerAlgoLen, (wp += 4))
      packet.write(innerSigAlgo, (wp += 4), innerAlgoLen, 'utf8')
      writeUInt32BE(packet, sigLen, (wp += innerAlgoLen))
      packet.set(signature, (wp += 4))

      this._authsQueue!.push('publickey')
      this._debug?.('Outbound: Sending USERAUTH_REQUEST (publickey cert)')
      sendPacket(this, writer.finalize(packet))
    })
  }

  patched[SHIM_TAG] = true
  Protocol.prototype.authPK = patched
  return true
}
