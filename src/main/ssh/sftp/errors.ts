import { CONNECTION_LEVEL_SFTP_ERROR, SFTP_SUBSYSTEM_MISSING_ERROR } from './constants'

export class TransferCancelledError extends Error {
  constructor() {
    super('传输已取消')
    this.name = 'TransferCancelledError'
  }
}

export class TransferAbortedError extends Error {
  constructor() {
    super('传输已中断')
    this.name = 'TransferAbortedError'
  }
}

/**
 * 目录任务里「部分文件失败」的结构化错误。
 *
 * 旧实现把失败拼成一句「N 个文件失败（例如 a、b、c）」，只留前 3 条，
 * 剩下的永久丢弃 —— 用户传 2 万个文件挂了 300 个时，界面只告诉他 3 个是谁。
 * 这里把全量带上，交给主进程按错误原因聚合成记录（见 transferRecordStore），
 * 界面才能回答「是不是全都是 Permission denied」。
 */
export class TransferPartialError extends Error {
  readonly failures: Array<{ path: string; message: string }>
  constructor(failures: Array<{ path: string; message: string }>, summary: string) {
    super(summary)
    this.name = 'TransferPartialError'
    this.failures = failures
  }
}

export function isTransientChannelOpenError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /channel open failure|no free channels/i.test(msg)
}

export function isPermanentGzipUnavailableError(err: unknown): boolean {
  if (isTransientChannelOpenError(err)) return false
  const msg = err instanceof Error ? err.message : String(err)
  if (/远端输出不是 gzip 流/.test(msg)) return true
  if (/远端 gzip 退出码 (?:126|127)\b/.test(msg)) return true
  if (
    /远端 gzip 退出码 \d+.*(?:not found|not recognized|command not found|illegal option|unrecognized option|invalid option|unknown option|usage:)/i.test(
      msg
    )
  ) {
    return true
  }
  return /exec denied|unable to execute|exec request failed/i.test(msg)
}

/**
 * 这个错误能否靠「重连 + 断点续传」自愈。
 *
 * 只认链路层面的症状。权限被拒、磁盘满、路径非法这类问题重试一万次也是同样结果，
 * 把它们当可重试只会把真实错误拖 90 秒才报给用户。
 */
export function isRetryable(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  const code = (err as NodeJS.ErrnoException | undefined)?.code ?? ''
  if (/链路中断|ECONNRESET|EPIPE|ETIMEDOUT|ECONNABORTED|EHOSTUNREACH/i.test(`${msg} ${code}`)) {
    return true
  }
  return /channel not open|not connected|no response from server|connection lost|connection closed|socket hang up|sftp session|会话不存在或已断开|会话已断开|等待会话就绪超时|无法启动 SFTP|Timed out while waiting/i.test(
    msg
  )
}

/**
 * 这个错误是不是「路径确实不存在」。
 *
 * 与 isRetryable 互补：SSH 服务器的 NOT_FOUND 在各实现里文案不一致（code 有的是
 * 数字 2，有的是字符串 'ENOENT'，有的干脆只有一句 No such file），所以文案和 code 都要看；
 * 超时那种「拿不到答案」绝不能算不存在。
 */
export function isMissingEntry(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  const code = (err as { code?: unknown } | undefined)?.code
  if (code === 2 || code === 'ENOENT' || code === 'NO_SUCH_FILE') return true
  return /no such file|not exist|不存在|NoSuchFile/i.test(msg)
}

/** 这个错误是不是「目录已经在了」（并发建目录时的正常结果） */
export function isExistsEntry(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  const code = (err as { code?: unknown } | undefined)?.code
  if (code === 4 || code === 'EEXIST' || code === 'FILE_ALREADY_EXISTS') return true
  return /already exists|已存在|EEXIST/i.test(msg)
}

/**
 * 判断异常是否等价于「对端没有 sftp 子系统」（老式嵌入式设备 / BusyBox / 老 dropbear）。
 *
 * 顺序不能反：先排除链路类错误，再看子系统缺失。反过来的话
 * `Connection lost while waiting for ... not found` 这种句子会同时命中两条正则，
 * 结果取决于正则书写顺序而不是真实原因 —— 那是不可维护的判据。
 *
 * 传入非 Error 时按字面消息处理（IPC 回来的错误常是字符串），其余一律 false：
 * 拿不到消息就没有依据，宁可不降级也不要猜。
 */
export function isSftpSubsystemUnavailableError(err: unknown): boolean {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (message === '') return false
  if (CONNECTION_LEVEL_SFTP_ERROR.test(message)) return false
  return SFTP_SUBSYSTEM_MISSING_ERROR.test(message)
}
