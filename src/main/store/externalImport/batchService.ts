import { randomUUID } from 'node:crypto'
import { promises as fs, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type {
  Connection,
  ExternalImportMode,
  ExternalImportPreview,
  ExternalImportResult,
  ExternalImportSource
} from '@shared/types'
import { bulkUpsertConnections, listConnections } from '../repo/connections'
import {
  DEFAULT_GROUP,
  EXTENSIONS,
  MAX_SCAN_DEPTH,
  MAX_SCAN_FILES,
  decodeTextAuto,
  dupKey,
  type ParsedExternalBatch,
  type ParsedExternalConnection
} from './common'
import {
  parseFinalShellFile,
  parseMobaXterm,
  parseSecureCrtFile,
  parseXshellFile
} from './clientParsers'
import { parseSshConfig } from './sshConfigParser'

/* ------------------------------------------------------------------ *
 *  目录扫描
 * ------------------------------------------------------------------ */

/**
 * 递归找某个来源的会话文件。
 *
 * 深度上限 8、总量上限 2000：用户大概率直接选 %APPDATA% 或整个用户目录，
 * 没有上限就会顺着依赖缓存之类的一路读下去。
 * 文件的深度按相对根目录的路径层数算（根下的直接子文件是 1 层）。
 */
export function scanConfigFiles(root: string, source: ExternalImportSource): string[] {
  const exts = EXTENSIONS[source]
  if (exts.length === 0) return []
  const out: string[] = []

  const walk = (dir: string, depth: number): void => {
    if (depth >= MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES) return
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch {
      return
    }
    entries.sort()
    for (const entry of entries) {
      if (out.length >= MAX_SCAN_FILES) return
      const full = join(dir, entry)
      let st: ReturnType<typeof statSync>
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        walk(full, depth + 1)
        continue
      }
      if (!st.isFile()) continue
      const lower = entry.toLowerCase()
      if (!exts.some((e) => lower.endsWith(e))) continue
      // FinalShell 的连接文件一律叫 conn_*.json，别的 json 是配置/缓存
      if (source === 'finalshell' && !lower.startsWith('conn_')) continue
      out.push(full)
    }
  }

  walk(root, 0)
  return out
}

/* ------------------------------------------------------------------ *
 *  读取 / 解析一批路径
 * ------------------------------------------------------------------ */

interface CollectedBatch extends ParsedExternalBatch {
  /** 实际读了多少个文件（预览里要告诉用户「扫了几个文件才找到 N 条」） */
  files: number
}

async function expandPaths(source: ExternalImportSource, paths: string[]): Promise<string[]> {
  const out: string[] = []
  const seen = new Set<string>()
  for (const p of paths) {
    let isDir = false
    try {
      isDir = (await fs.stat(p)).isDirectory()
    } catch {
      continue
    }
    const files = isDir ? scanConfigFiles(p, source) : [p]
    for (const f of files) {
      if (seen.has(f)) continue
      seen.add(f)
      out.push(f)
    }
  }
  return out
}

async function parseFile(
  source: ExternalImportSource,
  file: string
): Promise<ParsedExternalBatch> {
  let buf: Buffer
  try {
    buf = await fs.readFile(file)
  } catch {
    return { connections: [], skippedNonSsh: 0, invalid: 1 }
  }
  const group = DEFAULT_GROUP[source]
  switch (source) {
    case 'ssh-config':
      return parseSshConfig(decodeTextAuto(buf))
    case 'mobaxterm':
      return parseMobaXterm(decodeTextAuto(buf))
    case 'xshell':
      return parseXshellFile(file, buf, group)
    case 'securecrt':
      return parseSecureCrtFile(file, buf, group)
    case 'finalshell':
      return parseFinalShellFile(file, buf, group)
    default:
      return { connections: [], skippedNonSsh: 0, invalid: 1 }
  }
}

async function collectBatch(
  source: ExternalImportSource,
  paths: string[]
): Promise<CollectedBatch> {
  const files = await expandPaths(source, paths)
  const connections: ParsedExternalConnection[] = []
  const seen = new Set<string>()
  let skippedNonSsh = 0
  let invalid = 0
  for (const file of files) {
    const batch = await parseFile(source, file)
    for (const c of batch.connections) {
      /*
       * 批内去重。同一个 Host 块里的多个别名、或者被扫到的两个文件里写了同一条，
       * 都会在同一个批次里产生重复键 —— 预览里显示 N 条、入库也只该是 N 条，
       * 否则「导入了 12 条」实际库里只有 8 条，用户只会以为工具坏了。
       */
      const key = dupKey(c)
      if (seen.has(key)) continue
      seen.add(key)
      connections.push(c)
    }
    skippedNonSsh += batch.skippedNonSsh
    invalid += batch.invalid
  }
  return { connections, skippedNonSsh, invalid, files: files.length }
}

/* ------------------------------------------------------------------ *
 *  预览 / 入库
 * ------------------------------------------------------------------ */

export async function previewExternalImport(
  source: ExternalImportSource,
  paths: string[]
): Promise<ExternalImportPreview> {
  const batch = await collectBatch(source, paths)
  const existing = new Set((await listConnections()).map(dupKey))

  const groupCount = new Map<string, number>()
  let duplicates = 0
  for (const c of batch.connections) {
    groupCount.set(c.group, (groupCount.get(c.group) ?? 0) + 1)
    if (existing.has(dupKey(c))) duplicates++
  }

  return {
    source,
    count: batch.connections.length,
    groups: [...groupCount.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN')),
    duplicates,
    skippedNonSsh: batch.skippedNonSsh,
    invalid: batch.invalid,
    // 外部客户端的密码都是加密的，导入侧一律不带凭据 —— 如实告诉用户
    withoutPasswordCount: batch.connections.length,
    sampleNames: batch.connections.slice(0, 8).map((c) => c.name),
    files: batch.files
  }
}

export async function applyExternalImport(
  source: ExternalImportSource,
  paths: string[],
  mode: ExternalImportMode
): Promise<ExternalImportResult> {
  if (mode !== 'skip' && mode !== 'overwrite') throw new Error('导入模式无效')

  const batch = await collectBatch(source, paths)
  const existing = await listConnections()
  const byKey = new Map(existing.map((c) => [dupKey(c), c]))
  const nameToId = new Map(existing.map((c) => [c.name, c.id]))
  const now = Date.now()

  const plans: Array<{ parsed: ParsedExternalConnection; id: string; hit?: Connection }> = []
  let added = 0
  let updated = 0
  let skipped = 0

  for (const parsed of batch.connections) {
    const hit = byKey.get(dupKey(parsed))
    if (hit) {
      nameToId.set(parsed.name, hit.id)
      if (mode === 'skip') {
        skipped++
        continue
      }
      updated++
      plans.push({ parsed, id: hit.id, hit })
      continue
    }
    const id = randomUUID()
    nameToId.set(parsed.name, id)
    added++
    plans.push({ parsed, id })
  }

  /*
   * 跳板解析放在「所有 id 都分配完」之后。
   * ProxyJump 可以指向配置文件里排在后面的块（bastion 常常写在最后），
   * 边解析边绑定会漏掉这种前向引用；指向库里已有连接也要能连上。
   */
  const resolveJumps = (
    parsed: ParsedExternalConnection,
    selfId: string
  ): string[] | undefined => {
    const ids = parsed.jumpNames
      .map((n) => nameToId.get(n))
      // 自引用（ProxyJump 写成了自己）会变成「自己跳自己」，连不出去且删不掉
      .filter((id): id is string => Boolean(id) && id !== selfId)
    return ids.length > 0 ? ids : undefined
  }

  const writes: Connection[] = []
  for (const plan of plans) {
    const p = plan.parsed
    const base: Connection = {
      id: plan.id,
      kind: 'ssh',
      name: p.name,
      host: p.host,
      port: p.port,
      username: p.username,
      authType: p.authType,
      privateKeyPath: p.privateKeyPath,
      group: p.group,
      tags: [],
      createdAt: now,
      updatedAt: now,
      proxyJump: resolveJumps(p, plan.id)
    }
    if (plan.hit) {
      /*
       * 覆盖导入只更新「从外部读到的」字段：
       * 标签、颜色、备注、代理、老算法兼容开关都是用户在本机加的，
       * 外部文件里没有对应概念，照抄过去等于每次导入都把本地设置洗掉。
       */
      const hit = plan.hit
      writes.push({
        ...hit,
        ...base,
        createdAt: hit.createdAt,
        tags: hit.tags,
        color: hit.color,
        remark: hit.remark,
        proxy: hit.proxy,
        legacyAlgorithms: hit.legacyAlgorithms,
        forwardAgent: hit.forwardAgent,
        compression: hit.compression,
        proxyJump: resolveJumps(p, plan.id)
      })
      continue
    }
    writes.push(base)
  }

  await bulkUpsertConnections(writes)

  return {
    added,
    updated,
    skipped,
    invalid: batch.invalid,
    skippedNonSsh: batch.skippedNonSsh,
    files: batch.files
  }
}
