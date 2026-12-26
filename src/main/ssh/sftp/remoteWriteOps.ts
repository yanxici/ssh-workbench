import type { RemoteWriteOptions, TextEncoding } from '@shared/types'
import { encodeText } from '../../native'
import { backupPath, checkSize, withFileBackup } from '../fileIntegrity'
import { shellWriteText } from '../shellFs'
import { pReadFile, statIfPresent, writeRemoteChunked, writeRemoteInPlace } from './sftpPrimitives'
import { silentUnlinkRemote } from './transferHelpers'
import type { SftpBackendContext } from './types'

/** 原地写入以保留权限、属主和符号链接，失败时按原始字节恢复；preserveBackup=true 时保留远端备份副本。 */
export async function writeRemoteText(
  ctx: SftpBackendContext,
  sessionId: string,
  path: string,
  content: string,
  encoding: TextEncoding = 'utf-8',
  options?: RemoteWriteOptions
): Promise<void> {
  if ((await ctx.resolveBackend(sessionId)) === 'shell') {
    await shellWriteText(
      await ctx.shellClient(sessionId),
      path,
      encodeText(content, encoding),
      options
    )
    return
  }
  const sftp = await ctx.getSftp(sessionId)

  const buf = encodeText(content, encoding)
  const existing = await statIfPresent(sftp, path)
  if (!existing) return writeRemoteChunked(sftp, path, buf)
  const original = await pReadFile(sftp, path)
  checkSize(original.length, existing.size)
  const backup = backupPath(path)
  const keepBackup = options?.preserveBackup === true
  await withFileBackup(
    backup,
    () => writeRemoteChunked(sftp, backup, original),
    () => writeRemoteInPlace(sftp, path, buf),
    () => writeRemoteInPlace(sftp, path, original),
    () => (keepBackup ? Promise.resolve() : silentUnlinkRemote(sftp, backup))
  )
}
