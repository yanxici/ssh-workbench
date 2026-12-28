import type { ConnStatus } from '@shared/types'
import { beginReconnect, type SessionLifecycleState } from '@shared/stateMachines/sessionLifecycleMachine'
import { recorder } from '../recorder'
import { trzszManager } from '../trzszBridge'
import { settleReadyWaiters } from './connectOps'
import { flush } from './outputStream'
import { scheduleReconnect, waitForDevice } from './reconnectOps'
import type {
  OutputStreamContext,
  ReadyWaiter,
  ReconnectContext,
  SessionRecord
} from './types'

export interface TeardownDeps {
  sessions: Map<string, SessionRecord>
  readyWaiters: Map<string, Set<ReadyWaiter>>
  lifecycles: Map<string, SessionLifecycleState>
  pendingReconnect: Set<string>
  reconnectState: Map<string, unknown>
  reconnectEpoch: Map<string, number>
  outputCtx: OutputStreamContext
  reconnectCtx: ReconnectContext
  autoReconnectEnabled: () => boolean
  cleanup: (record: SessionRecord) => void
  onClosed: (sessionId: string, reason: { byUser: boolean; willReconnect: boolean }) => void
  emitStatus: (record: SessionRecord, status: ConnStatus, error?: string) => void
}

/** 统一会话拆除：合帧刷盘、释放资源、结算就绪等待、并视情况挂起串口或安排自动重连 */
export function teardownSession(
  deps: TeardownDeps,
  record: SessionRecord,
  status: ConnStatus,
  error?: string,
  silent = false
): void {
  if (record.closed) return
  record.closed = true
  flush(deps.outputCtx, record)
  trzszManager.drop(record.id)
  recorder.stop(record.id)
  deps.cleanup(record)
  if (deps.sessions.get(record.id) === record) deps.sessions.delete(record.id)
  settleReadyWaiters(deps.readyWaiters, record.id, status, error)
  const willReconnect =
    !record.closedByUser &&
    record.kind === 'ssh' &&
    (status === 'disconnected' || status === 'error') &&
    deps.autoReconnectEnabled()
  if (willReconnect) deps.pendingReconnect.add(record.id)
  const curSm = deps.lifecycles.get(record.id)
  if (willReconnect) {
    if (curSm) deps.lifecycles.set(record.id, beginReconnect(curSm).state)
  } else {
    deps.lifecycles.delete(record.id)
    if (!deps.reconnectState.has(record.id) && !deps.pendingReconnect.has(record.id)) {
      deps.reconnectEpoch.delete(record.id)
    }
  }
  deps.onClosed(record.id, { byUser: record.closedByUser, willReconnect })
  if (!silent) deps.emitStatus(record, status, error)

  if (!record.closedByUser && (status === 'disconnected' || status === 'error')) {
    if (record.kind === 'serial') {
      waitForDevice(deps.reconnectCtx, record)
    } else if (record.kind === 'ssh') {
      void scheduleReconnect(deps.reconnectCtx, record)
    }
  }
}
