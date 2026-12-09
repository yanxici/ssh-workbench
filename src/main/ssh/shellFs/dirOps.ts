import type { Client } from 'ssh2'
import type { RemoteFile } from '@shared/types'
import { execChannel, LIST_TIMEOUT_MS, runOrThrow, SMALL_OP_TIMEOUT_MS } from './channelExec'
import { parseLsOutput } from './lsParser'
import { assertSafeRemovePath, commandDir, normalizeDisplayDir, shQuote } from './pathSafety'

/** 批量列目录的并发上限：嵌入式设备吃不消太多并发 shell。 */
export const SHELL_LIST_CONCURRENCY = 4

/* ------------------------------------------------------------------ */
/* 目录与路径                                                          */
/* ------------------------------------------------------------------ */

function homeCommand(): string {
  return 'pwd 2>/dev/null || printf \'%s\\n\' "$HOME"'
}

/** 取远端家目录；输出不是绝对路径时兜底为 '/'。 */
export async function shellHome(client: Client): Promise<string> {
  const r = await execChannel(client, homeCommand(), { timeoutMs: SMALL_OP_TIMEOUT_MS })
  const first = r.stdout.toString('utf8').split('\n')[0].trim()
  if (!first.startsWith('/')) return '/'
  return first.replace(/\/+$/, '') || '/'
}

/** 列一个目录（不可用时抛错，错误里带 stderr 原文）。 */
export async function shellList(client: Client, dir: string): Promise<RemoteFile[]> {
  const shown = normalizeDisplayDir(dir)
  const target = commandDir(dir)
  /*
   * 先试 --full-time，失败了再退回普通格式。
   *
   * 不能写成 `ls --full-time || ls`：第一条命令已经把能读的条目打到 stdout 了，
   * 退出码非 0（目录里有个别条目 stat 失败）时第二条会把同一批再打一遍，
   * 列表里每条都出现两次。所以先在变量里攒着，成功才用。
   */
  const command =
    'o=$(LC_ALL=C ls -la --full-time -- ' +
    shQuote(target) +
    ' 2>/dev/null); rc=$?; ' +
    'if [ $rc -ne 0 ]; then o=$(LC_ALL=C ls -la -- ' +
    shQuote(target) +
    ' 2>&1); rc=$?; fi; printf %s "$o"; exit $rc'
  const r = await execChannel(client, command, { timeoutMs: LIST_TIMEOUT_MS })
  if (r.code !== 0) {
    // 兜底那趟把 stderr 并进了 stdout，报错文案从那里取
    const noisy = (r.stderr.length > 0 ? r.stderr : r.stdout).toString('utf8').trim()
    throw new Error('列目录失败：' + (noisy || 'exit ' + String(r.code)))
  }
  return parseLsOutput(shown, r.stdout.toString('utf8'))
}

/** 批量列目录：固定 4 路并发，单目录失败进 errors，不拖垮其余。 */
export async function shellListMany(
  client: Client,
  dirs: string[]
): Promise<{ dirs: Record<string, RemoteFile[]>; errors: Record<string, string> }> {
  const list = (dirs ?? []).filter((d) => typeof d === 'string' && d.length > 0)
  const ok: Record<string, RemoteFile[]> = {}
  const errors: Record<string, string> = {}
  let cursor = 0
  const workerCount = Math.min(SHELL_LIST_CONCURRENCY, list.length)
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const idx = cursor
      cursor += 1
      if (idx >= list.length) return
      const dir = list[idx]
      try {
        ok[dir] = await shellList(client, dir)
      } catch (e) {
        errors[dir] = e instanceof Error ? e.message : String(e)
      }
    }
  })
  await Promise.all(workers)
  return { dirs: ok, errors }
}

export interface ShellWalkEntry {
  remotePath: string
  relPath: string
  size: number
  isDir: boolean
}

/** 错误文案是不是「这个路径本来就不存在」 */
function isMissingEntry(msg: string): boolean {
  return /no such file|not exist|不存在|NoSuchFile/i.test(msg)
}

/** 逐层递归遍历：maxDepth 限制层数，maxFiles 限制条目总数。 */
export async function shellWalkRemote(
  client: Client,
  rootDir: string,
  maxFiles: number,
  maxDepth: number
): Promise<ShellWalkEntry[]> {
  const out: ShellWalkEntry[] = []
  const fileCap = Math.max(0, Math.floor(maxFiles))
  const depthCap = Math.max(0, Math.floor(maxDepth))
  let frontier: Array<{ dir: string; rel: string }> = [{ dir: normalizeDisplayDir(rootDir), rel: '' }]
  let depth = 0

  while (frontier.length > 0 && out.length < fileCap && depth < depthCap) {
    const { dirs: listed, errors } = await shellListMany(
      client,
      frontier.map((f) => f.dir)
    )
    /*
     * 列目录失败不能静默跳过：旧实现会把它当成空目录，用户看到「下载完成」，
     * 实际上整棵子树一个文件都没下来。目标中途消失（并发删除）是正常情况，
     * 不算错；其余一律上抛，让上层报失败。
     */
    const failed = Object.entries(errors).filter(([, msg]) => !isMissingEntry(msg))
    if (failed.length > 0) {
      throw new Error(
        '列目录失败，下载已中止：' + failed[0][0] + '（' + failed[0][1] + '）'
      )
    }
    const next: Array<{ dir: string; rel: string }> = []
    const entryDepth = depth + 1
    for (const item of frontier) {
      const entries = listed[item.dir]
      if (!entries) continue
      for (const e of entries) {
        if (out.length >= fileCap) break
        if (entryDepth > depthCap) continue
        /*
         * 软链一律跳过，与 SFTP 侧 walkRemote 对称。
         * 顺着链接递归就是把 /dev/zero、外部挂载点一起拉进来 —— 磁盘直接被写满。
         */
        if (e.isLink || e.type === 'symlink') continue
        const relPath = item.rel ? item.rel + '/' + e.name : e.name
        const isDir = e.type === 'directory'
        out.push({ remotePath: e.path, relPath, size: e.size, isDir })
        if (isDir && entryDepth < depthCap) next.push({ dir: e.path, rel: relPath })
      }
    }
    frontier = next
    depth += 1
  }
  return out
}

/* ------------------------------------------------------------------ */
/* 元数据操作                                                          */
/* ------------------------------------------------------------------ */

export async function shellMkdir(
  client: Client,
  path: string,
  recursive = true
): Promise<void> {
  const command = (recursive ? 'mkdir -p -- ' : 'mkdir -- ') + shQuote(path)
  await runOrThrow(client, command, SMALL_OP_TIMEOUT_MS, '创建目录')
}

export async function shellRemove(client: Client, path: string): Promise<void> {
  const safe = assertSafeRemovePath(path)
  await runOrThrow(client, 'rm -rf -- ' + shQuote(safe), SMALL_OP_TIMEOUT_MS, '删除')
}

export async function shellRename(client: Client, from: string, to: string): Promise<void> {
  const command = 'mv -f -- ' + shQuote(from) + ' ' + shQuote(to)
  await runOrThrow(client, command, SMALL_OP_TIMEOUT_MS, '重命名')
}

export async function shellChmod(client: Client, path: string, mode: number): Promise<void> {
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) {
    throw new Error('非法权限值：' + String(mode))
  }
  const command = 'chmod ' + mode.toString(8) + ' -- ' + shQuote(path)
  await runOrThrow(client, command, SMALL_OP_TIMEOUT_MS, '修改权限')
}
