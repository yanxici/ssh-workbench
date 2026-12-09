import type * as React from 'react'
/**
 * 全局传输进度浮层。
 *
 * 文件树 / 双栏面板 / 拖拽触发的上传下载都走同一条 SFTP 队列，这里统一展示：
 * - 右下角常驻（不依赖文件管理面板是否打开），新任务开始时自动重新出现；
 * - 单文件显示字节进度、实时速度与剩余时间，长文件一眼能看出还要多久；
 * - 目录传输按"已完成文件数 / 总文件数"显示，不把文件数误当字节数；
 * - 每个任务都能暂停 / 继续 / 终止：主进程在分块边界检查控制标志，
 *   终止后本地半截文件会被清理；
 * - 全部结束后保留几秒再自动消失，失败记录保留更久，可单条移除；
 * - 折叠后仍保留总进度条，底部状态栏另有入口。
 *
 * 纯辅助函数在 transferDock/taskHelpers，单行渲染在 transferDock/TransferRow。
 */

import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, Loader2, X } from 'lucide-react'
import { useSftpStore } from '@/stores/sftpStore'
import { cn } from '@/lib/utils'
import { useI18n } from '@/i18n'
import {
  LONG_TASK_BYTES,
  LONG_TASK_MS,
  MAX_TRANSFERS,
  isLive,
  taskPercent
} from './transferDock/taskHelpers'
import { TransferRow } from './transferDock/TransferRow'

export function TransferProgressDock(): React.JSX.Element | null {
  const { t } = useI18n()
  const transfers = useSftpStore((s) => s.transfers)
  const collapsed = useSftpStore((s) => s.dockCollapsed)
  const closed = useSftpStore((s) => s.dockClosed)
  const setCollapsed = useSftpStore((s) => s.setDockCollapsed)
  const closeDock = useSftpStore((s) => s.closeDock)
  const clearFinished = useSftpStore((s) => s.clearFinished)
  const dismissTask = useSftpStore((s) => s.dismissTask)

  /** 是否已经见过"值得展示"的传输（长文件或持续超过 1.2 秒） */
  const [worthShowing, setWorthShowing] = useState(false)

  const active = transfers.filter(isLive)
  const failed = transfers.filter((t) => t.status === 'error')
  const done = transfers.filter((t) => t.status === 'done')
  const pausedCount = transfers.filter((t) => t.status === 'paused').length

  // 总进度按"已完成量 / 总已知量"加权：排队中(total 未知)的任务不会把比例拉到 0%，
  // 也不会出现主文件 57% 而标题写 28% 的割裂感。
  const knownTotal = active.reduce((sum, t) => sum + (t.total > 0 ? t.total : 0), 0)
  const knownDone = active.reduce(
    (sum, t) => sum + (t.total > 0 ? Math.min(t.transferred, t.total) : 0),
    0
  )
  const overall =
    knownTotal > 0
      ? Math.round((knownDone / knownTotal) * 100)
      : active.length > 0
        ? Math.round(
            (active.reduce((sum, t) => sum + taskPercent(t) / 100, 0) / active.length) * 100
          )
        : 100

  // 大文件立即展示；小文件若拖过 1.2 秒也展示（说明网络慢，用户需要看到进度）
  useEffect(() => {
    if (worthShowing) return
    if (transfers.length === 0) return
    const now = Date.now()
    const isLong = transfers.some((t) => isLive(t) && (t.total >= LONG_TASK_BYTES || now - t.startedAt >= LONG_TASK_MS))
    if (isLong) {
      setWorthShowing(true)
      return
    }
    const pending = transfers.filter(isLive)
    if (pending.length === 0) return
    const remain = Math.min(
      ...pending.map((t) => Math.max(0, LONG_TASK_MS - (Date.now() - t.startedAt)))
    )
    const timer = setTimeout(() => setWorthShowing(true), remain)
    return () => clearTimeout(timer)
  }, [transfers, worthShowing])

  useEffect(() => {
    if (transfers.length === 0) setWorthShowing(false)
  }, [transfers])

  // 全部结束后自动收起：成功保留 5 秒，失败保留 12 秒方便看原因。
  // 暂停中的任务不算结束，否则浮层会在暂停期间自己消失。
  useEffect(() => {
    if (transfers.length === 0) return
    if (transfers.some(isLive)) return
    const t = setTimeout(
      () => clearFinished(),
      transfers.some((x) => x.status === 'error') ? 12000 : 5000
    )
    return () => clearTimeout(t)
  }, [transfers, clearFinished])

  if (closed) return null
  if (transfers.length === 0) return null
  // 小文件速传不弹层，避免进度条一闪而过
  if (!worthShowing && active.length === 0) return null

  const finished = active.length === 0

  return (
    <div
      className={cn(
        'fixed bottom-[calc(var(--size-statusbar)+8px)] right-3 z-[35] animate-slide-up',
        collapsed ? 'w-[248px]' : 'w-[380px] max-w-[calc(100vw-24px)]'
      )}
    >
      <div className="overflow-hidden rounded-lg border border-edge bg-panel shadow-pop">
        {/*
         * 标题栏：点击折叠 / 展开
         */}
        <div className="flex items-center gap-2 px-2.5 py-1.5">
          <button
            className="flex min-w-0 flex-1 items-center gap-2 text-left"
            title={collapsed ? t('files.ui.dock.expand') : t('files.ui.dock.collapse')}
            onClick={() => setCollapsed(!collapsed)}
          >
            {active.length > 0 ? (
              <Loader2
                size={14}
                className={cn(
                  'shrink-0 text-accent',
                  pausedCount === active.length ? '' : 'animate-spin'
                )}
              />
            ) : failed.length > 0 ? (
              <AlertTriangle size={14} className="shrink-0 animate-pop-in text-danger" />
            ) : (
              <CheckCircle2 size={14} className="shrink-0 animate-pop-in text-success" />
            )}
            <span className="shrink-0 text-xs font-semibold">
              {active.length > 0
                ? pausedCount === active.length
                  ? t('files.ui.transfer.status.paused')
                  : t('files.ui.dock.transferring')
                : failed.length > 0
                  ? t('files.ui.dock.failedTitle')
                  : t('files.ui.dock.doneTitle')}
            </span>
            {active.length > 0 ? (
              <span className="truncate text-2xs text-ink-3">
                {t('files.ui.dock.activeSummary', { count: active.length, pct: overall })}
                {pausedCount > 0 && pausedCount < active.length
                  ? t('files.ui.dock.pausedSuffix', { count: pausedCount })
                  : ''}
              </span>
            ) : (
              <span className="truncate text-2xs text-ink-3">
                {t('files.ui.dock.doneSummary', { count: done.length })}
                {failed.length > 0 ? t('files.ui.dock.failedSuffix', { count: failed.length }) : ''}
              </span>
            )}
            <span className="flex-1" />
            <ChevronDown
              size={13}
              className={cn('chev-rot shrink-0 text-ink-3', collapsed && 'rotate-180')}
            />
          </button>
          <button
            className="btn-icon h-5 w-5 shrink-0"
            title={active.length > 0 ? t('files.ui.dock.hideHint') : t('files.ui.close')}
            onClick={closeDock}
          >
            <X size={12} />
          </button>
        </div>

        {/*
         * 总进度：折叠时也保留，保证任何状态下都能看到长文件进度
         */}
        {active.length > 0 && (
          <div className="h-1.5 bg-raised">
            <div
              className={cn(
                'h-full rounded-r-full transition-[width] duration-150',
                pausedCount === active.length ? 'bg-ink-3' : 'bg-accent'
              )}
              style={{ width: `${Math.max(overall, 1)}%` }}
            />
          </div>
        )}

        {!collapsed && (
          <div className="motion-reveal scroll-thin max-h-[248px] space-y-1 overflow-y-auto border-t border-edge-soft p-1.5">
            {transfers.slice(0, MAX_TRANSFERS).map((task) => (
              <TransferRow key={task.id} task={task} onDismiss={() => dismissTask(task.id)} />
            ))}
          </div>
        )}

        {!collapsed && finished && (
          <div className="flex items-center gap-2 border-t border-edge-soft px-2.5 py-1">
            <span className="flex-1 text-2xs text-ink-3">{t('files.ui.dock.queueFinished')}</span>
            <button
              className="text-2xs text-ink-3 transition-colors hover:text-ink"
              onClick={clearFinished}
            >
              {t('files.ui.dock.clearFinished')}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
