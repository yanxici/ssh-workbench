import { randomUUID } from 'node:crypto'
import type { OpenMode, SFTPWrapper, Stats } from 'ssh2'
import {
  CHUNK_SIZE,
  CHUNK_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  EDIT_READ_CONCURRENCY,
  EDIT_READ_SEGMENT,
  EDIT_WRITE_TIMEOUT_MS,
  META_TIMEOUT_MS
} from './constants'
import { isMissingEntry, isRetryable } from './errors'
import { partPathOf, sleep, withTimeout } from './pathHelpers'

/*
 * 元数据原语全部必须带超时。
 *
 * 理由和 pReaddir 完全相同：链路悄悄断掉时 ssh2 的回调永远不会触发，
 * 而这些原语是 removeRecursive / 目录传输 / 文本编辑的唯一入口 ——
 * 少一个超时，就有一条路径会「不报错也不结束」，用户只能重开面板。
 * 文案里刻意带「链路中断」：isRetryable 认这个词，超时才能走重连续传。
 */
export function pStat(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return withTimeout(
    new Promise<Stats>((resolve, reject) => {
      sftp.stat(path, (err, stats) => (err ? reject(err) : resolve(stats)))
    }),
    META_TIMEOUT_MS,
    '读取文件属性'
  )
}

export async function statIfPresent(sftp: SFTPWrapper, path: string): Promise<Stats | null> {
  try {
    return await pStat(sftp, path)
  } catch (error) {
    if (!isRetryable(error) && isMissingEntry(error)) return null
    throw error
  }
}

/*
 * lstat 与 stat 的分工，是「删除」这条路径唯一的安全边界。
 *
 * stat 跟随符号链接：用户删一个指向 /var/www 的链接，拿到的是目标的 properties，
 * isDirectory() 为真 → 递归进去把目标目录整个清空。删链接变成了删目标站。
 * lstat 看的是链接本身（isSymbolicLink() 为真），此时只 unlink 链接本身。
 */
export function pLstat(sftp: SFTPWrapper, path: string): Promise<Stats> {
  return withTimeout(
    new Promise<Stats>((resolve, reject) => {
      sftp.lstat(path, (err, stats) => (err ? reject(err) : resolve(stats)))
    }),
    META_TIMEOUT_MS,
    '读取文件属性（不跟随链接）'
  )
}

/*
 * readdir 必须带超时。
 *
 * 链路悄悄断掉时 ssh2 的回调永远不会触发 —— 渲染层就一直在 loading，
 * 刷新按钮被 disabled 锁死，用户看到的就是「很慢、按钮按不下去」，
 * 除了重开面板没有任何恢复路径。这里是所有列目录的唯一入口，
 * 套一层超时后失败会走正常报错路径，界面能自己爬起来。
 */
export function pReaddir(
  sftp: SFTPWrapper,
  path: string
): Promise<Array<{ filename: string; attrs: Stats }>> {
  return withTimeout(
    new Promise<Array<{ filename: string; attrs: Stats }>>((resolve, reject) => {
      sftp.readdir(path, (err, list) => (err ? reject(err) : resolve(list)))
    }),
    META_TIMEOUT_MS,
    '读取目录'
  )
}

export function pUnlink(sftp: SFTPWrapper, path: string, isDir: boolean): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      const cb = (err: Error | undefined | null): void => (err ? reject(err) : resolve())
      if (isDir) sftp.rmdir(path, cb)
      else sftp.unlink(path, cb)
    }),
    META_TIMEOUT_MS,
    '删除远端条目'
  )
}

export function pRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      sftp.rename(from, to, (err) => (err ? reject(err) : resolve()))
    }),
    META_TIMEOUT_MS,
    '重命名远端文件'
  )
}

export function pOpen(sftp: SFTPWrapper, path: string, mode: OpenMode): Promise<Buffer> {
  return withTimeout(
    new Promise<Buffer>((resolve, reject) => {
      sftp.open(path, mode, (err, handle) => (err ? reject(err) : resolve(handle)))
    }),
    META_TIMEOUT_MS,
    '打开远端文件'
  )
}

/*
 * mkdir / chmod / realpath / readFile / writeFile 也必须带超时。
 *
 * 旧实现里这几处是裸回调，链路静默断开时回调永不触发：IPC 永不返回、
 * 传输并发位永不归还，最后整个文件面板和队列一起僵住。文案统一带
 * 「链路中断」——isRetryable 认这个词，超时才能走重连而不是直接报错。
 */
export function pMkdir(sftp: SFTPWrapper, path: string): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      sftp.mkdir(path, (err) => (err ? reject(err) : resolve()))
    }),
    META_TIMEOUT_MS,
    '创建远端目录'
  )
}

export function pChmod(sftp: SFTPWrapper, path: string, mode: number): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      sftp.chmod(path, mode, (err) => (err ? reject(err) : resolve()))
    }),
    META_TIMEOUT_MS,
    '修改远端权限'
  )
}

export function pRealpath(sftp: SFTPWrapper, path: string): Promise<string> {
  return withTimeout(
    new Promise<string>((resolve, reject) => {
      sftp.realpath(path, (err, abs) => (err ? reject(err) : resolve(abs)))
    }),
    META_TIMEOUT_MS,
    '解析远端真实路径'
  )
}

export function pReadFile(sftp: SFTPWrapper, path: string): Promise<Buffer> {
  return withTimeout(
    new Promise<Buffer>((resolve, reject) => {
      sftp.readFile(path, (err, data) => (err ? reject(err) : resolve(data)))
    }),
    EDIT_WRITE_TIMEOUT_MS,
    '读取远端文件'
  )
}

/**
 * 关闭远端句柄。
 *
 * 必须带超时兜底：链路断掉之后 ssh2 的请求回调永远不会触发（实测 8s+ 无回调），
 * 而这条路径遍布 catch / finally。挂在这里的后果是「断线后传输彻底停住，不报错
 * 也不续传」—— 用户看到的是进度条定格，比直接失败更难理解。
 * 仅供只读句柄或已有主错误的清理使用。
 */
export function pClose(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  return Promise.race([
    new Promise<void>((resolve) => {
      sftp.close(handle, () => resolve())
    }),
    sleep(CLOSE_TIMEOUT_MS)
  ]).catch(() => undefined)
}

// 写句柄关闭时服务器才可能报告落盘失败，提交前必须确认成功。
export function finishRemoteWrite(sftp: SFTPWrapper, handle: Buffer): Promise<void> {
  return withTimeout(
    new Promise<void>((resolve, reject) => {
      sftp.close(handle, (error) => (error ? reject(error) : resolve()))
    }),
    META_TIMEOUT_MS,
    '关闭远端写入文件'
  )
}

export function pFstat(sftp: SFTPWrapper, handle: Buffer): Promise<Stats> {
  return withTimeout(
    new Promise<Stats>((resolve, reject) => {
      sftp.fstat(handle, (err, stats) => (err ? reject(err) : resolve(stats)))
    }),
    META_TIMEOUT_MS,
    '读取远端文件属性'
  )
}

export function pRead(
  sftp: SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number
): Promise<number> {
  return new Promise((resolve, reject) => {
    sftp.read(handle, buffer, offset, length, position, (err, bytesRead) => {
      if (err) reject(err)
      else resolve(bytesRead)
    })
  })
}

export function pWrite(
  sftp: SFTPWrapper,
  handle: Buffer,
  buffer: Buffer,
  offset: number,
  length: number,
  position: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.write(handle, buffer, offset, length, position, (err) =>
      err ? reject(err) : resolve()
    )
  })
}

/**
 * 读完远端一段数据，直到读满 len 或确实到 EOF。
 *
 * 为什么不能只调一次 read：CHUNK_SIZE 是 256 KB，而 OpenSSH sftp-server 的
 * 单包上限通常只有 64 KB（Dropbear / Go pkg/sftp / 老设备为 32 KB 或 16 KB）。
 * 服务端返回短读（bytesRead < len）是常态，不是 EOF。旧实现把短读当整块写完，
 * 再把下一块的偏移直接推到 pos + 256 KB —— 中间那段从没写过的字节在 .part
 * 里就是一片零洞，而文件大小照样正确：用户拿到的是「大小对、内容坏」。
 *
 * @returns 实际读到的字节（长度 < len 才表示真的到 EOF）
 */
export async function readRemoteRange(
  sftp: SFTPWrapper,
  handle: Buffer,
  length: number,
  position: number
): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length)
  let filled = 0
  while (filled < length) {
    const got = await withTimeout(
      pRead(sftp, handle, buf, filled, length - filled, position + filled),
      CHUNK_TIMEOUT_MS,
      '下载分块'
    )
    if (got <= 0) break
    filled += got
  }
  return buf.subarray(0, filled)
}

/**
 * 与 readRemoteRange 相同的语义，但把 64 KB 分片并行发出。
 *
 * 只给编辑器首屏/后续块用，不动下载链路：下载侧已经有 CHUNK_INFLIGHT 的
 * 外层并发，再叠一层会把老设备的请求队列打爆。这里每个分片仍然自己循环
 * 补读短包，所以 32 KB/16 KB 的 sftp-server 也不会读出零洞。
 */
export async function readRemoteRangePipelined(
  sftp: SFTPWrapper,
  handle: Buffer,
  length: number,
  position: number,
  shouldStop?: () => boolean
): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0)
  const buf = Buffer.allocUnsafe(length)
  const segmentCount = Math.ceil(length / EDIT_READ_SEGMENT)
  const segmentGot = new Array<number>(segmentCount).fill(-1)
  let next = 0
  let stopped = false

  const worker = async (): Promise<void> => {
    while (!stopped) {
      if (shouldStop?.()) {
        stopped = true
        return
      }
      const index = next
      next += 1
      if (index >= segmentCount) return
      const start = index * EDIT_READ_SEGMENT
      const want = Math.min(EDIT_READ_SEGMENT, length - start)
      let got = 0
      while (got < want) {
        if (shouldStop?.()) {
          stopped = true
          return
        }
        const n = await withTimeout(
          pRead(sftp, handle, buf, start + got, want - got, position + start + got),
          CHUNK_TIMEOUT_MS,
          '下载分块'
        )
        if (n <= 0) {
          stopped = true
          break
        }
        got += n
      }
      segmentGot[index] = got
      if (got < want) stopped = true
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(EDIT_READ_CONCURRENCY, segmentCount) }, () => worker())
  )

  /*
   * 并行完成顺序不可控，但分片起点是连续的。只统计从头开始完整/半完整
   * 且连续的部分；一旦遇到未执行的分片（-1）就说明有分片先撞到 EOF。
   */
  let total = 0
  for (let i = 0; i < segmentCount; i += 1) {
    const got = segmentGot[i]
    if (got < 0) break
    total += got
    const want = Math.min(EDIT_READ_SEGMENT, length - i * EDIT_READ_SEGMENT)
    if (got < want) break
  }
  return buf.subarray(0, total)
}

/**
 * 分块写远端文件（保留打开时的句柄语义）。
 *
 * 为什么要分块：writeFile 是「整份 Buffer 交给 ssh2，由它自己切包并发发出去」，
 * 一次性 32 MB 意味着同时在途几十个 SFTP WRITE 包 —— 老设备（Dropbear、
 * Go pkg/sftp、BusyBox）的接收窗口很小，多出来的包只能排在通道里，内存翻倍
 * 并且超时判定只会落到最外层那一个 180 秒上，失败信息里看不出卡在哪一块。
 * 这里改成串行 256 KB（与下载侧 CHUNK_SIZE 同源），每块单独带超时，
 * 中断点能定位到具体 offset。
 *
 * 顺序 await 而不是并发：SFTP 协议对同一 handle 的并发写不保证顺序，
 * 乱序会直接写坏内容。分块的价值在限制在途量与错误定位，不在提高吞吐。
 */
export async function writeRemoteInPlace(
  sftp: SFTPWrapper,
  path: string,
  data: Buffer
): Promise<void> {
  const handle = await pOpen(sftp, path, 'w')
  try {
    for (let pos = 0; pos < data.length; pos += CHUNK_SIZE) {
      const len = Math.min(CHUNK_SIZE, data.length - pos)
      await withTimeout(pWrite(sftp, handle, data, pos, len, pos), CHUNK_TIMEOUT_MS, '写入远端文件')
    }
  } catch (error) {
    await pClose(sftp, handle)
    throw error
  }
  await finishRemoteWrite(sftp, handle)
}

/** 新文件先暂存，服务器确认关闭成功后才发布正式文件。 */
export async function writeRemoteChunked(
  sftp: SFTPWrapper,
  path: string,
  data: Buffer
): Promise<void> {
  const part = partPathOf(`${path}.${randomUUID()}`)
  try {
    await writeRemoteInPlace(sftp, part, data)
    await pRename(sftp, part, path)
  } catch (error) {
    await pUnlink(sftp, part, false).catch(() => undefined)
    throw error
  }
}
