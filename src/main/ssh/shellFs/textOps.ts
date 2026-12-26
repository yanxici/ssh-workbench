import type { Client } from 'ssh2'
import type { RemoteText } from '@shared/types'
import { checkSize } from '../fileIntegrity'
import { execChannel, SMALL_OP_TIMEOUT_MS, TRANSFER_TIMEOUT_MS } from './channelExec'
import { commitShellFile, shellSize } from './fileCommit'
import { shQuote } from './pathSafety'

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

/** 保留原文件的权限和链接，正文失败时由独立备份回滚；preserveBackup=true 时覆盖成功后保留备份副本。 */
export async function shellWriteText(
  client: Client,
  path: string,
  content: Buffer,
  options?: { preserveBackup?: boolean }
): Promise<void> {
  await commitShellFile(
    client,
    path,
    async () => {
      const result = await execChannel(client, 'cat > ' + shQuote(path), {
        timeoutMs: TRANSFER_TIMEOUT_MS,
        onStdin: (h) => {
          // write 返回 false 也已经接收了整块数据，等待 drain 后只需结束输入。
          if (!content.length || h.write(content)) h.end()
          else void h.waitDrain().then(h.end, h.close)
        }
      })
      if (result.code !== 0) {
        throw new Error('写入远端文件失败：' + (result.stderr || 'exit ' + String(result.code)))
      }
      checkSize(await shellSize(client, path), content.length)
    },
    undefined,
    options
  )
}
