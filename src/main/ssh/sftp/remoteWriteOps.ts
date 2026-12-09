import type { TextEncoding } from '@shared/types'
import { encodeText } from '../../native'
import { shellWriteText } from '../shellFs'
import { pReadFile, pStat, pUnlink, writeRemoteChunked } from './sftpPrimitives'
import type { SftpBackendContext } from './types'

/**
 * 保存远程文本：原文件先备份为 <path>.bak，再原地截断写入。
 *
 * 刻意不用「先 rename 成 .bak 再写新文件」：避免破坏符号链接、权限、owner 和
 * SELinux 标签。原地 open('w') 写只改内容，失败时从 .bak 回滚，成功后删除 .bak。
 */
export async function writeRemoteText(
  ctx: SftpBackendContext,
  sessionId: string,
  path: string,
  content: string,
  encoding: TextEncoding = 'utf-8'
): Promise<void> {
  if ((await ctx.resolveBackend(sessionId)) === 'shell') {
    await shellWriteText(await ctx.shellClient(sessionId), path, encodeText(content, encoding))
    return
  }
  const sftp = await ctx.getSftp(sessionId)

  let backedUp = false
  const bak = `${path}.bak`
  const existed = await pStat(sftp, path).then(
    () => true,
    () => false
  )
  let original: Buffer | null = null
  if (existed) {
    original = await pReadFile(sftp, path).catch((err: unknown) => {
      throw new Error(`读取原文件失败：${err instanceof Error ? err.message : String(err)}`)
    })
    try {
      await pUnlink(sftp, bak, false)
    } catch {
      /* 旧备份不存在，正常 */
    }
    try {
      await writeRemoteChunked(sftp, bak, original)
      backedUp = true
    } catch (err) {
      throw new Error(
        `无法备份原文件（${err instanceof Error ? err.message : String(err)}），已中止写入以免丢失内容`
      )
    }
  }

  const buf = encodeText(content, encoding)
  try {
    await writeRemoteChunked(sftp, path, buf)
  } catch (err) {
    if (backedUp && original) {
      const restore = original
      await writeRemoteChunked(sftp, path, restore).catch(() => undefined)
    }
    throw err
  }
  if (backedUp) await pUnlink(sftp, bak, false).catch(() => undefined)
}
