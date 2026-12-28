import type * as React from 'react'
import { useEffect, useState } from 'react'
import { Cable, Plus, RefreshCw, Search, Zap } from 'lucide-react'
import type { RemoteListeningPort, TunnelConfig } from '@shared/types'
import { useI18n } from '@/i18n'
import { isSshSession } from '@/stores/session/selectors'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'
import { ContextMenu, EmptyState, useContextMenu } from '@/components/ui'
import { useTunnelStore } from '@/stores/tunnelStore'
import { TunnelEditor } from './TunnelEditor'
import { findForward, type PortForward } from './tunnel/helpers'
import { buildTunnelMenuItems } from './tunnel/menuItems'
import { PortsSection } from './tunnel/PortsSection'
import { EphemeralSection } from './tunnel/EphemeralSection'
import { SavedTunnelRow } from './tunnel/SavedTunnelRow'
import { DeleteTunnelDialog } from './tunnel/DeleteTunnelDialog'

/**
 * 端口转发面板（侧栏「隧道」页）：
 * 管理 -L / -R / -D 三类隧道的配置与运行状态。
 * 启动时自动挑选合适的在线会话（优先关联连接，其次当前活动会话）。
 * 三个区块（远端端口 / 临时转发 / 已保存隧道）的渲染拆在 ./tunnel/ 下，这里只做编排。
 */
export function TunnelPanel(): React.JSX.Element {
  const tunnels = useTunnelStore((s) => s.tunnels)
  const runtimes = useTunnelStore((s) => s.runtimes)
  const loaded = useTunnelStore((s) => s.loaded)
  const keyword = useTunnelStore((s) => s.keyword)
  const setKeyword = useTunnelStore((s) => s.setKeyword)
  const discoveredBySession = useTunnelStore((s) => s.discoveredBySession)
  const discoveringSessionId = useTunnelStore((s) => s.discoveringSessionId)
  const discoverPorts = useTunnelStore((s) => s.discoverPorts)
  const sessions = useSessionStore((s) => s.sessions)
  const activeId = useSessionStore((s) => s.activeId)
  /* menuItems 的形参就叫 t（TunnelConfig），这里换个名字免得被遮蔽 */
  const { t: tr } = useI18n()

  const [editorOpen, setEditorOpen] = useState(false)
  const [editing, setEditing] = useState<TunnelConfig | null>(null)
  const [pendingDelete, setPendingDelete] = useState<TunnelConfig | null>(null)
  const { menu, openMenu, closeMenu } = useContextMenu<TunnelConfig>()
  /* 远端监听端口区块默认收起：这是按需探测的辅助功能，不该抢已保存隧道的版面 */
  const [portsOpen, setPortsOpen] = useState(false)

  useEffect(() => {
    void useTunnelStore.getState().load()
  }, [])

  const kw = keyword.trim().toLowerCase()
  const filtered = kw
    ? tunnels.filter(
        (t) =>
          t.name.toLowerCase().includes(kw) ||
          (t.targetHost ?? '').toLowerCase().includes(kw) ||
          String(t.bindPort).includes(kw)
      )
    : tunnels

  /** 端口探测只对「当前活动的在线 SSH 会话」做，串口和本地终端没有远端监听端口 */
  const currentSession =
    sessions.find((s) => s.id === activeId && s.status === 'connected' && isSshSession(s)) ??
    sessions.find((s) => s.status === 'connected' && isSshSession(s)) ??
    null
  const discovered = currentSession ? (discoveredBySession[currentSession.id] ?? []) : []
  const discovering = currentSession !== null && discoveringSessionId === currentSession.id
  const ephemeralActive = Object.values(runtimes).filter(
    (r) =>
      r.ephemeral === true &&
      (r.status === 'active' || r.status === 'starting' || r.status === 'reconnecting')
  )

  const forwardOf = (p: RemoteListeningPort): PortForward | null =>
    findForward(p, currentSession?.id ?? null, runtimes, tunnels)

  const copyLocal = (port: number): void => {
    // 复制的是「主机:端口」而不是完整 URL：这个按钮面向任意 TCP 服务（MySQL、
    // Redis、管理后台的 https 端口），硬加 http:// 等于把地址改成一个连不上的链接。
    const url = '127.0.0.1:' + String(port)
    void window.api.clip.write(url).then((res) => {
      if (res.ok) {
        useToastStore.getState().push({ kind: 'success', title: tr('tunnel.copied', { url }) })
      }
    })
  }

  const scan = (): void => {
    if (!currentSession) {
      useToastStore.getState().push({ kind: 'warning', title: tr('tunnel.discover.noSession') })
      return
    }
    setPortsOpen(true)
    void discoverPorts(currentSession.id)
  }

  const openCreate = (): void => {
    setEditing(null)
    setEditorOpen(true)
  }

  const openEdit = (t: TunnelConfig): void => {
    setEditing(t)
    setEditorOpen(true)
  }

  return (
    <div className="flex h-full flex-col">
      <div className="panel-head">
        <Cable size={13} className="shrink-0 text-ink-3" />
        <span className="panel-title">{tr('panel.tunnel.title')}</span>
        <span className="panel-count">{tunnels.length}</span>
        <span className="flex-1" />
        <button
          className="btn-icon h-6 w-6"
          title={tr('panel.tunnel.refresh')}
          onClick={() => void useTunnelStore.getState().load()}
        >
          <RefreshCw size={13} />
        </button>
        <button
          className="btn-icon h-6 w-6"
          title={tr('panel.tunnel.newTitle')}
          onClick={openCreate}
        >
          <Plus size={14} />
        </button>
      </div>

      <div className="panel-toolbar">
        <div className="relative flex-1">
          <Search
            size={12}
            className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-ink-3"
          />
          <input
            className="input h-7 pl-7 text-xs"
            placeholder={tr('panel.tunnel.searchPlaceholder')}
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
          />
        </div>
      </div>

      <div className="panel-body">
        {/* section 1: remote listening ports */}
        <PortsSection
          sessionId={currentSession?.id ?? null}
          discovered={discovered}
          discovering={discovering}
          portsOpen={portsOpen}
          onTogglePorts={() => setPortsOpen((v) => !v)}
          onScan={scan}
          forwardOf={forwardOf}
          onCopyLocal={copyLocal}
        />

        {/* section 2: ephemeral forwards */}
        <EphemeralSection items={ephemeralActive} onCopyLocal={copyLocal} />

        {/* section 3: saved tunnels */}
        <div className="mt-1 flex items-center gap-1 px-2 pb-1 pt-1.5 text-2xs font-semibold text-ink-3">
          <span className="truncate">{tr('tunnel.section.saved')}</span>
          <span className="shrink-0 font-mono text-3xs">{tunnels.length}</span>
        </div>

        {filtered.length === 0 && ephemeralActive.length === 0 && (
          <EmptyState
            icon={<Cable size={24} />}
            title={
              tunnels.length === 0
                ? tr('panel.tunnel.emptyTitle')
                : tr('panel.tunnel.emptySearchTitle')
            }
            hint={
              tunnels.length === 0
                ? tr('panel.tunnel.emptyHint')
                : tr('panel.tunnel.emptySearchHint')
            }
            action={
              tunnels.length === 0 ? (
                <button className="btn btn-primary h-7 px-3 text-xs" onClick={openCreate}>
                  <Plus size={12} />
                  {tr('panel.tunnel.newTitle')}
                </button>
              ) : undefined
            }
          />
        )}

        {!loaded && tunnels.length === 0 && (
          <div className="py-4 text-center text-2xs text-ink-3">{tr('panel.tunnel.loading')}</div>
        )}

        {filtered.map((t) => (
          <SavedTunnelRow key={t.id} tunnel={t} runtime={runtimes[t.id]} onContextMenu={openMenu} />
        ))}
      </div>

      {tunnels.length > 0 && (
        <div className="shrink-0 border-t border-edge-soft px-2.5 py-1.5 text-3xs leading-relaxed text-ink-3">
          <Zap size={10} className="mr-1 inline-block" />
          {tr('panel.tunnel.footerHint')}
        </div>
      )}

      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={buildTunnelMenuItems(
            menu.target,
            runtimes[menu.target.id],
            tr,
            openEdit,
            setPendingDelete
          )}
          onClose={closeMenu}
        />
      )}

      <TunnelEditor open={editorOpen} initial={editing} onClose={() => setEditorOpen(false)} />

      <DeleteTunnelDialog
        pending={pendingDelete}
        runtimes={runtimes}
        onClose={() => setPendingDelete(null)}
      />
    </div>
  )
}
