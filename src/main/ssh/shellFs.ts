/**
 * P0-3 纯 Shell / POSIX 文件操作回退层（BusyBox / 嵌入式设备）。
 *
 * 有些嵌入式设备只跑 dropbear + BusyBox，没有 SFTP 子系统，但一定有一个 POSIX shell。
 * 当 SFTP 不可用时，这一层用最保守的命令集合（ls / cat / wc / cp / mv / rm / mkdir /
 * chmod / pwd）完成同样的文件操作，让文件浏览、编辑、上传下载在老旧设备上仍然可用。
 *
 * 设计约束（详见 docs/superpowers/specs/2026-11-24-p0-embedded-ssh-resilience-design.md）：
 *   - 所有进入 shell 的路径都必须过 shQuote，绝不依赖「路径看起来安全」；
 *   - 删除类操作先过 assertSafeRemovePath，校验失败时一条远端命令都不发；
 *   - 写入走「先备份、再写、写失败回滚」三段式，避免把配置文件写成半截；
 *   - 上传走 .swb-part + mv 的原子替换，下载走 .part + rename，避免留下残缺文件；
 *   - 不引入任何新依赖，只用 node 内置模块与 ssh2 的类型。
 */

export { assertSafeRemovePath, safeRelativeSegments, shQuote } from './shellFs/pathSafety'
export { parseLsOutput } from './shellFs/lsParser'
export {
  SHELL_LIST_CONCURRENCY,
  shellChmod,
  shellHome,
  shellList,
  shellListMany,
  shellMkdir,
  shellRemove,
  shellRename,
  shellWalkRemote
} from './shellFs/dirOps'
export type { ShellWalkEntry } from './shellFs/dirOps'
export { shellReadRange, shellReadText, shellWriteText } from './shellFs/textOps'
export { shellDownloadFile, shellUploadFile } from './shellFs/transferOps'
export type { ShellTransferHooks } from './shellFs/transferOps'
