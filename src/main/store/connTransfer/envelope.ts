import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto'
import { promises as fs } from 'node:fs'
import {
  MAX_FILE_BYTES,
  SCRYPT,
  TRANSFER_FORMAT,
  VERSION,
  b64,
  type CleanPayload,
  type Envelope,
  type Payload
} from './types'
import { cleanPayload } from './validate'

export async function seal(payload: Payload, passphrase: string): Promise<Envelope> {
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const key = await deriveKey(passphrase, salt, SCRYPT.N, SCRYPT.r, SCRYPT.p)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final()])
  return {
    format: TRANSFER_FORMAT,
    version: VERSION,
    encrypted: true,
    kdf: { name: 'scrypt', ...SCRYPT, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64')
  }
}

export async function readEnvelope(file: string): Promise<Envelope> {
  const st = await fs.stat(file)
  if (st.size > MAX_FILE_BYTES) throw new Error('文件过大，不是连接导出文件')
  let env: unknown
  try {
    // \uFEFF = UTF-8 BOM：PowerShell 导出的文件常带，JSON.parse 会直接报错
    env = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('不是有效的连接导出文件（无法解析）')
  }
  const e = env as Envelope | null
  if (!e || typeof e !== 'object' || e.format !== TRANSFER_FORMAT) {
    throw new Error('不是 Portix 导出的连接文件')
  }
  if (typeof e.version !== 'number' || e.version > VERSION) {
    throw new Error('文件版本较新，请升级 Portix 后再导入')
  }
  return e
}

export async function openEnvelope(env: Envelope, passphrase?: string): Promise<CleanPayload> {
  if (env.encrypted !== true) return cleanPayload(env.payload)
  if (!passphrase) throw new Error('该文件已加密，请输入导出时设置的口令')

  const kdf = (env.kdf ?? {}) as Record<string, unknown>
  const salt = b64(kdf.salt)
  const iv = b64(env.iv)
  const tag = b64(env.tag)
  const data = b64(env.data)
  const N = Number(kdf.N)
  const r = Number(kdf.r)
  const pp = Number(kdf.p)
  // 参数来自文件，限制范围，防止被构造成耗尽内存 / CPU
  const validKdf =
    kdf.name === 'scrypt' &&
    Number.isInteger(N) && N >= 1 << 14 && N <= 1 << 17 && (N & (N - 1)) === 0 &&
    r === 8 && Number.isInteger(pp) && pp >= 1 && pp <= 4
  if (!validKdf || env.cipher !== 'aes-256-gcm' || !salt || salt.length < 16 ||
      iv?.length !== 12 || tag?.length !== 16 || !data) {
    throw new Error('加密文件格式不正确或已损坏')
  }

  const key = await deriveKey(passphrase, salt, N, r, pp)
  let plain: string
  try {
    const d = createDecipheriv('aes-256-gcm', key, iv)
    d.setAuthTag(tag)
    plain = Buffer.concat([d.update(data), d.final()]).toString('utf8')
  } catch {
    throw new Error('口令错误，或文件已损坏')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(plain)
  } catch {
    throw new Error('文件内容已损坏')
  }
  return cleanPayload(parsed)
}

function deriveKey(pass: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pass, salt, 32, { N, r, p, maxmem: 256 * N * r }, (err, key) =>
      err ? reject(err) : resolve(key)
    )
  })
}
