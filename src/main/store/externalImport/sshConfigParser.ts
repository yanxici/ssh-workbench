import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  GROUP_SSH_CONFIG,
  dequote,
  expandHome,
  isWildcard,
  normalizePort,
  type ParsedExternalBatch,
  type ParsedExternalConnection
} from './common'

interface SshConfigBlock {
  aliases: string[]
  /** 该块只有 `!host` 负向模式：合法但导入不出连接，也不算无效 */
  negativeOnly?: boolean
  hostName?: string
  user?: string
  port?: number
  identityFile?: string
  proxyJump?: string
}

/** 拆 Key value 与 Key=value 两种写法（ssh_config 两种都接受） */
function splitOption(line: string): { key: string; value: string } | null {
  const eq = /^([A-Za-z][A-Za-z0-9]*)\s*=\s*(.*)$/.exec(line)
  if (eq) return { key: eq[1].toLowerCase(), value: eq[2].trim() }
  const sp = /^([A-Za-z][A-Za-z0-9]*)\s+(.*)$/.exec(line)
  if (sp) return { key: sp[1].toLowerCase(), value: sp[2].trim() }
  return null
}

/**
 * 按空白拆分的同时尊重双引号。
 *
 * `Host "my server" web` 是两个别名，不是三个 —— 直接 split(/\s+/) 会得到
 * '"my'、'server"' 这种碎块，导入后多出两条连不上的连接。
 */
function splitPatterns(value: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (const ch of value) {
    if (ch === '"') {
      quoted = !quoted
      continue
    }
    if (!quoted && /\s/.test(ch)) {
      if (cur.length > 0) out.push(cur)
      cur = ''
      continue
    }
    cur += ch
  }
  if (cur.length > 0) out.push(cur)
  return out
}

/** ProxyJump 可以是 a,b、"user@a:22"；只留主机名，用户/端口在导入侧丢掉 */
function parseJumpNames(value?: string): string[] {
  if (!value) return []
  return value
    .split(',')
    // 每一跳都可能被引号包着（ProxyJump "bastion 1"），不逐个去引号会带着引号去查连接
    .map((s) => dequote(s))
    .filter(Boolean)
    .map((s) => {
      const noUser = s.includes('@') ? s.slice(s.lastIndexOf('@') + 1) : s
      return noUser.replace(/:\d+$/, '')
    })
    .filter((s) => s.length > 0 && !isWildcard(s))
}

/**
 * 解析 OpenSSH 客户端配置。
 *
 * Host a1 a2 是「一个块多个别名」，必须拆成两条连接（用户的意图是两个入口）；
 * 而 Host * / Host *.prod 是通配默认值块，导入它等于凭空造一条名叫 * 的连接，
 * 必须整块丢掉 —— 这是 Review Focus 里点名的一条。
 */
export function parseSshConfig(content: string): ParsedExternalBatch {
  const blocks: SshConfigBlock[] = []
  let cur: SshConfigBlock | null = null

  for (const raw of content.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const opt = splitOption(line)
    if (!opt) continue
    if (opt.key === 'host' || opt.key === 'match') {
      if (cur) blocks.push(cur)
      // '!host' 是 ssh_config 的负向模式（"除这台以外都匹配"），不是连接名
      if (opt.key === 'host') {
        const patterns = splitPatterns(opt.value)
        const positive = patterns.filter((s) => !s.startsWith('!'))
        cur = {
          aliases: positive,
          /*
           * `Host !prod` 是「除 prod 外都匹配」的负向模式，本身不产生连接。
           * 只写负向模式的块属于合法的 Defaults 写法，不能算无效块 ——
           * 原来它被当成「Host 后面没写名字」，直接计进 invalid 吓人。
           */
          negativeOnly: positive.length === 0 && patterns.length > 0
        }
      } else {
        cur = null
      }
      continue
    }
    if (!cur) continue
    if (opt.key === 'hostname') cur.hostName = dequote(opt.value)
    else if (opt.key === 'user') cur.user = dequote(opt.value)
    else if (opt.key === 'port') cur.port = Number.parseInt(dequote(opt.value), 10)
    else if (opt.key === 'identityfile') cur.identityFile = dequote(opt.value)
    else if (opt.key === 'proxyjump') cur.proxyJump = opt.value
  }
  if (cur) blocks.push(cur)

  const connections: ParsedExternalConnection[] = []
  let invalid = 0

  for (const block of blocks) {
    if (block.aliases.length === 0) {
      if (!block.negativeOnly) invalid++
      continue
    }
    if (block.aliases.some(isWildcard)) continue
    for (const alias of block.aliases) {
      const host = (block.hostName ?? alias).trim()
      if (host.length === 0) {
        invalid++
        continue
      }
      connections.push({
        name: alias,
        host,
        port: normalizePort(block.port ?? 22),
        username: (block.user ?? '').trim(),
        group: GROUP_SSH_CONFIG,
        authType: block.identityFile ? 'privateKey' : 'password',
        privateKeyPath: block.identityFile ? expandHome(block.identityFile) : undefined,
        jumpNames: parseJumpNames(block.proxyJump)
      })
    }
  }

  return { connections, skippedNonSsh: 0, invalid }
}

/** 默认配置路径（探测不到时由 IPC 层弹选择框） */
export function defaultSshConfigPath(): string {
  return join(homedir(), '.ssh', 'config')
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p)
    return st.isFile()
  } catch {
    return false
  }
}
