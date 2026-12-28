import { realpathSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import { app } from 'electron'

export interface ForbiddenOptions {
  /** 允许 homedir 本身（写入父目录/只读来源需要，破坏性操作不需要） */
  allowHome: boolean
  /** 允许盘符根 / `/` 本身（但系统盘根始终拒绝，见 isSystemRoot） */
  allowRoot: boolean
}

export interface ShapeOptions {
  /** 允许 UNC 网络路径 */
  allowUnc: boolean
}

/**
 * 抹平 Windows 每段末尾的点与空格。
 *
 * Win32 的路径 API 会静默丢掉每段结尾的 `.` 和空格：
 * `C:\Windows\System32.`、`C:\Windows .\System32`、`C:\Users\me. ` 打开的
 * 都是真实目录，但字符串比较时它们与黑名单条目**不相等** —— 一个字符就能绕过。
 * 所以比较之前先按同样的规则归一化，让「黑名单看到的」与「系统真正操作的」是同一个路径。
 */
export function stripTrailingDotsAndSpaces(abs: string): string {
  if (process.platform !== 'win32') return abs
  const root = parse(abs).root
  const rest = abs.slice(root.length)
  if (rest === '') return abs
  const segs = rest
    .split(/[\\/]+/)
    .filter((s) => s !== '')
    // 全是点/空格的段（"." ".." 已在调用方拦掉，这里剩的是 "..." "  " 之类）
    // 落成 _ 而不是空串：空串会被 join 折叠成父目录，反而让比较结果更宽松
    .map((s) => s.replace(/[. ]+$/, '') || '_')
  return root + segs.join('\\')
}

/** 剥掉 realpathSync.native 可能返回的 `\\?\` 长路径前缀（否则黑名单比较全部失效） */
export function stripLongPrefix(real: string): string {
  if (!/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(real)) return real.replace(/^[\\/]{2}[?.][\\/]/, '')
  return '\\\\' + real.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '')
}

/**
 * 真实路径（解引用联接点 / 符号链接）。
 *
 * NTFS 联接点（junction）让 `D:\link` 指向 `C:\Windows\System32`：
 * 字面比较看不出危险，删的却是系统目录。
 *
 * 目标可能尚不存在（下载落点 / 「重命名到」的新路径 / 新建子目录），此时要沿
 * `dirname` **逐级向上**找最近的已存在祖先 —— 只向上追溯一层是不够的：
 * 目标是 `D:\junc\newsub\evil.dll` 且 `newsub` 不存在时，一层解析同样抛 ENOENT，
 * 旧实现直接返回 null 跳过校验，随后 `mkdir(recursive)` 就把文件写进
 * `C:\Windows\System32\newsub\`（BUG_REVIEW_REPORT R-H8）。
 *
 * @returns 真实路径；整条链都解析不出来时返回 null
 */
export function realPathOf(abs: string): string | null {
  const tail: string[] = []
  let cur = abs
  for (let guard = 0; guard < 64; guard++) {
    try {
      const real = stripLongPrefix(realpathSync.native(cur))
      if (tail.length === 0) return real
      return join(real, ...tail.reverse())
    } catch {
      const parent = dirname(cur)
      // 走到根还不行：盘符/共享都不可达，交回 null 让调用方跳过按真实路径的二次判定
      if (parent === cur) return null
      tail.push(basename(cur))
      cur = parent
    }
  }
  return null
}

/**
 * 系统盘根：Windows 上是 SystemRoot 所在的盘符根，POSIX 上是 `/`。
 *
 * 下载落点 / 保存目录只要不是用户手写，永远落不到这里；而一旦被写成
 * `C:\`，后续的 mkdir/覆盖就把文件散在了系统盘根目录。非系统盘根
 * （`D:\`、U 盘、UNC 共享）是正常用法，必须放行。
 */
export function isSystemRoot(abs: string): boolean {
  const root = parse(abs).root
  if (process.platform !== 'win32') return root === '/'
  const sysRoot = resolve(process.env.SystemRoot ?? 'C:\\Windows')
  return root.toLowerCase() === parse(sysRoot).root.toLowerCase()
}

/** UNC 路径：\\.\ 设备路径也算（但不是 \\?\ 长路径），统一先剥前缀再判 */
export function isUnc(raw: string): boolean {
  return /^[\\/]{2}(?![?.][\\/])/.test(raw) || /^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(raw)
}

/** UNC 至少要到 \\server\share 一级：\\server 单独不是可写目录 */
export function uncHasShare(raw: string): boolean {
  const segs = raw.split(/[\\/]+/).filter((s) => s !== '')
  // segs[0] 是 server，segs[1] 是 share（\\?\UNC\.. 已在剥前缀时归一）
  return segs.length >= 2
}

/**
 * 把「指向本机的管理共享」UNC 折回本地盘符形态。
 *
 * `\\localhost\c$\Windows\System32`、`\\127.0.0.1\c$\...`、`\\<本机名>\c$\...`
 * 打开的就是 `C:\Windows\System32`，但字符串黑名单里一条都对不上 —— 一个共享名
 * 就能把下载落点指进系统目录。realpath 也帮不上忙：实测 realpathSync.native 会原样
 * 返回 UNC 形态（不解引用到盘符），所以必须在比较前手工折算。
 *
 * 只折算「服务器是本机 + 共享名是 X$ 形态」的两种常见写法，其余 UNC 保持原样：
 * 真实局域网共享的远端路径没法在本地判定，也不该被本机黑名单误伤。
 */
function isIpv4Loopback(host: string): boolean {
  const m = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  return m.slice(1).every((part) => Number(part) >= 0 && Number(part) <= 255)
}

function isIpv6Loopback(raw: string): boolean {
  const stripped = raw.replace(/\.ipv6-literal\.net$/i, '').replace(/s[0-9a-z._-]+$/i, '')
  const candidate = stripped.replace(/-/g, ':').replace(/^\[|\]$/g, '')
  if (!candidate.includes(':')) return false
  const halves = candidate.split('::')
  if (halves.length > 2) return false
  const parseGroup = (s: string): number[] | null => {
    if (!s) return []
    const parts = s.split(':')
    const out: number[] = []
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
      out.push(Number.parseInt(part, 16))
    }
    return out
  }
  const left = parseGroup(halves[0])
  const right = halves.length === 2 ? parseGroup(halves[1]) : []
  if (!left || !right) return false
  const missing = 8 - left.length - right.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return false
  const groups = [...left, ...new Array<number>(Math.max(0, missing)).fill(0), ...right]
  return groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1
}

function isLocalLoopbackHost(server: string, localHost: string): boolean {
  const norm = server.toLowerCase().replace(/\.+$/, '')
  if (!norm) return false
  if (norm === 'localhost' || (localHost !== '' && norm === localHost)) return true
  if (isIpv4Loopback(norm)) return true
  return norm.endsWith('.ipv6-literal.net') || norm.includes(':') ? isIpv6Loopback(norm) : false
}

export function localizeLocalShare(abs: string): string {
  if (process.platform !== 'win32') return abs
  if (!isUnc(abs)) return abs
  const segs = abs.split(/[\\/]+/).filter((s) => s !== '')
  if (segs.length < 2) return abs
  const server = segs[0]
  const share = segs[1].toLowerCase()
  let host = ''
  try {
    host = hostname().toLowerCase()
  } catch {
    /* 取不到主机名时只认回环地址 */
  }
  if (!isLocalLoopbackHost(server, host)) return abs
  if (!/^[a-z]\$$/.test(share)) return abs
  const drive = share[0].toUpperCase() + ':\\'
  return drive + segs.slice(2).join('\\')
}

/** 明确拒绝的路径前缀（系统目录；按开关再叠加盘符根与用户主目录） */
export function isForbiddenTarget(path: string, opts: ForbiddenOptions): boolean {
  const abs = localizeLocalShare(stripTrailingDotsAndSpaces(resolve(path)))
  const root = parse(abs).root

  /*
   * 盘符根 / `/` 本身：删除/改名在任何情况下都不是文件管理器该做的事；
   * 写入侧放宽到非系统盘根，但系统盘根仍拒（见 isSystemRoot）。
   */
  if (abs === root) return !opts.allowRoot || isSystemRoot(abs)

  // 用户主目录本身（不含其子目录）：误删整个 profile 的代价太大
  const home = resolve(homedir())
  if (abs.toLowerCase() === home.toLowerCase()) return !opts.allowHome

  // Windows 系统目录及其直接子级之外的关键位置
  if (process.platform === 'win32') {
    const sysRoot = resolve(process.env.SystemRoot ?? 'C:\\Windows')
    const low = abs.toLowerCase()
    const sysLow = sysRoot.toLowerCase()
    // Windows 目录本身、System32、SysWOW64、WinSxS 等直接子目录一律拒绝
    if (low === sysLow) return true
    for (const critical of ['system32', 'syswow64', 'winsxs']) {
      if (low === `${sysLow}\\${critical}` || low.startsWith(`${sysLow}\\${critical}\\`)) return true
    }
    // 驱动器根下的 Program Files 本身
    for (const pf of ['program files', 'program files (x86)']) {
      if (low === `${sysLow.slice(0, 2)}\\${pf}`) return true
    }
  } else {
    for (const critical of ['/etc', '/usr', '/bin', '/sbin', '/boot', '/dev', '/proc', '/sys']) {
      if (abs === critical || abs.startsWith(critical + sep)) return true
    }
  }
  return false
}

/**
 * 剥离 Windows 扩展长度 / 设备路径前缀。
 *
 * 为什么必须做（Volt 实测的 P0）：`\\?\` 前缀会让整条位置黑名单失效。
 * `path.resolve('//?/C:/Windows/System32/config')` 返回的就是
 * `\\?\C:\Windows\System32\config` —— 前缀原样保留，与黑名单里的
 * `c:\windows\system32` 永远不相等，于是全部放行。
 * 攻击者只需给任意路径加四个字符就能绕过守卫：
 *   \\?\C:\Windows\System32\config      → 放行
 *   \\?\C:\Users\<me>                  → 放行（home 本身）
 *   \\?\GLOBALROOT\Device\...ShadowCopy → 放行（读阴影副本绕文件锁）
 * 配合 localDelete 的 recursive + force，`\\?\D:\projects` 一次删掉整棵树。
 *
 * @returns 剥离后的路径；遇到 GLOBALROOT 或非 C:\ 形态的设备路径时抛错
 */
export function stripExtendedPrefix(raw: string, action: string): string {
  // \\?\ 与 //?/ 等价（前者是后者的规范化形式），统一用正则覆盖
  const isExtended = /^[\\/]{2}[?.][\\/]/.test(raw)
  if (!isExtended) return raw

  // GLOBALROOT 是通往设备命名空间的入口（阴影副本、物理磁盘），
  // 剥离后也没有合法的文件语义，直接拒绝。
  if (/^[\\/]{2}[?.][\\/]GLOBALROOT/i.test(raw)) {
    throw new Error(`${action}：拒绝设备路径 ${raw}`)
  }
  // 长路径形式的 UNC：\\?\UNC\nas\share\x 与 \\nas\share\x 是同一处
  if (/^[\\/]{2}[?.][\\/]UNC[\\/]/i.test(raw)) {
    return '\\\\' + raw.replace(/^[\\/]{2}[?.][\\/]UNC[\\/]/i, '')
  }
  const stripped = raw.replace(/^[\\/]{2}[?.][\\/]/, '')
  // 剥离后必须是带盘符的绝对路径（\\?\C:\...）。\\.\PhysicalDrive0 这类
  // 剥离后是 PhysicalDrive0，没有盘符 —— 它不是文件系统路径，拒绝。
  if (!/^[a-zA-Z]:[\\/]/.test(stripped)) {
    throw new Error(`${action}：拒绝设备路径 ${raw}`)
  }
  return stripped
}

/** 应用凭据文件（safeStorage 密文及衍生恢复/损坏/临时副本）：任何「来源路径」都不该允许读取 */
export function isAppCredentialFile(abs: string): boolean {
  let root: string
  try {
    root = app.getPath('userData')
  } catch {
    // 非 Electron 环境（纯 Node 验证脚本）没有 app，跳过这一项
    return false
  }
  /*
   * 两侧都要归一化再比：除了 secrets.json 本身，同目录下的
   * secrets.json.portix-recover / secrets.json.corrupt-* / secrets.json.<pid>.<uuid>.tmp
   * 同样保存完整密文；尾随点空格、UNC 本机管理共享与软链/联接点都必须统一拦截。
   */
  const dataPath = localizeLocalShare(stripTrailingDotsAndSpaces(resolve(root, 'data')))
  const dataPathLow = dataPath.toLowerCase()
  const dataReal = realPathOf(dataPath)
  const dataRealLow =
    dataReal === null ? null : localizeLocalShare(stripTrailingDotsAndSpaces(dataReal)).toLowerCase()
  const isCredPath = (target: string): boolean => {
    const norm = localizeLocalShare(stripTrailingDotsAndSpaces(resolve(target)))
    const name = basename(norm).toLowerCase()
    if (name !== 'secrets.json' && !name.startsWith('secrets.json.')) return false
    const dir = dirname(norm).toLowerCase()
    return dir === dataPathLow || (dataRealLow !== null && dir === dataRealLow)
  }
  if (isCredPath(abs)) return true
  const candidate = localizeLocalShare(stripTrailingDotsAndSpaces(resolve(abs)))
  const real = realPathOf(candidate)
  return real !== null && isCredPath(real)
}
