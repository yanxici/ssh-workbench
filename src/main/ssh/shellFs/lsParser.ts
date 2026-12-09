import type { RemoteFile } from '@shared/types'
import { joinRemote, normalizeDisplayDir } from './pathSafety'

const MONTH_INDEX: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11
}

const PERMS_RE = /^[-dlbcps?][-rwxsStT]{9}$/
const FULL_TIME_MS_RE = /^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/
const SHORT_TIME_RE = /^\d{1,2}:\d{2}$/

const LS_COLLATOR = new Intl.Collator('zh-CN')

function permToMode(perms: string): number {
  const bits = [0o400, 0o200, 0o100, 0o040, 0o020, 0o010, 0o004, 0o002, 0o001]
  let mode = 0
  for (let i = 0; i < 9; i++) {
    const c = perms[i + 1]
    if (c === 'r' || c === 'w' || c === 'x' || c === 's' || c === 't') mode |= bits[i]
  }
  if (perms[3] === 's' || perms[3] === 'S') mode |= 0o4000
  if (perms[6] === 's' || perms[6] === 'S') mode |= 0o2000
  if (perms[9] === 't' || perms[9] === 'T') mode |= 0o1000
  return mode
}

function gnuStampToMs(datePart: string, timePart: string, tz: string): number {
  const [y, mo, d] = datePart.split('-').map(Number)
  const parts = timePart.split(':')
  const hh = Number(parts[0])
  const mi = Number(parts[1] ?? 0)
  const ss = Math.floor(Number(parts[2] ?? 0))
  const sign = tz[0] === '-' ? -1 : 1
  const tzH = Number(tz.slice(1, 3))
  const tzM = Number(tz.slice(3, 5))
  const offset = sign * (tzH * 3600 + tzM * 60) * 1000
  return Date.UTC(y, mo - 1, d, hh, mi, ss) - offset
}

function readTimestamp(tokens: string[], idx: number): { mtime: number; next: number } | null {
  const head = tokens[idx]
  if (!head) return null

  // GNU coreutils --full-time：2024-11-24 01:02:03.000000000 +0800
  if (/^\d{4}-\d{2}-\d{2}$/.test(head)) {
    const timePart = tokens[idx + 1] ?? ''
    if (!FULL_TIME_MS_RE.test(timePart)) return null
    const tz = tokens[idx + 2] ?? ''
    if (/^[+-]\d{4}$/.test(tz)) {
      return { mtime: gnuStampToMs(head, timePart, tz), next: idx + 3 }
    }
    return { mtime: gnuStampToMs(head, timePart, '+0000'), next: idx + 2 }
  }

  // BusyBox / 老 coreutils：Nov 24 01:02 或 Nov 24  2024
  const month = MONTH_INDEX[head]
  if (month === undefined) return null
  const day = Number(tokens[idx + 1])
  if (!Number.isFinite(day)) return null
  const third = tokens[idx + 2] ?? ''
  let year = new Date().getFullYear()
  let hh = 0
  let mi = 0
  let hasYear = false
  if (/^\d{4}$/.test(third)) {
    year = Number(third)
    hasYear = true
  } else if (SHORT_TIME_RE.test(third)) {
    const p = third.split(':')
    hh = Number(p[0])
    mi = Number(p[1])
  } else {
    return null
  }
  let mtime = Date.UTC(year, month, day, hh, mi, 0)
  /*
   * 没有年份的条目（ls 对半年内的文件省略年份）默认取今年。
   * 12 月建的文件在 1 月看到时，算出来是「今年 12 月」= 11 个月后，
   * 排序和「最近修改」全乱。按 ls 的规则：算出未来就是去年。
   */
  if (!hasYear && mtime > Date.now() + 24 * 3600 * 1000) {
    mtime = Date.UTC(year - 1, month, day, hh, mi, 0)
  }
  return { mtime, next: idx + 3 }
}

/**
 * 按空白切词，但保留每个词在原始行里的起始下标。
 *
 * 只为了最后那个文件名：`ls` 会给含空格的文件名原样输出，用 split + join(' ')
 * 重拼会把连续空格压成一个 —— `my  file.txt` 变成 `my file.txt`，
 * 再拿它去拼路径就是另一个文件（下载/删除都会打空）。
 */
function splitWithOffsets(line: string): Array<{ text: string; start: number }> {
  const out: Array<{ text: string; start: number }> = []
  const re = /\S+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(line)) !== null) out.push({ text: m[0], start: m.index })
  return out
}

function parseLsLine(line: string, dir: string): RemoteFile | null {
  const trimmed = line.replace(/\s+$/, '')
  const raw = splitWithOffsets(trimmed)
  const tokens = raw.map((t) => t.text)
  if (tokens.length < 8) return null

  const permsRaw = tokens[0]
  // 带 ACL / SELinux 后缀的行（drwxr-xr-x+ / drwxr-xr-x. / drwxr-xr-x@）
  const perms = permsRaw.replace(/[.+@]$/, '')
  if (!PERMS_RE.test(perms)) return null

  let idx = 4
  let size = 0
  if (/^\d+,$/.test(tokens[idx] ?? '') && /^\d+$/.test(tokens[idx + 1] ?? '')) {
    // 设备节点：major, minor 占两列，逻辑大小按 0 处理
    idx += 2
  } else {
    const n = Number(tokens[idx])
    if (!Number.isFinite(n)) return null
    size = n
    idx += 1
  }

  const stamp = readTimestamp(tokens, idx)
  if (!stamp) return null

  // 名字取原行剩下的整段，别用 tokens 重拼（连续空格会被吃掉）
  let name = stamp.next < raw.length ? trimmed.slice(raw[stamp.next].start) : ''
  if (!name) return null

  const kind = perms[0]
  const isLink = kind === 'l'
  if (isLink) {
    const arrow = name.indexOf(' -> ')
    if (arrow >= 0) name = name.slice(0, arrow)
  }
  if (name === '.' || name === '..') return null
  if (!name) return null

  const type: RemoteFile['type'] = kind === 'd' ? 'directory' : isLink ? 'symlink' : 'file'
  return {
    name,
    path: joinRemote(dir, name),
    type,
    size,
    mode: permToMode(perms),
    modeStr: perms,
    uid: 0,
    gid: 0,
    mtime: stamp.mtime,
    isLink
  }
}

function compareEntries(a: RemoteFile, b: RemoteFile): number {
  const aDir = a.type === 'directory' ? 0 : 1
  const bDir = b.type === 'directory' ? 0 : 1
  if (aDir !== bDir) return aDir - bDir
  return LS_COLLATOR.compare(a.name, b.name)
}

/**
 * 解析 `ls -la` 输出（同时兼容 GNU --full-time 与 BusyBox 经典格式）。
 *
 * 无法识别的行（ls 的错误文本、total 行、./..）直接跳过，不抛错 ——
 * 嵌入式设备的 ls 输出千奇百怪，宁可少一条也不要整目录失败。
 */
export function parseLsOutput(dir: string, stdout: string): RemoteFile[] {
  const base = normalizeDisplayDir(dir)
  const out: RemoteFile[] = []
  const source = String(stdout ?? '')
  let start = 0
  while (start <= source.length) {
    const end = source.indexOf('\n', start)
    const rawLine = end >= 0 ? source.slice(start, end) : source.slice(start)
    const line = rawLine.replace(/\r$/, '')
    if (line.trim() && !/^total\s/.test(line)) {
      const parsed = parseLsLine(line, base)
      if (parsed) out.push(parsed)
    }
    if (end < 0) break
    start = end + 1
  }
  out.sort(compareEntries)
  return out
}
