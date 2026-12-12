import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Cable,
  Check,
  CircleDot,
  Copy,
  FolderInput,
  Gauge,
  GitBranch,
  Radio,
  Unplug
} from 'lucide-react'
import { useSessionById, useSessionStore } from '@/stores/sessionStore'
import { useConnectionStore } from '@/stores/connectionStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useTrzszStore } from '@/stores/trzszStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { openPanel } from '@/lib/panelRegistry'
import { useTftpStore } from '@/stores/tftpStore'
import { useTunnelStore } from '@/stores/tunnelStore'
import { call } from '@/lib/ipc'
import { cn, latencyLevel } from '@/lib/utils'
import { StatusDot, STATUS_TONE } from '@/components/ui'
import { useI18n } from '@/i18n'
import {
  IDLE,
  LATENCY_CLS,
  PHASE_LABEL_KEY,
  STATUS_TEXT_KEY,
  Sep,
  summarizeTransfers,
  type TransferSummary
} from './statusBar/statusMeta'
import { SerialSegment, useBaudMenu } from './statusBar/SerialSegment'
import { hasRemoteShell, isLocalSession } from '@/stores/session/selectors'

/**
 * 底部状态栏（28px，面板底 + 极细上边框，与 --size-statusbar 同口径）。
 *
 * 左：SSH 连接状态 · 会话名 · 延迟 · Git 分支
 * 右：传输进度 · 编码 · 换行符 · Shell · 终端尺寸
 *
 * Git 分支的获取方式：在活动会话上跑一次 `git rev-parse --abbrev-ref HEAD`。
 * 不能每次渲染都问，所以按 sessionId 缓存，并在切换活动会话时才重查。
 * 非 Git 目录 / 未连接时静默不显示 —— 这里不该出现「not a git repository」这种噪音。
 *
 * 常量与传输聚合见 ./statusBar/statusMeta，串口段与波特率菜单见 ./statusBar/SerialSegment。
 */
export function StatusBar(): React.JSX.Element {
  const { t } = useI18n()
  const activeId = useSessionStore((s) => s.activeId)
  // 只订阅当前会话本身；旧写法会在任意会话变化时重跑 find
  const session = useSessionById(activeId)
  const count = useSessionStore((s) => s.sessions.length)
  // 延迟单独从 latencyById 取：只有这里会因延迟变化重渲染，
  // 不会像旧实现那样把整个 sessions 数组换掉、连带终端全量重跑
  const latencyMs = useSessionStore((s) => (s.activeId ? s.latencyById[s.activeId] : undefined))
  const savedCount = useConnectionStore((s) => s.connections.length)
  // 只订阅聚合标量，不订阅 transfers 数组本身：进度事件每 150ms 重建数组，
  // 订阅数组会让这个常驻组件跟着每秒重渲染 6.7 次（详见 summarizeTransfers 注释）
  const transfer = useSftpStore(
    useShallow((s): TransferSummary => {
      const list = s.transfers
      if (list.length === 0) return IDLE
      return summarizeTransfers(list)
    })
  )
  const showDock = useSftpStore((s) => s.showDock)
  const reconnect = useSessionStore((s) => s.reconnect)
  const tunnelCount = useTunnelStore(
    (s) => Object.values(s.runtimes).filter((r) => r.status === 'active').length
  )
  const metricsCount = useMetricsStore((s) => s.order.length)
  const tftpRunning = useTftpStore((s) => s.server?.running === true)
  const tftpPort = useTftpStore((s) => s.server?.port)
  const tftpSessionId = useTftpStore((s) => s.lastSessionId)

  const sessionId = session?.id ?? null
  const connected = session?.status === 'connected'
  const canReconnect =
    session?.status === 'disconnected' || session?.status === 'error'
  /*
   * trzsz 传输条：只订阅「当前活动会话」那一条状态。
   *
   * 不订阅整个 bySession：别的标签在传大文件时每秒改好几次状态，
   * 状态栏是常驻组件，会跟着白重渲染，而它要显示的只是当前这一格。
   * 没在传时返回 undefined —— zustand 用 === 比较，
   * 于是别的会话的更新不会惊动这里。
   */
  const trzsz = useTrzszStore((s) => (sessionId ? s.bySession[sessionId] : undefined))
  const [branch, setBranch] = useState<string | null>(null)
  const [copiedTarget, setCopiedTarget] = useState(false)
  const baudMenu = useBaudMenu()
  const copyTimerRef = useRef<number | null>(null)

  /* ---------- Git 分支：活动会话变更或有连接时查一次 ---------- */
  useEffect(() => {
    // 只对 SSH 有意义：串口没有 shell，本地终端也没有远端 git 仓库
    if (!sessionId || !connected || !hasRemoteShell(session)) {
      setBranch(null)
      return
    }
    let cancelled = false
    void call(window.api.exec.run(sessionId, 'git rev-parse --abbrev-ref HEAD 2>/dev/null'), {
      silent: true
    }).then((res) => {
      if (cancelled) return
      // call() 已经解包出 SshExecResult，失败时为 null
      const name = res?.stdout.trim() ?? ''
      // HEAD 游离态会返回 "HEAD"，此时不显示分支名（没有信息量）
      setBranch(name && name !== 'HEAD' ? name : null)
    })
    return () => {
      cancelled = true
    }
    // session?.kind 也要进依赖：串口/SSH 之间切换时不能复用上一份分支名
  }, [sessionId, connected, session])

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const copyTarget = (): void => {
    if (!session) return
    void window.api.clip.write(session.target).then((res) => {
      // IPC 失败不会 reject，只看 resolve 会误亮绿勾
      if (!res.ok) return
      setCopiedTarget(true)
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = window.setTimeout(() => setCopiedTarget(false), 1200)
    })
  }

  const openTftpOwner = (): void => {
    if (!tftpSessionId) return
    const exists = useSessionStore.getState().sessions.some((s) => s.id === tftpSessionId)
    if (!exists) return
    /*
     * 编辑器文件标签和大日志是覆盖在终端之上的全局视图，不属于某个会话。
     * 只切后台活动会话不会让它们消失，画面仍被遮住，看起来像点了没反应。
     */
    const sftp = useSftpStore.getState()
    sftp.closeLargeLog()
    sftp.clearActiveWorkspaceFileTab()
    useSessionStore.getState().setActive(tftpSessionId)
  }

  const { activeCount, activePct, firstDirection } = transfer

  return (
    <footer className="statusbar glass-chrome">
      {/*
        * ---------- 左：SSH 状态 + Git 分支 ----------
        */}
      {session ? (
        <>
          {canReconnect ? (
            <button
              type="button"
              className="flex items-center gap-1.5 rounded-full px-1.5 py-px text-ink-2 transition-colors duration-fast hover:bg-hover hover:text-ink"
              title={t('common.status.clickReconnect')}
              onClick={() => reconnect(session.id)}
            >
              <StatusDot tone={STATUS_TONE[session.status]} pulse={session.status === 'connecting'} />
              <span>{t(STATUS_TEXT_KEY[session.status])}</span>
            </button>
          ) : (
            <span
              className={cn(
                'flex items-center gap-1.5',
                connected && 'rounded-full bg-accent/10 px-1.5 py-px text-accent'
              )}
            >
              <StatusDot tone={STATUS_TONE[session.status]} pulse={session.status === 'connecting'} />
              <span className={cn(connected ? 'font-medium text-accent' : 'text-ink-2')}>
                {session.phase && PHASE_LABEL_KEY[session.phase]
                  ? t(PHASE_LABEL_KEY[session.phase])
                  : t(STATUS_TEXT_KEY[session.status])}
              </span>
            </span>
          )}

          <Sep />

          <button
            type="button"
            className="flex min-w-0 items-center gap-1 rounded-sm px-0.5 text-ink-2 transition-colors duration-fast hover:bg-hover hover:text-ink"
            title={t('common.status.copyTarget')}
            onClick={copyTarget}
          >
            <CircleDot size={10} className="text-ink-3" />
            <span className="max-w-[180px] truncate">{session.target}</span>
            {copiedTarget ? (
              <Check size={10} className="shrink-0 text-success" />
            ) : (
              <Copy size={10} className="shrink-0 text-ink-3" />
            )}
          </button>

          {latencyMs !== undefined && connected && (
            <>
              <Sep />
              <span className={cn('font-mono tabular-nums', LATENCY_CLS[latencyLevel(latencyMs)])}>
                {latencyMs} ms
              </span>
            </>
          )}

          {branch && (
            <>
              <Sep />
              <span className="flex min-w-0 items-center gap-1 text-ink-2">
                <GitBranch size={10} className="shrink-0 text-ink-3" />
                <span className="max-w-[140px] truncate font-mono">{branch}</span>
              </span>
            </>
          )}
        </>
      ) : (
        <span className="flex items-center gap-1.5">
          <Unplug size={11} />
          {t('common.status.unconnected')}
          {savedCount > 0 && (
            <span className="text-ink-3/80">
              {t('common.status.savedConnections', { count: savedCount })}
            </span>
          )}
        </span>
      )}

      <span className="flex-1" />

      {tunnelCount > 0 && (
        <>
          <button
            type="button"
            className="flex items-center gap-1 rounded-sm px-1 py-0.5 text-ink-2 transition-colors duration-fast hover:bg-hover hover:text-ink"
            title={t('common.status.activeTunnels', { count: tunnelCount })}
            onClick={() => useLayoutStore.getState().setActivityView('tunnels')}
          >
            <Cable size={10} />
            <span className="tabular-nums">{tunnelCount}</span>
          </button>
          <Sep />
        </>
      )}

      {metricsCount > 0 && (
        <>
          <button
            type="button"
            className="flex items-center gap-1 rounded-sm px-1 py-0.5 text-ink-2 transition-colors duration-fast hover:bg-hover hover:text-ink"
            title={t('common.status.monitoring', { count: metricsCount })}
            onClick={() => {
              openPanel('metrics')
            }}
          >
            <Gauge size={10} />
            <span className="tabular-nums">{metricsCount}</span>
          </button>
          <Sep />
        </>
      )}

      {tftpRunning && (
        <>
          <button
            type="button"
            className="flex items-center gap-1 rounded-sm px-1 py-0.5 text-ink-2 transition-colors duration-fast hover:bg-hover hover:text-ink"
            title={t('common.status.tftpRunning', { port: tftpPort ?? 69 })}
            onClick={openTftpOwner}
          >
            <Radio size={10} />
            <span>TFTP</span>
          </button>
          <Sep />
        </>
      )}

      {/*
        * ---------- 右：传输 · 编码 · 换行 · Shell · 尺寸 ----------
        */}
      {activeCount > 0 && (
        <>
          <button
            className="flex items-center gap-1 rounded-sm px-1 py-0.5 text-accent transition-colors duration-fast hover:bg-hover"
            title={t('common.status.viewTransfers')}
            onClick={showDock}
          >
            {firstDirection === 'upload' ? (
              <ArrowUpFromLine size={10} />
            ) : (
              <ArrowDownToLine size={10} />
            )}
            <span className="tabular-nums">
              {t('common.status.transferProgress', { count: activeCount, pct: activePct })}
            </span>
          </button>
          <Sep />
        </>
      )}

      {trzsz && (
        <>
          <span
            className="flex min-w-0 items-center gap-1 text-accent"
            title={
              trzsz.file
                ? t('common.status.trzszReceiving', { file: trzsz.file })
                : t('common.status.trzszActive')
            }
          >
            <FolderInput size={10} className="shrink-0" />
            <span className="max-w-[160px] truncate">{trzsz.file ?? 'trzsz'}</span>
            {trzsz.percent !== undefined && (
              <span className="tabular-nums">{trzsz.percent}%</span>
            )}
          </span>
          <Sep />
        </>
      )}

      {count > 1 && (
        <>
          <span className="tabular-nums">{t('common.status.sessionCount', { count })}</span>
          <Sep />
        </>
      )}

      {session?.kind === 'serial' ? (
        <SerialSegment session={session} connected={connected} menu={baudMenu} />
      ) : session && isLocalSession(session) ? (
        <>
          <span className="rounded-sm bg-chrome px-1.5 py-px font-mono text-3xs font-medium text-ink-2">
            {session.shell?.label ?? 'Local'}
          </span>
          <Sep />
          <span>UTF-8</span>
          <Sep />
          <span className="font-mono tabular-nums">
            {session.cols}×{session.rows}
          </span>
        </>
      ) : session ? (
        <>
          <span className="rounded-sm bg-chrome px-1.5 py-px font-mono text-3xs font-medium text-ink-2">
            SSH
          </span>
          <Sep />
          <span>UTF-8</span>
          <Sep />
          <span className="font-mono tabular-nums">
            {session.cols}×{session.rows}
          </span>
        </>
      ) : (
        <span className="font-medium tracking-[-0.01em] text-ink-3">Portix</span>
      )}
    </footer>
  )
}
