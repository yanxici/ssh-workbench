import type { OpenLocalSessionInput, SessionInfo } from '@shared/types'
import { normalizeTerminalSize } from '@shared/stateMachines/sessionLifecycleMachine'
import { getSettings } from '../../store/repository'
import { recorder } from '../recorder'
import { resolveCwd, resolveShellId } from './localPrefs'
import { toSessionInfo, type LocalOpsContext } from './types'

/** 打开本地 PTY 会话：匹配 Shell → 启动传输层 → 广播 connected */
export async function openLocalSession(
  ctx: LocalOpsContext,
  sessionId: string,
  input: OpenLocalSessionInput
): Promise<SessionInfo> {
  const shells = ctx.listShells()
  if (shells.length === 0) throw new Error('未检测到可用的本地终端 Shell')

  // 先拿设置，再决定最终生效的 shellId 和 cwd
  const settings = await getSettings()
  // await getSettings() 期间若用户已关标签，必须立即中止以免拉起孤儿 PTY
  if (ctx.consumeCancelled(sessionId)) throw new Error('会话已关闭')
  const effectiveShellId = resolveShellId(input.shellId, settings.terminal.defaultShell, shells)
  const shell = shells.find(({ id }) => id === effectiveShellId)
  if (!shell) throw new Error(`未找到指定的本地终端：${effectiveShellId}`)

  const effectiveCwd = resolveCwd(input.cwd, settings.terminal.defaultCwd)

  const size = normalizeTerminalSize(input.cols ?? 80, input.rows ?? 24) ?? {
    cols: 80,
    rows: 24
  }

  const { id: shellId, label: shellLabel } = shell
  const record = ctx.newRecord({
    id: sessionId,
    connectionId: `local:${shellId}`,
    connectionName: shellLabel,
    kind: 'local',
    host: '',
    username: '',
    target: shellLabel,
    cols: size.cols,
    rows: size.rows,
    shell
  })
  // 记录最终生效的 cwd，方便前端分屏沿用和右键打开目录
  record.cwd = effectiveCwd
  ctx.sessions.set(sessionId, record)
  ctx.emitStatus(record, 'connecting')

  try {
    const transport = ctx.makeLocalTransport(shell, effectiveCwd, ctx.transportEvents(record))
    record.transport = transport
    await transport['open']({ cols: record.cols, rows: record.rows })

    if (record.closed) throw new Error('会话已关闭')

    if (settings.autoLog) {
      void recorder
        .start(sessionId, shellLabel, record.cols, record.rows, {
          plainText: settings.logPlainText,
          timestamp: settings.logTimestamp
        })
        .catch(() => {})
    }

    ctx.pendingSizes.delete(sessionId)
    ctx.emitStatus(record, 'connected')
    return toSessionInfo(record)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (record.closed) throw new Error(message)
    ctx.failRecord(record, message)
    throw new Error(message)
  }
}
