import { randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type {
  ConnImportMode,
  ConnImportPreview,
  ConnImportResult,
  ConnKind,
  Connection,
  SerialConfig,
  SerialPortInfo
} from '@shared/types'
import { dataDir } from '../jsonStore'
import { bulkUpsertConnections, listConnections, replaceAllConnections } from '../repository'
import {
  getSecret,
  replaceAllSecrets,
  restoreSecrets,
  setSecretsBulk,
  snapshotSecrets,
  type PlainSecret,
  type SecretSnapshot
} from '../vault'
import { listSerialPorts } from '../../transport/serialPorts'
import { resolveSerialPath } from '../../transport/serialResolve'
import { inspectPrivateKey } from '../../util/privateKey'
import { openEnvelope, readEnvelope } from './envelope'
import { sha16, type ExportedConn } from './types'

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
      forwardAgent: !isSerial && src.forwardAgent === true ? true : undefined,
      compression: !isSerial && src.compression === true ? true : undefined,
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
