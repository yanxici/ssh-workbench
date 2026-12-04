import { create } from 'zustand'
import type { WorkspaceSnapshot } from '@shared/types'
import { uid } from '@/lib/utils'
import { tNow } from '@/i18n/core'
import { useConnectionStore } from './connectionStore'
import { useSessionStore } from './sessionStore'
import { useSettingsStore } from './settingsStore'
import { useToastStore } from './toastStore'
import { useSplitStore } from './splitStore'

interface WorkspaceSnapshotState {
  saveCurrent: (name: string) => Promise<boolean>
  restore: (id: string) => Promise<void>
  remove: (id: string) => Promise<void>
  rename: (id: string, name: string) => Promise<void>
}

function list(): WorkspaceSnapshot[] {
  return useSettingsStore.getState().settings.workspaceSnapshots ?? []
}

/*
 * 待恢复分屏的会话：会话还在连接中时先记账，等它进入 connected 再补开一次。
 *
 * 旧实现用 500/1300/2100/2900ms 四次固定轮询，两个边界都会出问题：
 * 走跳板机、慢网或手输密码超过 2.9s 才连上时，分屏永远不会恢复；
 * 连得快时用户又可能在 2.9s 内手动关掉刚恢复的窗格，后续迟到的定时器
 * 仍会再裂一遍（窗格「复活」）。改成一次性集合 + 订阅后，每个会话只触发一次。
 */
const pendingRestore = new Set<string>()

useSessionStore.subscribe((state) => {
  if (pendingRestore.size === 0) return
  for (const sid of [...pendingRestore]) {
    const session = state.sessions.find((s) => s.id === sid)
    if (!session) {
      pendingRestore.delete(sid)
      continue
    }
    if (session.status === 'connected') {
      pendingRestore.delete(sid)
      useSplitStore.getState().restoreFor(sid)
    } else if (session.status === 'disconnected' || session.status === 'error') {
      // 再也连不上了，别把 id 长期留在集合里
      pendingRestore.delete(sid)
    }
  }
})

export const useWorkspaceSnapshotStore = create<WorkspaceSnapshotState>()(() => ({
  saveCurrent: async (name) => {
    const trimmed = name.trim()
    if (!trimmed) return false
    const sessions = useSessionStore.getState().sessions
    const connectionIds = [...new Set(sessions.map((s) => s.connectionId))]
    if (connectionIds.length === 0) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('welcome.snapshot.emptyTitle'),
        detail: tNow('welcome.snapshot.emptyDetail')
      })
      return false
    }
    const settings = useSettingsStore.getState().settings
    const openConnections = new Set(connectionIds)
    const splitLayout = Object.fromEntries(
      Object.entries(settings.splitLayout ?? {}).filter(([connId]) => openConnections.has(connId))
    )
    const snapshot: WorkspaceSnapshot = {
      id: uid(),
      name: trimmed,
      connectionIds,
      splitLayout,
      createdAt: Date.now()
    }
    await useSettingsStore.getState().update({
      workspaceSnapshots: [...list(), snapshot]
    })
    return true
  },

  restore: async (id) => {
    const snapshot = list().find((x) => x.id === id)
    if (!snapshot) return
    const existingLayout = useSettingsStore.getState().settings.splitLayout ?? {}
    await useSettingsStore.getState().update({
      splitLayout: { ...existingLayout, ...snapshot.splitLayout }
    })
    const connections = useConnectionStore.getState().connections
    let missing = 0
    for (const connectionId of snapshot.connectionIds) {
      const conn = connections.find((c) => c.id === connectionId)
      if (!conn) {
        missing++
        continue
      }
      const existing = useSessionStore
        .getState()
        .sessions.find((s) => s.connectionId === connectionId)
      if (existing) {
        useSessionStore.getState().setActive(existing.id)
        if (existing.status === 'connected') useSplitStore.getState().restoreFor(existing.id)
        else pendingRestore.add(existing.id)
        continue
      }
      const openedId = useSessionStore.getState().open({
        id: conn.id,
        name: conn.name,
        host: conn.host,
        username: conn.username,
        kind: conn.kind,
        serial: conn.serial
      })
      pendingRestore.add(openedId)
    }
    if (missing > 0) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('welcome.snapshot.missingTitle'),
        detail: tNow('welcome.snapshot.missingDetail', { count: missing })
      })
    }
  },

  remove: async (id) => {
    await useSettingsStore.getState().update({
      workspaceSnapshots: list().filter((x) => x.id !== id)
    })
  },

  rename: async (id, name) => {
    const trimmed = name.trim()
    if (!trimmed) return
    await useSettingsStore.getState().update({
      workspaceSnapshots: list().map((x) => (x.id === id ? { ...x, name: trimmed } : x))
    })
  }
}))
