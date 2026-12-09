import { basename, extname } from 'node:path'
import {
  GROUP_FINALSHELL,
  GROUP_MOBA,
  GROUP_SECURECRT,
  GROUP_XSHELL,
  decodeTextAuto,
  normalizePort,
  type ParsedExternalBatch,
  type ParsedExternalConnection
} from './common'

/* ------------------------------------------------------------------ *
 *  MobaXterm (.mxtsessions)
 * ------------------------------------------------------------------ */

/**
 * MobaXterm 的会话行是 <名字>=#<图标号>#<会话类型>%host%port%user%...
 *
 * 注意第一个 # 段是**用户可自由更换的图标编号**（109 只是默认 SSH 图标），
 * 第二个 # 段才是会话类型。旧实现按 #1 判协议，于是把图标改成 120 的 SSH
 * 全跳过了，而图标留在 109 的 RDP/VNC 反而被当成 SSH 导入（R-H25）。
 */
const MOBA_SESSION_SSH = '0'
/**
 * 7 = SFTP。走同一套主机/端口/账号，导入成 SSH 连接一样能用；
 * 不认它会把它们算进「跳过 N 条非 SSH」，用户看着像丢了东西。
 */
const MOBA_SESSION_SFTP = '7'
/** 远古单 # 格式没有类型段，那时第一段直接就是 109 图标 */
const MOBA_LEGACY_SSH_ICON = '109'

/** 书签名恰好是协议名时（很常见）用主机名兜底，避免一堆叫 SSH 的连接 */
const MOBA_PROTOCOL_TOKENS = new Set([
  'ssh',
  'rdp',
  'vnc',
  'telnet',
  'rlogin',
  'xdmcp',
  'ftp',
  'sftp',
  'serial',
  'shell'
])

function mobaGroupPath(value: string): string {
  const p = value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  return p.length > 0 ? p : GROUP_MOBA
}

interface MobaEntry {
  /** 是否会话类型为 SSH 系（SSH / SFTP） */
  ssh: boolean
  host: string
  port: number
  username: string
}

function parseMobaEntry(value: string): MobaEntry | null {
  const parts = value.split('%')
  if (parts.length < 3) return null
  const head = parts[0].trim()
  if (!head.startsWith('#')) return null
  const hashParts = head.split('#')
  /*
   * hashParts[0] 是 '#' 前的空串，[1] 图标号，[2] 会话类型。
   * 类型段为空（老文件）才回退看图标号 —— 那时两者恰好是同一件事。
   */
  const sessionType = (hashParts[2] ?? '').trim()
  const ssh =
    sessionType.length > 0
      ? sessionType === MOBA_SESSION_SSH || sessionType === MOBA_SESSION_SFTP
      : (hashParts[1] ?? '').trim() === MOBA_LEGACY_SSH_ICON
  const host = (parts[1] ?? '').trim()
  if (host.length === 0) return null
  return {
    ssh,
    host,
    port: normalizePort(Number.parseInt((parts[2] ?? '').trim(), 10)),
    username: (parts[3] ?? '').trim()
  }
}

/**
 * 解析 MobaXterm 书签文件。
 *
 * 分组来自 SubRep=，层级用反斜杠分隔（如 客户A\\网关），
 * 这里换成我们自己的 / 分隔符，跟连接分组的习惯保持一致。
 */
export function parseMobaXterm(content: string): ParsedExternalBatch {
  const connections: ParsedExternalConnection[] = []
  let group = GROUP_MOBA
  let skippedNonSsh = 0
  const invalid = 0

  for (const raw of content.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('[')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim()
    if (key === 'SubRep') {
      group = mobaGroupPath(value)
      continue
    }
    if (key === 'ImgNum' || key === 'SubRepColor') continue
    const entry = parseMobaEntry(value)
    if (!entry) continue
    if (!entry.ssh) {
      // RDP / VNC / Telnet 我们连不了，但要如实计数告诉用户「跳过了多少」
      skippedNonSsh++
      continue
    }
    const name = MOBA_PROTOCOL_TOKENS.has(key.toLowerCase()) ? entry.host : key
    connections.push({
      name,
      host: entry.host,
      port: entry.port,
      username: entry.username,
      group,
      authType: 'password',
      jumpNames: []
    })
  }

  return { connections, skippedNonSsh, invalid }
}

/* ------------------------------------------------------------------ *
 *  Xshell (.xsh)
 * ------------------------------------------------------------------ */

/** 读 INI 风格 Key=Value，同名键首次出现优先（Xshell 会分节重复写 SessionName） */
function readKeyValues(text: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('[') || line.startsWith(';') || line.startsWith('#')) {
      continue
    }
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim().toLowerCase()
    if (!map.has(key)) map.set(key, line.slice(eq + 1).trim())
  }
  return map
}

/**
 * 解析单个 Xshell 会话文件。
 *
 * 文件名不是可靠的会话名（Xshell 用随机目录 + 数字目录存 .xsh），
 * 真名在 [SESSION] SessionName= 里 —— 也是唯一能保住中文的字段。
 */
export function parseXshellFile(name: string, buf: Buffer, group?: string): ParsedExternalBatch {
  const props = readKeyValues(decodeTextAuto(buf))
  const protocol = (props.get('protocol') ?? 'SSH').toUpperCase()
  if (protocol !== 'SSH' && protocol !== 'SSH2') {
    return { connections: [], skippedNonSsh: 1, invalid: 0 }
  }
  const host = (props.get('host') ?? '').trim()
  if (host.length === 0) return { connections: [], skippedNonSsh: 0, invalid: 1 }

  const sessionName = (props.get('sessionname') ?? '').trim()
  return {
    connections: [
      {
        name: sessionName.length > 0 ? sessionName : basename(name, extname(name)),
        host,
        port: normalizePort(Number.parseInt(props.get('port') ?? '', 10)),
        username: (props.get('username') ?? props.get('user') ?? '').trim(),
        group: group ?? GROUP_XSHELL,
        authType: 'password',
        jumpNames: []
      }
    ],
    skippedNonSsh: 0,
    invalid: 0
  }
}

/* ------------------------------------------------------------------ *
 *  SecureCRT (.ini)
 * ------------------------------------------------------------------ */

/**
 * SecureCRT 的端口是 8 位十六进制 DWORD（D:"[SSH2] Port"=000008ae 即 2222）。
 *
 * 按十进制 parseInt 会得到 8 或者 NaN —— 这正是 Review Focus 点名的坑。
 * 只在「纯十六进制字符 且 长度 >= 6」时按 16 进制读，否则按十进制，
 * 免得把某些版本写成十进制的 22 当成 0x22 = 34。
 */
function parseSecureCrtPort(raw: string): number {
  const v = raw.trim()
  if (v.length === 0) return 22
  if (/^[0-9a-fA-F]{1,8}$/.test(v) && v.length >= 6) {
    return normalizePort(Number.parseInt(v, 16))
  }
  return normalizePort(Number.parseInt(v, 10))
}

/** 解析单个 SecureCRT 会话 ini（文件名是 _<hash>.ini，会话名在 S:"Session Name"） */
export function parseSecureCrtFile(name: string, buf: Buffer, group?: string): ParsedExternalBatch {
  const props = new Map<string, string>()
  for (const raw of decodeTextAuto(buf).replace(/\r\n?/g, '\n').split('\n')) {
    const m = /^\s*[SD]:"([^"]+)"=(.*)$/.exec(raw)
    if (!m) continue
    const key = m[1].trim().toLowerCase()
    if (!props.has(key)) props.set(key, m[2].trim())
  }

  const protocol = (props.get('protocol name') ?? '').toUpperCase()
  if (!protocol.startsWith('SSH')) return { connections: [], skippedNonSsh: 1, invalid: 0 }

  const host = (props.get('hostname') ?? '').trim()
  if (host.length === 0) return { connections: [], skippedNonSsh: 0, invalid: 1 }

  const sessionName = (props.get('session name') ?? '').trim()
  return {
    connections: [
      {
        name:
          sessionName.length > 0 ? sessionName : basename(name, extname(name)).replace(/^_+/, ''),
        host,
        port: parseSecureCrtPort(props.get('[ssh2] port') ?? props.get('port') ?? ''),
        username: (props.get('username') ?? '').trim(),
        group: group ?? GROUP_SECURECRT,
        authType: 'password',
        jumpNames: []
      }
    ],
    skippedNonSsh: 0,
    invalid: 0
  }
}

/* ------------------------------------------------------------------ *
 *  FinalShell (conn_*.json)
 * ------------------------------------------------------------------ */

function strField(source: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = source[k]
    if (typeof v === 'string' && v.trim().length > 0) return v.trim()
  }
  return ''
}

/** 解析单个 FinalShell 连接文件：字段是 name / host / port / user_name */
export function parseFinalShellFile(name: string, buf: Buffer, group?: string): ParsedExternalBatch {
  let raw: unknown
  try {
    raw = JSON.parse(decodeTextAuto(buf))
  } catch {
    return { connections: [], skippedNonSsh: 0, invalid: 1 }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { connections: [], skippedNonSsh: 0, invalid: 1 }
  }
  const obj = raw as Record<string, unknown>

  const protocol = strField(obj, ['protocol', 'connect_type', 'type']).toLowerCase()
  if (protocol.length > 0 && !protocol.includes('ssh')) {
    return { connections: [], skippedNonSsh: 1, invalid: 0 }
  }

  const host = strField(obj, ['host'])
  if (host.length === 0) return { connections: [], skippedNonSsh: 0, invalid: 1 }

  const portRaw = obj.port
  /*
   * FinalShell 把端口写成数字，但手工改过的配置文件里也见过字符串。
   * 这里只接受这两种形态，其余一律走 normalizePort 的默认端口 —— 不能直接
   * 把任意对象丢给 String()（会拿到 '[object Object]'，parseInt 得 NaN）。
   */
  const portValue =
    typeof portRaw === 'number'
      ? portRaw
      : typeof portRaw === 'string'
        ? Number.parseInt(portRaw, 10)
        : Number.NaN
  const port = normalizePort(portValue)

  const sessionName = strField(obj, ['name', 'description'])
  return {
    connections: [
      {
        name: sessionName.length > 0 ? sessionName : basename(name, extname(name)),
        host,
        port,
        username: strField(obj, ['user_name', 'username', 'user']),
        group: group ?? GROUP_FINALSHELL,
        authType: 'password',
        jumpNames: []
      }
    ],
    skippedNonSsh: 0,
    invalid: 0
  }
}
