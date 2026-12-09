import { app } from 'electron'
import { promises as fs } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'

/**
 * 损坏隔离的回调登记表。
 *
 * 刻意做成登记表而不是直接 import errorLog：errorLog 自己就用 JsonStore 落盘，
 * 静态反向依赖会形成模块环（jsonStore → errorLog → jsonStore），ESM 下
 * errorLog 顶层 `new JsonStore()` 会在 JsonStore 尚未初始化时执行，直接 TDZ 崩。
 * 由 errorLog 侧单向上报即可：它在启动时被 ipc/handle.ts 引入，一定先注册。
 */
export type StoreCorruptNotifier = (info: { file: string; backup: string }) => void
const corruptNotifiers: StoreCorruptNotifier[] = []

export function onStoreCorrupt(fn: StoreCorruptNotifier): void {
  corruptNotifiers.push(fn)
}

export function notifyCorrupt(file: string, backup: string): void {
  for (const fn of corruptNotifiers) {
    try {
      fn({ file, backup })
    } catch {
      /* 提示自身失败不能影响隔离结果 */
    }
  }
}

/**
 * 临时文件名观察口（**仅供回归脚本**）。
 *
 * 临时名从固定的 `${file}.tmp` 改成 pid+随机串之后，verify-jsonstore-race
 * 再也没法靠「先把 xxx.tmp 占成目录」制造写入失败 —— 它占的路径根本不会被用到，
 * 于是 R8 那组「写失败后缓存不投毒、磁盘仍是旧值」的用例静默变成假绿。
 * 这里留一个只读观察口：回调在临时名算好、writeFile 之前同步触发，
 * 脚本可以在里面 mkdir 同名目录来稳定复现 EISDIR。生产路径上没有订阅者，零开销。
 */
const tmpNameObservers: ((tmp: string) => void)[] = []

export function observeTmpName(fn: (tmp: string) => void): void {
  tmpNameObservers.push(fn)
}

/**
 * 把当前文件改名成 .corrupt-<ts>，返回备份路径；失败返回 null。
 *
 * 旧实现是 `await fs.rename(...).catch(() => {})` 之后无条件 `isolated = true`：
 * 重命名失败（文件被占用、目录只读、路径过长）时仍当成已隔离，接着把 cache
 * 刷成 fallback()。结果是内存里是空数据、磁盘上还是那份坏文件，下次启动
 * 再走一遍同样的路。现在如实返回，调用方只在真的改名成功后才改成空缓存。
 */
export async function renameCorruptFile(file: string): Promise<string | null> {
  const backup = `${file}.corrupt-${Date.now()}`
  try {
    await fs.rename(file, backup)
  } catch {
    return null
  }
  return backup
}

/** 文件指纹（mtime + size）；文件不存在返回 null */
export async function statFileSignature(file: string): Promise<string | null> {
  try {
    const st = await fs.stat(file)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return null
  }
}

/**
 * 把文件内容刷到磁盘。失败只记不抛：
 * 目标只在「执行 fsync」这一步失败时（tmpfs、部分网络盘不支持）不应该让整次
 * 写操作失败 —— rename 仍然是原子的，数据也仍在页缓存里，只是少了断电保护。
 */
export async function syncFile(file: string): Promise<void> {
  let fh: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    fh = await fs.open(file, 'r+')
    await fh.sync()
  } catch {
    /* 不支持 fsync 的卷照样把文件留在页缓存里，能撑到下次刷盘 */
  } finally {
    await fh?.close().catch(() => undefined)
  }
}

/**
 * rename 覆盖已有文件时，Windows 会因目标被短暂占用而抛 EPERM/EBUSY/EACCES，
 * 而 POSIX 下同样的操作是原子的、不会失败。
 * 旧实现不重试：一次失败就整次写入失败，且 cache 已被改成新值 ——
 * 内存与磁盘从此不一致，重启后刚改的东西全丢。
 */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  let lastErr: unknown = null
  for (let i = 0; i < 5; i += 1) {
    try {
      await fs.rename(from, to)
      return
    } catch (err) {
      lastErr = err
      const code = (err as NodeJS.ErrnoException).code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') break
      await new Promise((r) => setTimeout(r, 20 * (i + 1)))
    }
  }
  try {
    await fs.rm(from, { force: true })
  } catch {
    /* 临时文件清不掉不影响正式文件 */
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr))
}

/** 原子写盘：同目录唯一临时文件 → writeFile → fsync → renameWithRetry */
export async function atomicWriteJson<T>(file: string, value: T): Promise<void> {
  await fs.mkdir(dirname(file), { recursive: true })
  /*
   * 临时文件名带 pid + 随机串，不再用固定的 `${file}.tmp`。
   *
   * 固定名有两个现实麻烦：一是上次异常退出残留的 .tmp 会被下一次写入直接
   * 覆盖后再 rename，外部工具（杀毒、索引、同步盘）恰好锁住这个固定路径时
   * 每次写都失败；二是同一份文件被两处代码各自 new JsonStore 时（dataDir
   * 下这类重复构造很容易漏），两个实例共用一个 tmp，后写的把先写的截断，
   * 先 rename 的一方就把「别家的半截 JSON」搬成正式文件 —— 下次启动直接
   * 判定损坏隔离。唯一名让各写各的，谁 rename 谁算数。
   */
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  for (const fn of tmpNameObservers) {
    try {
      fn(tmp)
    } catch {
      /* 观察者出错不能影响真实写入 */
    }
  }
  try {
    await fs.writeFile(tmp, JSON.stringify(value, null, 2), 'utf-8')
    /*
     * rename 只保证「目录项指向新 inode」，不保证内容已经落盘。
     * 断电/蓝屏后可能出现「文件名对、内容是 0 字节」的 JSON —— 比丢失
     * 上次修改更糟：它会被当成损坏隔离，连旧数据一起没。
     * 显式 fsync 一次再 rename，代价是一次磁盘刷写（数据量只有几十 KB）。
     */
    await syncFile(tmp)
    await renameWithRetry(tmp, file)
  } catch (err) {
    // 半截临时文件不能留：目录里越堆越多，用户备份整个 data 目录时也会带上
    try {
      await fs.rm(tmp, { force: true })
    } catch {
      /* 清不掉不影响正式文件 */
    }
    throw err
  }
}

/** 数据根目录：%APPDATA%/ssh-workbench/data（随平台自动变化） */
export function dataDir(): string {
  return join(app.getPath('userData'), 'data')
}
