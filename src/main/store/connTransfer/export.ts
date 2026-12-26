import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type { ConnExportOptions, ConnExportResult } from '@shared/types'
import { listConnections } from '../repository'
import { getSecret, type PlainSecret } from '../vault'
import { seal } from './envelope'
import {
  MAX_KEY_BYTES,
  MIN_PASSPHRASE,
  TRANSFER_FORMAT,
  VERSION,
  sha16,
  type ExportedConn,
  type Payload
} from './types'

export async function exportConnectionsToFile(
  file: string,
  opts: ConnExportOptions
): Promise<Omit<ConnExportResult, 'canceled'>> {
  if (opts.passphrase !== undefined && opts.passphrase.length < MIN_PASSPHRASE) {
    throw new Error(`口令至少 ${MIN_PASSPHRASE} 位`)
  }
  const { payload, stats } = await buildPayload(opts)
  if (stats.count === 0) throw new Error('所选范围内没有连接')

  const envelope = opts.passphrase
    ? await seal(payload, opts.passphrase)
    : { format: TRANSFER_FORMAT, version: VERSION, encrypted: false, payload }

  // 先写临时文件再改名：中途失败不留半个文件
  const tmp = `${file}.tmp`
  await fs.writeFile(tmp, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 })
  await fs.rename(tmp, file)
  return { path: file, ...stats }
}

async function buildPayload(opts: ConnExportOptions): Promise<{
  payload: Payload
  stats: Omit<ConnExportResult, 'canceled' | 'path'>
}> {
  const all = await listConnections()
  const wanted = opts.groups ? new Set(opts.groups) : null
  const picked = wanted ? all.filter((c) => wanted.has(c.group || '默认')) : all
  const pickedIds = new Set(picked.map((c) => c.id))

  const keys: Payload['keys'] = {}
  /** 私钥路径 -> 引用；同一文件只读一次 */
  const keyByPath = new Map<string, string | null>()
  let noPassword = 0
  let missingKeys = 0
  let droppedJumps = 0
  const connections: ExportedConn[] = []

  for (const c of picked) {
    /*
     * 串口连接没有任何凭据：authType 在落库时被统一成 'password'（见
     * repo/connections.ts 的 normalize），如果照 SSH 的路径去读 secret，
     * 会白白给 noPassword 计数加一，用户看到「3 条连接没有可用密码」，
     * 实际那 3 条是串口 —— 是假告警，得跳过。
     */
    const isSerial = c.kind === 'serial'
    const secret: PlainSecret = opts.includeSecrets && !isSerial ? await getSecret(c.id) : {}

    let keyRef: string | undefined
    if (!isSerial && opts.includeSecrets && c.authType === 'privateKey' && c.privateKeyPath) {
      if (!keyByPath.has(c.privateKeyPath)) {
        keyByPath.set(c.privateKeyPath, await readKeyInto(c.privateKeyPath, keys))
      }
      keyRef = keyByPath.get(c.privateKeyPath) ?? undefined
      if (!keyRef) missingKeys++
    }
    if (!isSerial && opts.includeSecrets && c.authType === 'password' && !secret.password) {
      noPassword++
    }

    // 跳板机只保留导出范围内的；范围外的在对方机器上不存在。串口没有跳板
    const jumps = isSerial ? [] : (c.proxyJump ?? []).filter((id) => pickedIds.has(id))
    droppedJumps += isSerial ? 0 : (c.proxyJump?.length ?? 0) - jumps.length

    connections.push({
      ref: c.id,
      name: c.name,
      kind: c.kind,
      host: c.host,
      port: c.port,
      username: c.username,
      authType: c.authType,
      /*
       * 串口参数原样带出，包括 usbSerialNumber / usbPnpId：
       * 有了 USB 身份，对方机器插上同一台设备时能自动找回端口；
       * 没有身份时只能靠 COM 号，而 COM 号在别人机器上几乎必然不同，
       * 所以导入端会把它标成「待确认」。
       */
      serial: isSerial ? (c.serial ? { ...c.serial } : undefined) : undefined,
      group: c.group || '默认',
      tags: c.tags ?? [],
      color: c.color,
      remark: c.remark,
      proxy: c.proxy
        ? { ...c.proxy, password: opts.includeSecrets ? secret.proxyPassword : undefined }
        : undefined,
      proxyJump: jumps.length > 0 ? jumps : undefined,
      keyRef,
      password: secret.password,
      passphrase: secret.passphrase,
      // 串口没有算法协商：老设备开关只对 SSH 有意义
      legacyAlgorithms: isSerial ? undefined : c.legacyAlgorithms === true ? true : undefined,
      forwardAgent: isSerial ? undefined : c.forwardAgent === true ? true : undefined,
      compression: isSerial ? undefined : c.compression === true ? true : undefined
    })
  }

  return {
    payload: { exportedAt: Date.now(), connections, keys },
    stats: {
      count: connections.length,
      keyCount: Object.keys(keys).length,
      noPassword,
      missingKeys,
      droppedJumps
    }
  }
}

/** 读私钥文件放进 keys 表，返回引用；文件不存在 / 为空 / 过大返回 null */
async function readKeyInto(p: string, keys: Payload['keys']): Promise<string | null> {
  try {
    const path = expandHome(p)
    const st = await fs.stat(path)
    if (!st.isFile() || st.size === 0 || st.size > MAX_KEY_BYTES) return null
    const data = await fs.readFile(path)
    const ref = sha16(data)
    keys[ref] = { name: basename(path), data: data.toString('base64') }
    return ref
  } catch {
    return null
  }
}

function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}
