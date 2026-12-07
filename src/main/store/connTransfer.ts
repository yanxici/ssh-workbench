import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  scrypt
} from 'node:crypto'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import type {
  AuthType,
  ConnExportOptions,
  ConnExportResult,
  ConnImportMode,
  ConnImportPreview,
  ConnImportResult,
  ConnKind,
  Connection,
  ProxyConfig,
  SerialCharset,
  SerialConfig,
  SerialDataBits,
  SerialFlowControl,
  SerialNewline,
  SerialParity,
  SerialPortInfo,
  SerialStopBits
} from '@shared/types'
import { SERIAL_MAX_BAUD, SERIAL_MIN_BAUD } from '@shared/serialBaud'
import { normalizeCharDelayMs, normalizeLineDelayMs } from '@shared/serialTiming'
import { dataDir } from './jsonStore'
import { bulkUpsertConnections, listConnections, replaceAllConnections } from './repository'
import {
  getSecret,
  replaceAllSecrets,
  restoreSecrets,
  setSecretsBulk,
  snapshotSecrets,
  type PlainSecret,
  type SecretSnapshot
} from './vault'
import { listSerialPorts } from '../transport/serialPorts'
import { resolveSerialPath } from '../transport/serialResolve'
import { inspectPrivateKey } from '../util/privateKey'

/**
 * 连接导出 / 导入：把连接发给同事，对方导入后直接可用。
 *
 * 为什么不能直接拷数据目录：密码用 safeStorage（Windows DPAPI）加密，只有本机本账户能解开；
 * 私钥记录的是本机绝对路径。所以导出时把密码解密、私钥内容一起打包；
 * 导入时在对方机器上用对方账户重新加密，私钥写进对方数据目录并改写路径。
 *
 * 文件格式（JSON）：
 *   不加口令：{ format, version, encrypted: false, payload }
 *   加口令：  { format, version, encrypted: true, kdf, cipher, iv, tag, data }（scrypt + AES-256-GCM）
 * 不加口令时文件里是明文密码和私钥，拿到文件就能登录，注意保管。
 */

export const TRANSFER_FORMAT = 'ssh-workbench-connections'
const VERSION = 1
const MAX_FILE_BYTES = 64 * 1024 * 1024
const MAX_KEY_BYTES = 64 * 1024
const MIN_PASSPHRASE = 4
const AUTH_TYPES: AuthType[] = ['password', 'privateKey', 'agent']
const SCRYPT = { N: 1 << 15, r: 8, p: 1 }

/**
 * 串口枚举器注入点（仅测试使用，传 null 恢复真实实现）。
 *
 * 导入要判断「文件里这几条串口连接在本机能不能直接对上端口」，这需要真实端口列表。
 * 但验证脚本跑在裸 node / CI 上：没有 USB 转串口设备，也没有原生模块，
 * 真实枚举永远返回空数组 —— 那样只能测到「全部待确认」这一条分支，
 * 「USB 身份能对上、COM 号被自动改写」这条最重要的路径反而测不到。
 */
let serialPortLister: (() => Promise<SerialPortInfo[]>) | null = null

/** 注入串口枚举器（仅测试使用；传 null 恢复真实实现） */
export function setSerialPortLister(lister: (() => Promise<SerialPortInfo[]>) | null): void {
  serialPortLister = lister
}

function listPorts(): Promise<SerialPortInfo[]> {
  return serialPortLister ? serialPortLister() : listSerialPorts()
}

interface ExportedConn {
  /** 导出方的连接 id，仅用于还原跳板机引用 */
  ref: string
  name: string
  /** 连接类型；缺省按 ssh 处理（v1 导出文件没有这个字段） */
  kind?: ConnKind
  host: string
  port: number
  username: string
  authType: AuthType
  /** 串口参数；kind = 'serial' 时必填，host / port / username 为空值 */
  serial?: SerialConfig
  group: string
  tags: string[]
  color?: string
  remark?: string
  /** 导出凭据时含代理密码 */
  proxy?: ProxyConfig
  /** 跳板机链，元素为其他导出项的 ref */
  proxyJump?: string[]
  /** 私钥引用（keys 表的键） */
  keyRef?: string
  /** 老设备兼容算法（仅 SSH） */
  legacyAlgorithms?: boolean
  password?: string
  passphrase?: string
}

interface Payload {
  exportedAt: number
  connections: ExportedConn[]
  /** ref -> { 文件名, base64 内容 }：上千台共用一把私钥时只存一份 */
  keys: Record<string, { name: string; data: string }>
}

interface CleanPayload {
  exportedAt?: number
  connections: ExportedConn[]
  keys: Map<string, { name: string; data: Buffer }>
  /** 字段不合法被丢弃的连接数 */
  invalid: number
}

type Envelope = Record<string, unknown>

/* ------------------------------------------------------------------ *
 *  导出
 * ------------------------------------------------------------------ */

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
      legacyAlgorithms: isSerial ? undefined : c.legacyAlgorithms === true ? true : undefined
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

async function seal(payload: Payload, passphrase: string): Promise<Envelope> {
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

/* ------------------------------------------------------------------ *
 *  导入
 * ------------------------------------------------------------------ */

/** 只读文件头：校验格式，返回是否加密 */
export async function inspectImportFile(file: string): Promise<{ encrypted: boolean }> {
  const env = await readEnvelope(file)
  return { encrypted: env.encrypted === true }
}

/**
 * 把导入文件里的串口配置换成「本机端口」，并判断是否要用户重选。
 *
 * 预览与真正导入必须同判：预览说「有 1 条要重选端口」，导入后就得正好 1 条。
 * 旧实现两边各写一份 resolve + 计数，漏了「被跳过的重复项」，数字永远对不上。
 */
function resolveImportedSerial(
  kind: ConnKind | undefined,
  cfg: SerialConfig | undefined,
  ports: SerialPortInfo[]
): { serial: SerialConfig | undefined; pendingPort: boolean } {
  if (kind !== 'serial' || !cfg) return { serial: undefined, pendingPort: false }
  const resolved = resolveSerialPath(cfg, ports)
  if (resolved.ok) {
    return { serial: { ...cfg, path: resolved.path, pathPending: false }, pendingPort: false }
  }
  // 找不到或匹配到多台：保留原路径但标记待确认，交给用户决定
  return { serial: { ...cfg, pathPending: true }, pendingPort: true }
}

export async function previewImport(file: string, passphrase?: string): Promise<ConnImportPreview> {
  const env = await readEnvelope(file)
  const p = await openEnvelope(env, passphrase)
  const existing = new Set((await listConnections()).map(dupKey))

  const groupCount = new Map<string, number>()
  for (const c of p.connections) groupCount.set(c.group, (groupCount.get(c.group) ?? 0) + 1)

  /*
   * 预览里就把「有几条串口要重选端口」算出来，用户点导入之前就知道。
   * 判定与 applyImport 必须一致，所以两边都走 resolveSerialPath，
   * 不在这里另写一套「有身份就算能匹配」的近似判断。
   */
  const serials = p.connections.filter((c) => c.kind === 'serial')
  const ports = serials.length > 0 ? await listPorts() : []
  const pendingPorts = serials.filter(
    (c) => resolveImportedSerial(c.kind, c.serial, ports).pendingPort
  ).length

  return {
    path: file,
    encrypted: env.encrypted === true,
    exportedAt: p.exportedAt,
    count: p.connections.length,
    groups: [...groupCount.entries()]
      .sort(([a], [b]) => a.localeCompare(b, 'zh-CN'))
      .map(([name, count]) => ({ name, count })),
    duplicates: p.connections.filter((c) => {
      const { serial } = resolveImportedSerial(c.kind, c.serial, ports)
      return existing.has(dupKey(serial ? { ...c, serial } : c))
    }).length,
    keyCount: p.keys.size,
    withSecrets: p.connections.filter(
      (c) =>
        Boolean(c.password || c.passphrase || c.proxy?.password) ||
        Boolean(c.keyRef && p.keys.has(c.keyRef))
    ).length,
    invalid: p.invalid,
    serialCount: serials.length,
    pendingPorts
  }
}

/**
 * 导入。名称+地址+端口+用户名相同视为重复：
 * skip = 跳过重复项；overwrite = 用文件内容覆盖（文件里没有的凭据保留原值）。
 * replace = 清空本机现有连接及凭据，仅以文件内容重建。
 * 同一文件内的重复项只导入第一条。
 */
export async function applyImport(
  file: string,
  passphrase: string | undefined,
  mode: ConnImportMode
): Promise<ConnImportResult> {
  if (mode !== 'skip' && mode !== 'overwrite' && mode !== 'replace') {
    throw new Error('导入模式无效')
  }
  const p = await openEnvelope(await readEnvelope(file), passphrase)
  if (mode === 'replace' && p.connections.length === 0) {
    // 防止误选空文件或全是非法条目的文件把本机已有连接全部清空
    throw new Error('备份文件中没有可导入的有效连接，已取消覆盖')
  }
  const now = Date.now()
  const originalConnections = mode === 'replace' ? await listConnections() : undefined
  const originalSecrets: SecretSnapshot | undefined =
    mode === 'replace' ? await snapshotSecrets() : undefined

  // 私钥按需写入本机数据目录（被跳过的连接用到的私钥不写），同内容只存一份
  const keysDir = join(dataDir(), 'keys')
  const keyPath = new Map<string, string>()
  let keysWritten = 0
  let invalidKeys = 0
  /*
   * 同一个损坏私钥常被十几条连接共用（一把公钥登一片机器）。
   * 只按调用次数累加的话，用户会看到「22 把私钥无效」，实际只坏了 1 把。
   */
  const badKeys = new Set<string>()
  const ensureKey = async (ref: string | undefined): Promise<string | undefined> => {
    if (!ref) return undefined
    const cached = keyPath.get(ref)
    if (cached) return cached
    const k = p.keys.get(ref)
    if (!k) return undefined
    const data = Buffer.isBuffer(k.data) ? k.data : Buffer.from(k.data, 'base64')
    /*
     * 导出文件来自别人的机器，里面的私钥未必能用：可能是 .pub、可能被截断、
     * 可能是别的客户端的自定义封装。不校验就落进 data/keys/ 的话，
     * 用户连的时候才在 ssh2 里报「无法解析私钥」，而界面上显示"导入成功"。
     * 这里先过一遍与手动选私钥相同的校验，坏的直接丢掉并计数。
     */
    try {
      inspectPrivateKey(data)
    } catch {
      badKeys.add(ref)
      invalidKeys = badKeys.size
      return undefined
    }
    await fs.mkdir(keysDir, { recursive: true })
    const safeName = k.name.replace(/[^\w.-]/g, '_') || 'key'
    const dest = join(keysDir, `imp-${sha16(data)}-${safeName}`)
    const same = await fs.readFile(dest).then((b) => b.equals(data), () => false)
    if (!same) {
      await fs.writeFile(dest, data, { mode: 0o600 })
      keysWritten++
    }
    keyPath.set(ref, dest)
    return dest
  }

  // replace 模式下不与本机旧连接匹配，避免沿用旧 id、旧私钥路径或旧凭据，仅保留文件内去重
  const existingList = mode === 'replace' ? [] : await listConnections()
  const byKey = new Map(existingList.map((c) => [dupKey(c), c]))
  const refToId = new Map<string, string>()
  const pending = new Map<string, Connection>()
  const secrets = new Map<string, PlainSecret>()
  const plans: Array<{ src: ExportedConn; id: string }> = []
  let added = 0
  let updated = 0
  let skipped = 0
  /**
   * 串口端口待确认计数。
   *
   * 别人机器上的 COM3 在我这里几乎必然不是 COM3，甚至根本没有这个设备。
   * 这里先用 USB 身份在当前端口列表里找一遍：找得到就把真实路径改过来、
   * 清掉待确认；找不到就置 pathPending，界面提示重选端口 ——
   * 而不是拿一个不存在的路径去 open，报一句原生层的 open failed。
   *
   * 只在文件里确实有串口连接时才枚举端口：SSH-only 的导入不该为此
   * 去加载原生模块。
   */
  const serialCount = p.connections.filter((c) => c.kind === 'serial').length
  const ports = serialCount > 0 ? await listPorts() : []
  let pendingPorts = 0

  for (const src of p.connections) {
    const isSerial = src.kind === 'serial'
    const resolved = resolveImportedSerial(src.kind, src.serial, ports)
    const serial = resolved.serial
    /*
     * 串口必须按「解析后的本机端口」判重。
     * 文件里写的是导出方机器的 COM3，导入到本机可能成了 /dev/ttyUSB0 或别的 COM 号；
     * 拿文件里的旧串口名去比，本机已有的那条永远命中不了 ——
     * 同一台设备每导一次就多一条，越导越乱。
     */
    const k = dupKey({ ...src, serial: serial ?? src.serial })
    const hit = byKey.get(k)
    // 文件内重复 或 skip 模式下与现有重复：跳过，但跳板引用仍指向那条连接
    if (hit && (pending.has(hit.id) || mode === 'skip')) {
      refToId.set(src.ref, hit.id)
      skipped++
      // 被跳过的这条根本不落库，不能算进「导入后还要重选端口」的提示里
      continue
    }
    if (resolved.pendingPort) pendingPorts++

    const id = hit?.id ?? randomUUID()
    refToId.set(src.ref, id)
    const conn: Connection = {
      id,
      name: src.name,
      kind: isSerial ? 'serial' : 'ssh',
      host: src.host,
      port: src.port,
      username: src.username,
      authType: src.authType,
      privateKeyPath:
        !isSerial && src.authType === 'privateKey'
          ? ((await ensureKey(src.keyRef)) ?? hit?.privateKeyPath)
          : undefined,
      serial,
      group: src.group,
      tags: src.tags,
      color: src.color,
      remark: src.remark,
      proxy: !isSerial && src.proxy ? { ...src.proxy, password: undefined } : undefined,
      legacyAlgorithms: !isSerial && src.legacyAlgorithms === true ? true : undefined,
      lastUsedAt: hit?.lastUsedAt,
      createdAt: hit?.createdAt ?? now,
      updatedAt: now
    }
    pending.set(id, conn)
    plans.push({ src, id })
    byKey.set(k, conn)
    if (hit) updated++
    else added++

    // 串口连接没有密码/私钥；照 SSH 走会给它写一条空凭据记录，白白占一行
    if (isSerial) continue
    const cur: PlainSecret = hit ? await getSecret(id) : {}
    /*
     * 代理密码只在「代理目标没变」时才沿用旧值。
     * 覆盖导入换了代理（另一台跳板、另一个端口）还带着旧代理密码，
     * 会拿 A 的密码去连 B —— 表现为认证失败，或者更糟：连上了别人的代理。
     */
    const sameProxy =
      Boolean(hit?.proxy) &&
      Boolean(src.proxy) &&
      // type 也要比：socks5 与 http 可能同名同端口，但走的是完全不同的协议
      hit?.proxy?.type === src.proxy?.type &&
      hit?.proxy?.host === src.proxy?.host &&
      hit?.proxy?.port === src.proxy?.port &&
      hit?.proxy?.username === src.proxy?.username
    secrets.set(id, {
      password: src.password ?? cur.password,
      passphrase: src.passphrase ?? cur.passphrase,
      proxyPassword: src.proxy ? (src.proxy.password ?? (sameProxy ? cur.proxyPassword : undefined)) : undefined
    })
  }

  // 跳板机引用从导出方 id 映射到本机 id
  for (const { src, id } of plans) {
    const jumps = (src.proxyJump ?? [])
      .map((r) => refToId.get(r))
      .filter((x): x is string => Boolean(x) && x !== id)
    const conn = pending.get(id)
    if (conn) conn.proxyJump = jumps.length > 0 ? jumps : undefined
  }

  if (mode === 'replace') {
    try {
      await replaceAllConnections([...pending.values()])
      await replaceAllSecrets([...secrets.entries()])
    } catch (error) {
      const rollbackErrors: unknown[] = []
      try {
        await replaceAllConnections(originalConnections ?? [])
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
      try {
        if (originalSecrets) await restoreSecrets(originalSecrets)
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError)
      }
      if (rollbackErrors.length > 0) {
        throw new Error('覆盖全部失败，且回滚未完成，请立即检查连接和凭据数据')
      }
      throw error
    }
  } else {
    await bulkUpsertConnections([...pending.values()])
    await setSecretsBulk([...secrets.entries()])
  }
  return { added, updated, skipped, keysWritten, invalidKeys, invalid: p.invalid, pendingPorts }
}

async function readEnvelope(file: string): Promise<Envelope> {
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

async function openEnvelope(env: Envelope, passphrase?: string): Promise<CleanPayload> {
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

/** 逐条校验文件内容：不合法的连接丢弃并计数，字段统一截断长度 */
function cleanPayload(raw: unknown): CleanPayload {
  const r = raw as Partial<Payload> | null
  if (!r || typeof r !== 'object' || !Array.isArray(r.connections)) {
    throw new Error('文件内容不完整')
  }

  const keys = new Map<string, { name: string; data: Buffer }>()
  if (r.keys && typeof r.keys === 'object') {
    for (const [ref, k] of Object.entries(r.keys)) {
      const name = str(k?.name, 128)
      const data = b64(k?.data)
      if (!name || !data || data.length === 0 || data.length > MAX_KEY_BYTES) continue
      keys.set(ref, { name: name.replace(/[^\w.-]/g, '_') || 'key', data })
    }
  }

  const connections: ExportedConn[] = []
  let invalid = 0
  for (const item of r.connections as unknown[]) {
    const c = item as Partial<ExportedConn> | null
    const name = str(c?.name)?.trim()
    const kind: ConnKind = c?.kind === 'serial' ? 'serial' : 'ssh'
    const group = str(c?.group, 255)?.trim() || '默认'
    const tags = Array.isArray(c?.tags)
      ? c.tags.filter((t): t is string => typeof t === 'string').slice(0, 50).map((t) => t.slice(0, 64))
      : []

    /*
     * 串口连接走单独一条校验：它没有 host / username / 端口号，
     * 用 SSH 那套「host 非空 + port 1..65535」去卡，串口连接会被整条丢掉，
     * 而且计入 invalid —— 用户会看到「N 条字段不合法」却不知道是自己的串口。
     */
    if (kind === 'serial') {
      const serial = cleanSerial(c?.serial)
      if (!c || !name || !serial) {
        invalid++
        continue
      }
      connections.push({
        ref: str(c.ref, 64) ?? randomUUID(),
        name,
        kind,
        host: '',
        port: 0,
        username: '',
        authType: 'password',
        serial,
        group,
        tags,
        color: str(c.color, 32),
        remark: str(c.remark, 2000)
      })
      continue
    }

    const host = str(c?.host, 255)?.trim()
    const username = str(c?.username, 255)?.trim()
    const port = Number(c?.port)
    const authType = c?.authType
    if (
      !c || !name || !host || !username ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      !AUTH_TYPES.includes(authType as AuthType)
    ) {
      invalid++
      continue
    }
    const keyRef = str(c.keyRef, 64)
    connections.push({
      ref: str(c.ref, 64) ?? randomUUID(),
      name,
      kind,
      host,
      port,
      username,
      authType: authType as AuthType,
      group,
      tags,
      color: str(c.color, 32),
      remark: str(c.remark, 2000),
      proxy: cleanProxy(c.proxy),
      proxyJump: Array.isArray(c.proxyJump)
        ? c.proxyJump.filter((x): x is string => typeof x === 'string').slice(0, 10)
        : undefined,
      keyRef: keyRef && keys.has(keyRef) ? keyRef : undefined,
      password: str(c.password, 1024),
      passphrase: str(c.passphrase, 1024),
      legacyAlgorithms: c.legacyAlgorithms === true ? true : undefined
    })
  }
  return {
    exportedAt: typeof r.exportedAt === 'number' ? r.exportedAt : undefined,
    connections,
    keys,
    invalid
  }
}

function cleanProxy(v: unknown): ProxyConfig | undefined {
  const p = v as Partial<ProxyConfig> | null
  if (!p || (p.type !== 'socks5' && p.type !== 'http')) return undefined
  const host = str(p.host, 255)?.trim()
  const port = Number(p.port)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return undefined
  return {
    type: p.type,
    host,
    port,
    username: str(p.username, 255),
    password: str(p.password, 1024)
  }
}

const SERIAL_CHARSETS: SerialCharset[] = ['utf-8', 'gbk', 'gb18030']
const SERIAL_NEWLINES: SerialNewline[] = ['cr', 'lf', 'crlf']
const SERIAL_PARITIES: SerialParity[] = ['none', 'even', 'odd', 'mark', 'space']
const SERIAL_FLOWS: SerialFlowControl[] = ['none', 'hardware', 'software']
const SERIAL_DATA_BITS: SerialDataBits[] = [5, 6, 7, 8]
const SERIAL_STOP_BITS: SerialStopBits[] = [1, 1.5, 2]
/* 波特率区间从 @shared/serialBaud 引入：在线切波特率与导入校验必须用同一组数字，
 * 否则会出现「界面允许 3000000，导入却判非法」这种自相矛盾 */

/**
 * 校验并归一化文件里的串口参数。
 *
 * 逐字段白名单而不是「照抄」：文件是别人给的 JSON，baudRate: 0 或 dataBits: 9
 * 会让 serialport 在 open 时抛异常，而且报错信息是原生层的，用户看不出是哪条连接坏了。
 * 这里当场判掉，计入 invalid，问题在导入时就暴露。
 */
function cleanSerial(v: unknown): SerialConfig | undefined {
  const s = v as Partial<SerialConfig> | null
  if (!s || typeof s !== 'object') return undefined
  const path = str(s.path, 255)?.trim()
  if (!path) return undefined
  const baud = Number(s.baudRate)
  if (!Number.isInteger(baud) || baud < SERIAL_MIN_BAUD || baud > SERIAL_MAX_BAUD) return undefined
  return {
    path,
    baudRate: baud,
    dataBits: SERIAL_DATA_BITS.includes(s.dataBits as SerialDataBits)
      ? (s.dataBits as SerialDataBits)
      : 8,
    stopBits: SERIAL_STOP_BITS.includes(s.stopBits as SerialStopBits)
      ? (s.stopBits as SerialStopBits)
      : 1,
    parity: SERIAL_PARITIES.includes(s.parity as SerialParity) ? (s.parity as SerialParity) : 'none',
    flowControl: SERIAL_FLOWS.includes(s.flowControl as SerialFlowControl)
      ? (s.flowControl as SerialFlowControl)
      : 'none',
    charset: SERIAL_CHARSETS.includes(s.charset as SerialCharset)
      ? (s.charset as SerialCharset)
      : 'utf-8',
    newline: SERIAL_NEWLINES.includes(s.newline as SerialNewline)
      ? (s.newline as SerialNewline)
      : 'cr',
    // 自动复位是危险开关，默认关；文件里明确写了 true 才开
    autoReset: s.autoReset === true,
    // 发送节奏：导入的 JSON 是别人给的，这里照样按上限收敛，不做「照抄」
    charDelayMs: normalizeCharDelayMs(s.charDelayMs),
    lineDelayMs: normalizeLineDelayMs(s.lineDelayMs),
    usbSerialNumber: str(s.usbSerialNumber, 128),
    usbPnpId: str(s.usbPnpId, 255),
    pathPending: s.pathPending === true
  }
}

/* ------------------------------------------------------------------ *
 *  工具
 * ------------------------------------------------------------------ */

function dupKey(c: {
  name: string
  host: string
  port: number
  username: string
  kind?: ConnKind
  serial?: SerialConfig
}): string {
  /*
   * 串口连接不能沿用 name+host+port+username：它的 host/username 是空串、
   * port 是 0，两台不同设备只要重名就会被判成重复，导入时后一台被 skip 掉。
   * 用端口路径代替地址部分。
   */
  if (c.kind === 'serial') {
    return `${c.name}\u0000serial\u0000${c.serial?.path ?? ''}`
  }
  return `${c.name}\u0000${c.host}\u0000${c.port}\u0000${c.username}`
}

function str(v: unknown, max = 512): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined
}

function b64(v: unknown): Buffer | undefined {
  return typeof v === 'string' ? Buffer.from(v, 'base64') : undefined
}

function sha16(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex').slice(0, 16)
}

function expandHome(p: string): string {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(homedir(), p.slice(2))
  return p
}

function deriveKey(pass: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(pass, salt, 32, { N, r, p, maxmem: 256 * N * r }, (err, key) =>
      err ? reject(err) : resolve(key)
    )
  })
}
