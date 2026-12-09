import type { Client } from 'ssh2'
import type { RemoteText } from '@shared/types'
import {
  cleanupQuiet,
  execChannel,
  SMALL_OP_TIMEOUT_MS,
  TRANSFER_TIMEOUT_MS
} from './channelExec'
import { shQuote } from './pathSafety'

const REMOTE_EXISTS_TIMEOUT_MS = 10_000

async function remoteExists(client: Client, path: string): Promise<boolean> {
  const r = await execChannel(client, '[ -e ' + shQuote(path) + ' ]', {
    timeoutMs: REMOTE_EXISTS_TIMEOUT_MS
  })
  return r.code === 0
}

/**
 * 读远端文本：先取大小、再拉原始字节、最后交给调用方判定编码。
 *
 * 超过 maxBytes 或含 NUL 字节时直接拒绝 —— 远程编辑器不该尝试打开二进制或超大文件。
 */
export async function shellReadText(
  client: Client,
  path: string,
  detectEncoding: (buf: Buffer) => RemoteText,
  maxBytes: number,
  timeoutMs = TRANSFER_TIMEOUT_MS
): Promise<RemoteText> {
  const sizeRes = await execChannel(client, 'wc -c < ' + shQuote(path), {
    timeoutMs: SMALL_OP_TIMEOUT_MS
  })
  if (sizeRes.code !== 0) {
    throw new Error('读取远端文件失败：' + (sizeRes.stderr || 'exit ' + String(sizeRes.code)))
  }
  const size = Number(sizeRes.stdout.toString('utf8').trim())
  const limit = Math.max(0, Math.floor(maxBytes))
  if (Number.isFinite(size) && size > limit) {
    throw new Error('文件过大（' + String(size) + ' 字节），超过上限 ' + String(limit) + ' 字节')
  }

  const readRes = await execChannel(client, 'cat -- ' + shQuote(path), {
    timeoutMs,
    // 默认可执行输出上限是 8 MB；大文本读取必须显式放到与编辑器上限一致
    maxStdout: limit + 1
  })
  if (readRes.code !== 0) {
    throw new Error('读取远端文件失败：' + (readRes.stderr || 'exit ' + String(readRes.code)))
  }
  const buf = readRes.stdout
  /*
   * 带 BOM 的 UTF-16 文本每个 ASCII 字符后面都跟一个 0x00，按「含 NUL 就是二进制」
   * 一刀切会把它们全部拒之门外。BOM 已经把这种情况标死了，先认 BOM 再判 NUL。
   */
  const hasBom =
    buf.length >= 2 &&
    ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))
  if (!hasBom && buf.includes(0)) {
    throw new Error('文件看起来是二进制数据，已按文本方式打开时中止')
  }
  // 附带实际字节数：GBK/UTF-16 解码后字符数会变，调用方需要原始字节来对齐远端文件大小
  return { ...detectEncoding(buf), bytes: buf.length }
}

/**
 * 按字节窗口读取远端文件（shell 通道）。
 *
 * 必须返回原始 Buffer 再交给 detectTextEncoding：execCollect 会把 stdout 先按
 * utf8 转成字符串，GBK / UTF-16 文件在解码前就丢了字节，重读大日志会整段乱码。
 * 这里改走 execChannel 保留原始字节，与 shellReadText 的编码判定保持一致。
 */
export async function shellReadRange(
  client: Client,
  path: string,
  offset: number,
  length: number,
  timeoutMs = TRANSFER_TIMEOUT_MS
): Promise<Buffer> {
  const start = Math.max(0, Math.floor(offset))
  const want = Math.max(0, Math.floor(length))
  if (want === 0) return Buffer.alloc(0)
  const command = `tail -c +${start + 1} ${shQuote(path)} | head -c ${want}`
  const res = await execChannel(client, command, {
    timeoutMs,
    maxStdout: want + 4096
  })
  if (res.code !== 0) {
    throw new Error(res.stderr || '读取大日志失败')
  }
  return res.stdout
}

/**
 * 写远端文本：存在则先备份，写入失败用备份回滚。
 *
 * 备份命令必须发生在写入命令之前（cp -f 失败就不许再 cat >），
 * 否则设备掉电 / 磁盘满时会把配置文件写成半截。
 */
export async function shellWriteText(client: Client, path: string, content: Buffer): Promise<void> {
  const exists = await remoteExists(client, path)
  const bak = path + '.swb-bak'

  if (exists) {
    const r = await execChannel(client, 'cp -f -- ' + shQuote(path) + ' ' + shQuote(bak), {
      timeoutMs: SMALL_OP_TIMEOUT_MS
    })
    if (r.code !== 0) {
      throw new Error('备份远端文件失败：' + (r.stderr || 'exit ' + String(r.code)))
    }
  }

  const writeRes = await execChannel(client, 'cat > ' + shQuote(path), {
    timeoutMs: TRANSFER_TIMEOUT_MS,
    onStdin: (h) => {
      /*
       * 必须处理 write 的返回值。
       *
       * onStdin 是同步回调，拿不到 await；但把「写满就 end」交给通道缓冲，
       * 32 MB 内容会在 ssh2 内部排成一条长队 —— 对端 cat 还没读完，
       * 内存里的待发字节却已经全部堆起来了。这里在返回 false 时挂 drain 回调，
       * 攒到通道真的消化完再 end，与上面 feed() 的写法一致。
       */
      const pump = (): void => {
        try {
          if (content.length === 0) {
            h.end()
            return
          }
          if (h.write(content)) {
            h.end()
            return
          }
          void h.waitDrain().then(pump, pump)
        } catch {
          /* 写失败交给 close 出来的退出码判定 */
        }
      }
      pump()
    }
  })

  if (writeRes.code !== 0) {
    if (exists) {
      await cleanupQuiet(client, 'cat ' + shQuote(bak) + ' > ' + shQuote(path))
      /*
       * 回滚成功就把备份删掉：path 已经恢复成原内容，
       * 再留一份同尺寸的 .swb-bak 只是让远端磁盘长期多一份看不见的副本。
       */
      await cleanupQuiet(client, 'rm -f -- ' + shQuote(bak))
    }
    throw new Error('写入远端文件失败：' + (writeRes.stderr || 'exit ' + String(writeRes.code)))
  }

  if (exists) {
    await cleanupQuiet(client, 'rm -f -- ' + shQuote(bak))
  }
}
