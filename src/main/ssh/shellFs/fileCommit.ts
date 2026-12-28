import type { Client } from 'ssh2'
import { backupPath, withFileBackup } from '../fileIntegrity'
import { cleanupQuiet, execChannel, runOrThrow, SMALL_OP_TIMEOUT_MS } from './channelExec'
import { shQuote } from './pathSafety'

export async function shellSize(client: Client, path: string): Promise<number> {
  const result = await runOrThrow(client, 'wc -c < ' + shQuote(path), SMALL_OP_TIMEOUT_MS, '读取远端文件大小')
  const text = result.stdout.toString('utf8').trim()
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    throw new Error('无法确认远端文件大小')
  }
  return Number(text)
}

export async function commitShellFile(
  client: Client,
  target: string,
  source: string | (() => Promise<void>),
  guard?: (rename: () => Promise<void>) => Promise<void>,
  options?: { preserveBackup?: boolean }
): Promise<void> {
  const path = shQuote(target)
  const probe = await execChannel(client, `[ -e ${path} ] && { [ ! -d ${path} ] || exit 2; }`, { timeoutMs: SMALL_OP_TIMEOUT_MS })
  if (probe.code !== 0 && probe.code !== 1) throw new Error('检查远端文件失败：' + probe.stderr)
  const run = async (command: string): Promise<void> => {
    await runOrThrow(client, command, SMALL_OP_TIMEOUT_MS, '提交远端文件')
  }
  const upload = typeof source === 'string'
  const write = upload ? () => run(`mv -f -- ${shQuote(source)} ${path}`) : source
  const guarded = (action: () => Promise<void>): Promise<void> => (guard ? guard(action) : action())
  if (probe.code === 1) return guarded(write)
  const backup = backupPath(target)
  const quoted = shQuote(backup)
  const keepBackup = options?.preserveBackup === true
  await guarded(() =>
    withFileBackup(
      backup,
      // 先 cp 再原子 mv 覆盖，避免上传替换期间出现目标文件短暂消失的窗口；
      // 同一目录下 rename 失败时原件仍在，仅在缺失时才执行 mv 恢复，避免 rename 被拒时残留临时备份。
      () => run(`cp -f -- ${path} ${quoted}`),
      write,
      () =>
        upload
          ? run(`[ -e ${path} ] || mv -f -- ${quoted} ${path}`)
          : run(`cat ${quoted} > ${path}`),
      () => (keepBackup ? Promise.resolve() : cleanupQuiet(client, `rm -f -- ${quoted}`))
    )
  )
}
