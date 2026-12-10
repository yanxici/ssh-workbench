import type { OpenLocalSessionInput, SessionInfo } from '@shared/types'
import { normalizeTerminalSize } from '@shared/stateMachines/sessionLifecycleMachine'
import { getSettings } from '../../store/repository'
import { recorder } from '../recorder'
import { toSessionInfo, type LocalOpsContext } from './types'

/** 打开本地 PTY 会话：匹配 Shell → 启动传输层 → 广播 connected */
export async function openLocalSession(
  ctx: LocalOpsContext,
  sessionId: string,
  input: OpenLocalSessionInput
): Promise<SessionInfo> {
  const shells = ctx.listShells()
  if (shells.length === 0) throw new Error('未检测到可用的本地终端 Shell')

  const shell = input.shellId
    ? shells.find(({ id }) => id === input.shellId)
    : shells[0]
  if (!shell) throw new Error(`未找到指定的本地终端：${input.shellId}`)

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
  ctx.sessions.set(sessionId, record)
  ctx.emitStatus(record, 'connecting')

  try {
    const transport = ctx.makeLocalTransport(shell, input.cwd, ctx.transportEvents(record))
    record.transport = transport
    await transport['open']({ cols: record.cols, rows: record.rows })

    if (record.closed) throw new Error('会话已关闭')

    const settings = await getSettings()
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
