import { useMemo } from 'react'
import { useConnectionStore } from '@/stores/connectionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { buildSessionContext, type SessionContext } from '@/lib/commandContext'

/**
 * 订阅当前活跃终端会话的上下文快照（类型 / 名称 / 主机 / 所属分组与标签）。
 * 放在命令组件层而不是 sessionStore 内部，避免 sessionStore 与 connectionStore 形成依赖环。
 */
export function useActiveSessionContext(): SessionContext | null {
  const activeSession = useSessionStore((s) =>
    s.activeId ? (s.sessions.find((x) => x.id === s.activeId) ?? null) : null
  )
  const connId = activeSession?.connectionId
  const connection = useConnectionStore((s) =>
    connId ? (s.connections.find((c) => c.id === connId) ?? null) : null
  )
  const kind = activeSession?.kind
  const connectionName = activeSession?.connectionName
  const title = activeSession?.title
  const host = activeSession?.host
  const target = activeSession?.target
  const connName = connection?.name
  const connHost = connection?.host
  const connGroup = connection?.group
  const connTags = connection?.tags

  return useMemo(() => {
    if (!activeSession) return null
    return buildSessionContext(
      { kind, connectionName, title, host, target },
      connection ? { name: connName, host: connHost, group: connGroup, tags: connTags } : null
    )
  }, [
    activeSession,
    kind,
    connectionName,
    title,
    host,
    target,
    connection,
    connName,
    connHost,
    connGroup,
    connTags
  ])
}
