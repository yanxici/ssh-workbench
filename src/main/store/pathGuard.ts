import { isAbsolute, normalize } from 'node:path'
import {
  isAppCredentialFile,
  isForbiddenTarget,
  isUnc,
  realPathOf,
  stripExtendedPrefix,
  uncHasShare,
  type ForbiddenOptions,
  type ShapeOptions
} from './pathGuardHelpers'

/**
 * 渲染层传入的本地路径守卫。
 *
 * 为什么需要：`localDelete` / `localRename` 直接把渲染层传来的字符串喂给
 * `fs.rm(p, { recursive: true, force: true })`。渲染层一旦被 XSS 或恶意插件控制，
 * `local:delete` 就等价于任意路径的 rm -rf —— 主进程对参数零校验。
 * 同项目的 store/sessionLogs.ts 早就有 assertInside 白名单守卫，两套标准。
 *
 * **三条守卫按语义区分，不要混用**（混用造成的线上事故见 BUG_REVIEW_REPORT R-C1）：
 * - `assertSafeLocalPath`  破坏性（删除/重命名）：禁止根目录、homedir 本身、系统目录、UNC；
 * - `assertSafeWriteDir`   写入父目录（下载/保存落点）：允许 homedir、盘符根、UNC 共享，
 *   只拦系统核心目录与设备路径。下载落点不是破坏性操作，禁它等于「默认下载 100% 失败」；
 * - `assertSafeReadPath`   只读来源（上传/扫描/TFTP 固件）：规则同写入，另外拒绝应用凭据文件。
 *
 * 守卫能做什么、不能做什么：
 * - 能拦住「明显不该由 UI 发起的路径」：带 `..` 的穿越、系统关键目录、
 *   盘符根/用户主目录本身。这类请求在正常使用里永远不会出现，
 *   出现就说明调用方被污染或代码写错了。
 * - **不能**替代「用户确实想删这个文件」的判断：用户在文件管理器里选中
 *   D:\projects\foo 并确认删除是合法操作，守卫必须放行。
 *   所以这里做的是「形状校验 + 危险位置黑名单」，不是白名单沙箱。
 *
 * 不引入白名单的原因：这个文件管理器是通用的 —— 用户可以浏览任意盘符、
 * 任意目录。维护「允许的目录列表」既不现实也会立刻过期。
 * 真正的护栏是「渲染层无法伪造用户意图」+「危险路径硬拒绝」这两层。
 */

/**
 * 形状校验（不判危险位置）：剥设备前缀 → 拦 UNC → 必须绝对 → 拦 `..` → normalize。
 *
 * `..` 的检查必须在 normalize 之前：normalize 会把 `a/../b` 折叠成 `b`，
 * 看起来「合规」，但这类请求本身不该从 UI 发出，拦下来更容易发现调用方出了问题。
 */
function parseLocalPath(path: string, action: string, opts: ShapeOptions): string {
  if (typeof path !== 'string' || path.trim() === '') {
    throw new Error(`${action}：路径为空`)
  }
  const trimmed = path.trim()

  /*
   * 网络路径：破坏性操作一律拒绝（黑名单对 \\attacker\share\x 毫无意义），
   * 但下载落点 / 上传来源必须是允许的 —— 局域网 NAS 是正常用法。
   */
  if (!opts.allowUnc && isUnc(trimmed)) {
    throw new Error(`${action}：不支持对网络路径执行破坏性操作`)
  }

  // 必须在 normalize 之前剥前缀：normalize 会保留 \\?\ 前缀
  const raw = stripExtendedPrefix(trimmed, action)

  if (opts.allowUnc && isUnc(raw) && !uncHasShare(raw)) {
    throw new Error(`${action}：网络路径必须包含共享名 ${raw}`)
  }

  // 必须是绝对路径：相对路径的含义取决于主进程 cwd，与用户看到的目录无关
  if (!isAbsolute(raw)) {
    throw new Error(`${action}：只接受绝对路径`)
  }

  if (/(^|[\\/])\.\.([\\/]|$)/.test(raw)) {
    throw new Error(`${action}：路径包含 .. 穿越`)
  }

  return normalize(raw)
}

/**
 * 按真实路径再判一次：字面比较挡不住联接点/符号链接。
 *
 * 解析不出真实路径时**拒绝**（fail-closed）。旧实现是 `if (real && ...)`，
 * 也就是「问不清就放行」—— 只要让 realPathOf 返回 null（把盘符/UNC 共享
 * 做成不可达、或在 64 层上溯里塞满不存在的中转目录），所有按真实路径的
 * 二次判定就被整体跳过，只剩字面比较，联接点绕过又回来了。
 *
 * 代价：目标所在盘暂时离线时会报错而不是静默跳过。这是我们要的方向 ——
 * 盘不可达时后续的 mkdir/write 本来也会失败，早点给出可读原因更好。
 */
function assertNotRedirected(abs: string, action: string, opts: ForbiddenOptions): void {
  const real = realPathOf(abs)
  if (real === null) {
    /*
     * UNC 是唯一的例外：\\nas\share 能否解析取决于网络与凭据，守卫进程此刻探不到
     * 并不代表路径不安全 —— 而 fail-closed 会把「下载到 NAS」整条路禁掉，
     * 共享盘离线/未映射时连设置都存不进去。
     * 这不降低安全性：这一层防的是本机联接点/符号链接把 D:\link 指到
     * C:\Windows\System32，而 SMB 共享里的「重定向」由服务端解析，
     * 本机 realpath 即使成功也只是拿到 \\nas\share\... 的字面形态，判不出远端联接点。
     */
    if (isUnc(abs)) return
    throw new Error(`${action}：无法解析真实路径，已拒绝（${abs}）`)
  }
  if (real !== abs && isForbiddenTarget(real, opts)) {
    throw new Error(`${action}：拒绝操作系统关键位置 ${abs}`)
  }
}

/**
 * 校验一个「删除 / 重命名目标」路径。
 * @throws 路径形状不合法或落在禁止位置时抛错（消息面向用户，可直接展示）
 */
export function assertSafeLocalPath(path: string, action: string): string {
  const abs = parseLocalPath(path, action, { allowUnc: false })
  const opts: ForbiddenOptions = { allowHome: false, allowRoot: false }
  if (isForbiddenTarget(abs, opts)) {
    throw new Error(`${action}：拒绝操作系统关键位置 ${abs}`)
  }
  assertNotRedirected(abs, action, opts)
  return abs
}

/** 批量校验删除目标 */
export function assertSafeLocalPaths(paths: string[], action: string): string[] {
  if (!Array.isArray(paths)) throw new Error(`${action}：路径列表无效`)
  if (paths.length === 0) throw new Error(`${action}：没有选中任何文件`)
  return paths.map((p) => assertSafeLocalPath(p, action))
}

const WRITE_OPTS: ForbiddenOptions = { allowHome: true, allowRoot: true }

/**
 * 校验「写入父目录」（下载落点 / 保存目录）。
 *
 * 允许 homedir、非系统盘根目录（`D:\`）、U 盘根与 UNC 共享 —— 默认下载目录就是
 * homedir，禁掉它等于开箱即坏。仍然拦系统核心目录、设备路径与 `..` 穿越。
 */
export function assertSafeWriteDir(path: string, action: string): string {
  const abs = parseLocalPath(path, action, { allowUnc: true })
  if (isForbiddenTarget(abs, WRITE_OPTS)) {
    throw new Error(`${action}：拒绝操作系统关键位置 ${abs}`)
  }
  assertNotRedirected(abs, action, WRITE_OPTS)
  return abs
}

/**
 * 校验「只读来源路径」（上传文件、扫描目录、TFTP 固件）。
 *
 * 规则与 assertSafeWriteDir 相同（允许 homedir / 盘符根 / UNC），另外拒绝把应用
 * 凭据文件当作上传来源，避免 `SFTP_UPLOAD` 把 secrets.json 推到远端。
 */
export function assertSafeReadPath(path: string, action: string): string {
  const abs = parseLocalPath(path, action, { allowUnc: true })
  if (isForbiddenTarget(abs, WRITE_OPTS)) {
    throw new Error(`${action}：拒绝操作系统关键位置 ${abs}`)
  }
  /*
   * 字面路径与真实路径各查一次：`~/x/secrets.json` 直接读走是一路，
   * `~/link-to-secrets` 这种软链/联接点是另一路，只查 abs 会漏第二种。
   */
  const real = realPathOf(abs)
  if (isAppCredentialFile(abs) || (real !== null && isAppCredentialFile(real))) {
    throw new Error(`${action}：拒绝读取应用凭据文件`)
  }
  assertNotRedirected(abs, action, WRITE_OPTS)
  return abs
}

/** 批量校验只读来源 */
export function assertSafeReadPaths(paths: string[], action: string): string[] {
  if (!Array.isArray(paths)) throw new Error(`${action}：路径列表无效`)
  return paths.map((p) => assertSafeReadPath(p, action))
}

/**
 * 校验「新建」用的**文件名**（不是路径）。
 *
 * 为什么必须单独校验名字：`join(dir, name)` 会先把 `..` 折叠掉再交给
 * assertSafeLocalPath —— 那时 `..` 已经从字符串里消失了，路径级的守卫
 * 就看不见它。实测 `join('/home/u', '../../etc/evil')` → `\etc\evil`，
 * 看起来是个合法的绝对路径，位置校验也可能放行。
 * 所以名字的形状必须在 join **之前**验。
 */
export function assertSafeName(name: string, action: string): string {
  if (typeof name !== 'string') throw new Error(`${action}：名称无效`)
  const trimmed = name.trim()
  if (trimmed === '') throw new Error(`${action}：名称不能为空`)
  // 路径分隔符：新建文件夹/文件本来就不该接受，它意味着调用方在拼路径而不是给名字
  if (/[\\/]/.test(trimmed)) throw new Error(`${action}：名称不能包含路径分隔符`)
  // `..` / `.` 作为名字没有意义，且是穿越的原料
  if (trimmed === '.' || trimmed === '..') throw new Error(`${action}：名称无效`)
  // Windows 文件名保留字符（与资源管理器一致；跨平台也一并拒绝，避免同名文件在别的系统上出错）
  if (/[<>:"|?*]/.test(trimmed)) throw new Error(`${action}：名称包含非法字符 < > : " | ? *`)
  // Windows 保留设备名：即使在普通目录下也不该创建
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(trimmed)) {
    throw new Error(`${action}：${trimmed} 是系统保留名称`)
  }
  return trimmed
}

/**
 * 只校验形状、**不拦位置**的路径检查（供 localList 这类只读浏览用）。
 *
 * 为什么不能复用 assertSafeLocalPath：文件管理器必须能列 `C:\` 和 `/`，
 * 而 assertSafeLocalPath 明确拒绝盘符根。这里只拦「相对路径」与「带 .. 字面量」，
 * 位置合法性交给系统权限，不人为限制。
 */
export function assertBrowsableDir(dir: string): string {
  if (typeof dir !== 'string' || dir.trim() === '') throw new Error('浏览目录：路径为空')
  /*
   * 浏览也要剥设备前缀：`\\?\C:\Windows\System32` 与 `C:\Windows\System32`
   * 是同一个目录，不剥的话 localList 会把前者当成另一条路径绕过去。
   * 浏览不拦位置（文件管理器要能列盘符根），但设备路径不该出现在浏览里。
   */
  const raw = stripExtendedPrefix(dir.trim(), '浏览目录')
  if (!isAbsolute(raw)) throw new Error('浏览目录：只接受绝对路径')
  if (/(^|[\\/])\.\.([\\/]|$)/.test(raw)) throw new Error('浏览目录：路径包含 .. 穿越')
  return normalize(raw)
}
