import type { Stats } from 'ssh2'
import { existsSync, lstatSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative } from 'node:path'
import type { RemoteFile } from '@shared/types'
import { safeRelativeSegments } from '../shellFs/pathSafety'

/** 半成品临时文件路径：<文件名>.part（同目录，保证 rename 是原子同卷移动） */
export function partPathOf(target: string): string {
  return `${target}.part`
}

/** 单文件下载的原始落点只能是本次下载目录的直接子文件。 */
export function resumeFileName(dir: string, path: string): string {
  if (typeof path !== 'string' || !isAbsolute(path) || path.split(/[\\/]/).includes('..')) {
    throw new Error('续传路径无效')
  }
  const name = basename(path)
  if (relative(dir, dirname(path)) !== '' || !name || safeRelativeSegments(name)[0] !== name) {
    throw new Error('续传目标必须是下载目录内的文件')
  }
  return name
}

/**
 * 同名文件自动加序号，绝不覆盖已有文件。
 *
 * 与 ipc/zmodem.ts 的 uniquePath 保持同一套规则（`名字 (1).ext`）——
 * 两条下载路径行为必须一致：ZMODEM 接收早就做了重名保护，
 * 而 SFTP 下载此前是 `fs.open(localPath, 'w')` 直接截断，
 * 用户把远端 config.bak 拖到本地同名目录，本地原文件当场没了。
 */
export function uniqueLocalPath(
  dir: string,
  name: string,
  /**
   * 本批次或全局在途已分配的路径（可选）。
   * 只靠 existsSync 判断是不够的：批量下载时文件还没落盘，同一批或跨批次的
   * 同名远端文件会算出同一个候选路径，并发 `fs.open` 互相截断。
   * 这里每次按当前 allocated 实时生成折叠视图，避免长生命周期 Set 删除条目后
   * 与旁路 WeakMap 缓存永久失步。
   */
  allocated?: Set<string>,
  resume = false
): string {
  // 在途集合由队列按真实路径释放，每次重新折叠以同步已结束的任务。
  const reserved = new Set<string>()
  for (const path of allocated ?? []) reserve(reserved, path)
  const target = allocate(dir, name, reserved, resume)
  allocated?.add(target)
  return target
}

function reserve(reserved: Set<string>, path: string): void {
  reserved.add(path.toLowerCase())
  reserved.add(partPathOf(path).toLowerCase())
}

function allocate(dir: string, name: string, reserved: Set<string>, resume = false): string {
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length) || 'download'
  for (let i = 0; ; i += 1) {
    const target = join(dir, i === 0 ? name : `${stem} (${i})${ext}`)
    const part = partPathOf(target)
    if (reserved.has(target.toLowerCase()) || reserved.has(part.toLowerCase())) continue
    if (existsSync(target)) continue
    // 只有原候选名可复用断点，避让得到的编号可能属于另一次下载。
    if (resume && i === 0) {
      const partial = lstatSync(part, { throwIfNoEntry: false })
      if (partial && (!partial.isFile() || partial.nlink !== 1)) continue
    } else if (existsSync(part)) continue
    reserve(reserved, target)
    return target
  }
}

/** 按原始 POSIX 目录前缀记住分配结果，子文件始终复用自己父目录的实际落点。 */
export function createDownloadAllocator(root: string): (relative: string) => string {
  const reserved = new Set<string>()
  const targets = new Map<string, string>()
  return (relative) => {
    let parent = root
    let prefix = ''
    for (const segment of relative.split('/')) {
      prefix += '/' + segment
      let target = targets.get(prefix)
      if (!target) {
        // POSIX 文件名中的反斜杠属于该文件名，不能变成本地子目录。
        const name = safeRelativeSegments(segment).join('_') || '_'
        target = allocate(parent, name, reserved)
        targets.set(prefix, target)
      }
      parent = target
    }
    return parent
  }
}

/** 远端 POSIX 路径拼接 */
export function joinRemote(dir: string, name: string): string {
  if (dir === '/') return `/${name}`
  return `${dir.replace(/\/+$/, '')}/${name}`
}

export function remoteDirname(path: string): string {
  const i = path.lastIndexOf('/')
  if (i <= 0) return '/'
  return path.slice(0, i)
}

export function remoteBasename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1)
}

/**
 * 这条路径是不是远端根（'/'、'//'、'/.、/./' 都算）。
 *
 * 递归删除的唯一黑名单：ShellFS 侧的 assertSafeRemovePath 早就拒了根，
 * SFTP 侧没有，于是 `rm -rf /` 在 sftp 通道上是能真跑起来的。
 */
export function isRemoteRoot(path: string): boolean {
  return path.split('/').every((seg) => seg === '' || seg === '.')
}

/**
 * 目录上传是否需要在目标目录下再建一层同名目录。
 *
 * 右键远端 `/tmp` 上传本地同名目录 `...\tmp` 时，keepRoot=true 若机械拼接
 * 会变成 `/tmp/tmp/...`（把目标文件夹多包一层）。只有「目标目录尾段 ≠ 本地目录名」
 * 时才保留本地目录名；同名时直接落入该目标目录，既保留不同名目录不摊平的语义，
 * 也避免 `/tmp/tmp` 重复嵌套。
 */
export function shouldKeepUploadRoot(
  localPath: string,
  remoteDir: string,
  keepRoot: boolean
): boolean {
  if (!keepRoot) return false
  const localName = basename(localPath.replace(/[\\/]+$/, ''))
  if (!localName) return false
  const trimmedRemote = remoteDir.replace(/\/+$/, '')
  if (!trimmedRemote || trimmedRemote === '/') return true
  return localName !== remoteBasename(trimmedRemote)
}

/** 主进程侧的字节数文案（渲染层的那份在 lib/utils.ts，主进程用不到） */
export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i += 1
  }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

/**
 * 给 SFTP 请求套一个超时。
 *
 * 必须要有：链路悄悄断掉时 ssh2 的请求回调**永远不触发**，
 * 传输会静默卡死（进度条定格在某个百分比），比直接报错难排查得多。
 */
export function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label}：${ms / 1000}s 内无响应，判定链路中断`)),
      ms
    )
    timer.unref?.()
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        // 透传原错误（保持 isRetryable 匹配的消息原文），只把非 Error 包一层
        reject(e instanceof Error ? e : new Error(String(e)))
      }
    )
  })
}

export function formatMode(mode: number): string {
  const perm = (m: number): string =>
    `${m & 4 ? 'r' : '-'}${m & 2 ? 'w' : '-'}${m & 1 ? 'x' : '-'}`
  /*
   * 文件类型必须先把高位掩出来再**整体比较**：
   * 原来写成 mode & 0o120000 取的是「这几个掩码位有没有置上」，
   * 普通文件 0o100644 与 0o120000 有共同位，于是所有普通文件都显示成 lrwxrwxrwx。
   */
  const fmt = mode & 0o170000
  const type =
    fmt === 0o040000 ? 'd'
    : fmt === 0o120000 ? 'l'
    : fmt === 0o140000 ? 's'
    : fmt === 0o060000 ? 'b'
    : fmt === 0o020000 ? 'c'
    : fmt === 0o010000 ? 'p'
    : '-'
  return type + perm((mode >> 6) & 7) + perm((mode >> 3) & 7) + perm(mode & 7)
}

/** readdir 原始结果 → 渲染层用的 RemoteFile[]（目录在前，再按名称排序） */
export function toRemoteFiles(
  dir: string,
  entries: Array<{ filename: string; attrs: Stats }>
): RemoteFile[] {
  const files: RemoteFile[] = entries.map((e) => {
    const attrs = e.attrs
    const isDir = attrs.isDirectory()
    const isLink = attrs.isSymbolicLink()
    return {
      name: e.filename,
      path: joinRemote(dir, e.filename),
      type: isDir ? 'directory' : isLink ? 'symlink' : 'file',
      size: attrs.size ?? 0,
      mode: attrs.mode ?? 0,
      modeStr: formatMode(attrs.mode ?? 0),
      uid: attrs.uid ?? 0,
      gid: attrs.gid ?? 0,
      mtime: (attrs.mtime ?? 0) * 1000,
      isLink
    }
  })
  files.sort((a, b) => {
    const aDir = a.type === 'directory'
    const bDir = b.type === 'directory'
    if (aDir !== bDir) return aDir ? -1 : 1
    return a.name.localeCompare(b.name, 'zh-CN')
  })
  return files
}
