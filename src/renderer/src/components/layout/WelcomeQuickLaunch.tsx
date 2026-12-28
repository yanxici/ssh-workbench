import { useState } from 'react'
import type * as React from 'react'
import {
  ArrowRight,
  Command,
  Loader2,
  Pencil,
  Plus,
  Radar,
  RotateCcw,
  SquareTerminal,
  Terminal,
  Trash2,
  Usb
} from 'lucide-react'
import type { WorkspaceSnapshot } from '@shared/types'
import { BrandMark } from '@/components/ui'
import { useConnectionStore } from '@/stores/connectionStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { useWorkspaceSnapshotStore } from '@/stores/workspaceSnapshotStore'
import { useUiStore } from '@/stores/uiStore'
import { useUpdateStore } from '@/stores/updateStore'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'
import { openPanel } from '@/lib/panelRegistry'
import { isImeComposing } from '@/lib/ime'
import { normalizeQuickConnect } from '@shared/quickConnect'
import { RecentConnections } from './welcome/RecentConnections'

/**
 * 空工作区的 Portix 快速启动页。
 *
 * 设计取向：
 * - 纯色 bg-app 画布，零毛玻璃、零装饰动画，保持 2900+ 连接库下的轻盈响应。
 * - 居中 max-w-[720px]：上方品牌识别 + 5 张结构化入口卡（容器查询 2/3/5 列自适应）；
 *   下方最近连接卡与快捷键提示。
 * - 滚动与居中分离：外层 scroll-thin 滚动容器 + 内层 min-h-full 安全居中。内容高于视口时
 *   自然向下延展，scrollTop=0 仍完整露出顶部留白与品牌头，避免 flex items-center + overflow
 *   把顶部裁出可视区导致无法向上滚动看到。
 * - 最近连接按 lastUsedAt 降序取前 8 条，单击即开会话（见 ./welcome/RecentConnections）。
 */

const EMPTY_SNAPSHOTS: WorkspaceSnapshot[] = []

export function WelcomeQuickLaunch({
  onNewConnection
}: {
  onNewConnection: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const openSession = useSessionStore((s) => s.open)
  const openConnEditor = useUiStore((s) => s.openConnEditor)
  const openCommandCenter = useUiStore((s) => s.openCommandCenter)
  const version = useUpdateStore((s) => s.status?.currentVersion)
  const [quickInput, setQuickInput] = useState('')
  const [quickBusy, setQuickBusy] = useState(false)
  const [renamingSnapshotId, setRenamingSnapshotId] = useState<string | null>(null)
  const [snapshotRenameText, setSnapshotRenameText] = useState('')
  const snapshots =
    useSettingsStore((s) => s.settings.workspaceSnapshots) ?? EMPTY_SNAPSHOTS
  const restoreSnapshot = useWorkspaceSnapshotStore((s) => s.restore)
  const removeSnapshot = useWorkspaceSnapshotStore((s) => s.remove)
  const renameSnapshot = useWorkspaceSnapshotStore((s) => s.rename)

  const openDiscovery = (): void => {
    openPanel('discovery')
  }

  const submitQuickConnect = async (): Promise<void> => {
    const raw = quickInput.trim()
    if (!raw || quickBusy) return
    setQuickBusy(true)
    try {
      const parsed = await call(window.api.conn.parseSshCommand(normalizeQuickConnect(raw)), {
        silent: true
      })
      if (!parsed?.ok || !parsed.host) {
        useToastStore.getState().push({
          kind: 'warning',
          title: t('welcome.quickConnect.invalid'),
          detail: t('welcome.quickConnect.hint')
        })
        return
      }
      const username = parsed.username || 'root'
      const wantKey = parsed.privateKeyPath
      const existing = useConnectionStore
        .getState()
        .connections.find(
          (c) =>
            c.kind !== 'serial' &&
            c.host === parsed.host &&
            c.port === (parsed.port ?? 22) &&
            c.username === username &&
            /*
             * 用户显式带了 -i 私钥时，只有同一把私钥的既有连接才复用；
             * 否则会拿旧的密码连接连过去，认证方式对不上，还可能连错身份。
             */
            (!wantKey || (c.authType === 'privateKey' && c.privateKeyPath === wantKey))
        )
      if (existing) {
        setQuickInput('')
        openSession({
          id: existing.id,
          name: existing.name,
          host: existing.host,
          username: existing.username,
          kind: existing.kind,
          serial: existing.serial
        })
        return
      }
      const saved = await useConnectionStore.getState().save({
        name: `${username}@${parsed.host}`,
        host: parsed.host,
        port: parsed.port ?? 22,
        username,
        authType: parsed.privateKeyPath ? 'privateKey' : 'password',
        privateKeyPath: parsed.privateKeyPath,
        group: '',
        tags: []
      })
      if (!saved) return
      setQuickInput('')
      openSession({
        id: saved.id,
        name: saved.name,
        host: saved.host,
        username: saved.username,
        kind: saved.kind,
        serial: saved.serial
      })
    } finally {
      setQuickBusy(false)
    }
  }

  return (
    <div className="scroll-thin h-full overflow-x-hidden overflow-y-auto">
      <div className="@container flex min-h-full w-full items-center justify-center px-6 py-8">
        <div className="w-full min-w-0 max-w-[720px]">
          {/* Brand header */}
          <div className="flex items-center gap-3.5">
            <BrandMark size={44} variant="solid" className="shrink-0" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <span className="truncate text-base font-semibold tracking-[-0.02em] text-ink">
                  Portix
                </span>
                {version && (
                  <span className="shrink-0 rounded-full border border-edge bg-panel px-2 py-px font-mono text-3xs text-ink-3">
                    v{version}
                  </span>
                )}
              </div>
              <div className="mt-0.5 truncate text-xs text-ink-3">{t('welcome.subtitle')}</div>
            </div>
          </div>

          {/* Quick Connect: paste user@host / host:port / ssh command */}
          <div
            data-glass-level="float"
            data-glass-radius="1"
            className="glass-surface mt-5 flex items-center gap-1.5 rounded-lg border border-edge bg-panel p-1.5 shadow-card"
          >
            <Terminal size={14} className="ml-1 shrink-0 text-ink-3" />
            <input
              value={quickInput}
              placeholder={t('welcome.quickConnect.placeholder')}
              className="h-7 min-w-0 flex-1 bg-transparent px-1 text-xs text-ink outline-hidden placeholder:text-ink-3"
              onChange={(e) => setQuickInput(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return
                if (e.key === 'Enter') {
                  e.preventDefault()
                  void submitQuickConnect()
                }
              }}
            />
            <button
              type="button"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-accent text-on-accent transition-colors duration-fast hover:bg-accent/90 disabled:opacity-50"
              title={t('welcome.quickConnect.connect')}
              aria-label={t('welcome.quickConnect.connect')}
              disabled={quickBusy || quickInput.trim().length === 0}
              onClick={() => void submitQuickConnect()}
            >
              {quickBusy ? (
                <Loader2 size={13} className="animate-spin" />
              ) : (
                <ArrowRight size={13} />
              )}
            </button>
          </div>

          {/* Quick launch cards */}
          <div className="mt-6 grid grid-cols-2 gap-2.5 @[380px]:grid-cols-3 @[600px]:grid-cols-5">
            <button
              type="button"
              onClick={onNewConnection}
              className="glass-bento-card glass-bento-accent group flex min-w-0 flex-col items-start rounded-lg border border-accent/35 bg-accent/10 p-3 text-left transition-colors duration-fast hover:border-accent/60 hover:bg-accent/15"
            >
              <div className="flex w-full items-center justify-between gap-1">
                <span className="flex h-7 w-7 items-center justify-center rounded-md bg-accent text-on-accent">
                  <Plus size={14} />
                </span>
                <kbd className="shrink-0 rounded-sm border border-accent/25 bg-app/80 px-1 py-px font-mono text-3xs text-accent">
                  Ctrl+N
                </kbd>
              </div>
              <div className="mt-2.5 w-full min-w-0 truncate text-xs font-semibold text-ink">
                {t('welcome.newSsh')}
              </div>
              <div className="mt-0.5 w-full min-w-0 line-clamp-1 text-2xs text-ink-3">
                {t('welcome.newSsh.desc')}
              </div>
            </button>

            <button
              type="button"
              onClick={() => useSessionStore.getState().openLocal()}
              className="glass-bento-card group flex min-w-0 flex-col items-start rounded-lg border border-edge bg-panel p-3 text-left shadow-card transition-colors duration-fast hover:border-accent/40 hover:bg-raised"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-md border border-edge bg-app text-ink-2 group-hover:text-accent">
                <SquareTerminal size={14} />
              </span>
              <div className="mt-2.5 w-full min-w-0 truncate text-xs font-semibold text-ink">
                {t('welcome.localTerminal')}
              </div>
              <div className="mt-0.5 w-full min-w-0 line-clamp-1 text-2xs text-ink-3">
                {t('welcome.localTerminal.desc')}
              </div>
            </button>

            <button
              type="button"
              title={t('welcome.newSerial.hint')}
              onClick={() => openConnEditor(null, { kind: 'serial' })}
              className="glass-bento-card group flex min-w-0 flex-col items-start rounded-lg border border-edge bg-panel p-3 text-left shadow-card transition-colors duration-fast hover:border-accent/40 hover:bg-raised"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-md border border-edge bg-app text-ink-2 group-hover:text-accent">
                <Usb size={14} />
              </span>
              <div className="mt-2.5 w-full min-w-0 truncate text-xs font-semibold text-ink">
                {t('welcome.newSerial')}
              </div>
              <div className="mt-0.5 w-full min-w-0 line-clamp-1 text-2xs text-ink-3">
                {t('welcome.newSerial.desc')}
              </div>
            </button>

            <button
              type="button"
              onClick={openDiscovery}
              className="glass-bento-card group flex min-w-0 flex-col items-start rounded-lg border border-edge bg-panel p-3 text-left shadow-card transition-colors duration-fast hover:border-accent/40 hover:bg-raised"
            >
              <span className="flex h-7 w-7 items-center justify-center rounded-md border border-edge bg-app text-ink-2 group-hover:text-accent">
                <Radar size={14} />
              </span>
              <div className="mt-2.5 w-full min-w-0 truncate text-xs font-semibold text-ink">
                {t('welcome.discovery')}
              </div>
              <div className="mt-0.5 w-full min-w-0 line-clamp-1 text-2xs text-ink-3">
                {t('welcome.discovery.desc')}
              </div>
            </button>

            <button
              type="button"
              onClick={() => openCommandCenter('')}
              className="glass-bento-card group flex min-w-0 flex-col items-start rounded-lg border border-edge bg-panel p-3 text-left shadow-card transition-colors duration-fast hover:border-accent/40 hover:bg-raised"
            >
              <div className="flex w-full items-center justify-between gap-1">
                <span className="flex h-7 w-7 items-center justify-center rounded-md border border-edge bg-app text-ink-2 group-hover:text-accent">
                  <Command size={14} />
                </span>
                <kbd className="shrink-0 rounded-sm border border-edge bg-app px-1 py-px font-mono text-3xs text-ink-3">
                  Ctrl+K
                </kbd>
              </div>
              <div className="mt-2.5 w-full min-w-0 truncate text-xs font-semibold text-ink">
                {t('welcome.shortcut.commandCenter')}
              </div>
              <div className="mt-0.5 w-full min-w-0 line-clamp-1 text-2xs text-ink-3">
                {t('welcome.commandCenter.desc')}
              </div>
            </button>
          </div>

          {/* Recent connections */}
          <RecentConnections />

          {/* Workspace snapshots */}
          <div className="mt-7">
            <div className="flex items-baseline justify-between">
              <span className="text-2xs font-semibold tracking-wide text-ink-3">
                {t('welcome.snapshot.title')}
              </span>
              <span className="font-mono text-3xs tabular-nums text-ink-3/70">
                {snapshots.length}
              </span>
            </div>
            {snapshots.length > 0 && (
              <div
                data-glass-level="card"
                data-glass-radius="1"
                className="glass-surface mt-2 flex flex-col rounded-lg border border-edge bg-panel p-1.5 shadow-card"
              >
                {snapshots.map((snap) => (
                  <div
                    key={snap.id}
                    className="group flex h-8 items-center gap-2 rounded-md px-2 text-xs hover:bg-hover"
                  >
                    {renamingSnapshotId === snap.id ? (
                      <input
                        autoFocus
                        value={snapshotRenameText}
                        className="input h-6 min-w-0 flex-1 text-xs"
                        onChange={(e) => setSnapshotRenameText(e.target.value)}
                        onKeyDown={(e) => {
                          if (isImeComposing(e)) return
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            void renameSnapshot(snap.id, snapshotRenameText)
                            setRenamingSnapshotId(null)
                          } else if (e.key === 'Escape') {
                            setRenamingSnapshotId(null)
                          }
                        }}
                        onBlur={() => setRenamingSnapshotId(null)}
                      />
                    ) : (
                      <span className="min-w-0 flex-1 truncate text-ink">{snap.name}</span>
                    )}
                    <span className="shrink-0 text-3xs tabular-nums text-ink-3">
                      {t('welcome.snapshot.connections', { count: snap.connectionIds.length })}
                    </span>
                    <button
                      type="button"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-app hover:text-accent"
                      title={t('welcome.snapshot.restore')}
                      onClick={() => void restoreSnapshot(snap.id)}
                    >
                      <RotateCcw size={11} />
                    </button>
                    <button
                      type="button"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-app hover:text-accent"
                      title={t('welcome.snapshot.rename')}
                      onClick={() => {
                        setRenamingSnapshotId(snap.id)
                        setSnapshotRenameText(snap.name)
                      }}
                    >
                      <Pencil size={11} />
                    </button>
                    <button
                      type="button"
                      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:bg-app hover:text-danger"
                      title={t('welcome.snapshot.remove')}
                      onClick={() => void removeSnapshot(snap.id)}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Keyboard shortcut footer */}
          <div className="mt-6 flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-edge-soft pt-3.5 text-2xs text-ink-3">
            <span className="flex items-center gap-1.5">
              <kbd className="rounded-sm border border-edge bg-panel px-1.5 py-px font-mono text-3xs text-ink-2">
                Ctrl+K
              </kbd>
              {t('welcome.shortcut.commandCenter')}
            </span>
            <span className="flex items-center gap-1.5">
              <kbd className="rounded-sm border border-edge bg-panel px-1.5 py-px font-mono text-3xs text-ink-2">
                Ctrl+Shift+Z
              </kbd>
              {t('welcome.shortcut.zen')}
            </span>
            <span className="flex items-center gap-1.5">
              <kbd className="rounded-sm border border-edge bg-panel px-1.5 py-px font-mono text-3xs text-ink-2">
                Ctrl+Alt+B
              </kbd>
              {t('welcome.shortcut.commandRail')}
            </span>
          </div>
        </div>
      </div>
    </div>
  )
}
