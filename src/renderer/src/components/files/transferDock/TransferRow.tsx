import type * as React from 'react'
/**
 * 传输浮层中的单个任务行：名称、状态、暂停/继续/终止、定位与移除、进度条与续传提示。
 * 从 TransferProgressDock 拆出，DOM 结构与样式保持原样。
 */

import {
  ArrowDownToLine,
  ArrowUpFromLine,
  Ban,
  Pause,
  Play,
  RefreshCw,
  FolderOpen,
  X
} from 'lucide-react'
import type { TransferTask } from '@shared/types'
import { useSftpStore } from '@/stores/sftpStore'
import { cn } from '@/lib/utils'
import { withMinVisible } from '@/lib/progress'
import { ProgressBar, type ProgressTone } from '@/components/ui'
import { useI18n } from '@/i18n'
import { amountText, fileName, isLive, revealTask, statusText, taskPercent } from './taskHelpers'

export function TransferRow({
  task,
  onDismiss
}: {
  task: TransferTask
  onDismiss: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const pauseTask = useSftpStore((s) => s.pauseTask)
  const resumeTask = useSftpStore((s) => s.resumeTask)
  const cancelTask = useSftpStore((s) => s.cancelTask)

  const pct = taskPercent(task)
  const name = fileName(task.direction === 'upload' ? task.localPath : task.remotePath)
  const amount = amountText(task)
  const failed = task.status === 'error'
  const paused = task.status === 'paused'
  const canPause = task.status === 'running'
  const canResume = paused
  const canCancel = isLive(task)

  // 状态色收敛到 ProgressBar 的 4 档：原来 canceled(ink-3/50)、paused(ink-3)、
  // pending(ink-3/60) 三种近乎相同的灰，肉眼分不出，统一为 muted。
  const tone: ProgressTone = failed
    ? 'danger'
    : task.status === 'done'
      ? 'success'
      : task.status === 'pending' || paused || task.status === 'canceled'
        ? 'muted'
        : 'accent'

  return (
    <div className="group rounded-md px-1.5 py-1 transition-colors hover:bg-raised/60">
      <div className="flex items-center gap-1.5">
        {task.direction === 'upload' ? (
          <ArrowUpFromLine size={11} className="shrink-0 text-accent" />
        ) : (
          <ArrowDownToLine size={11} className="shrink-0 text-success" />
        )}
        <span
          className="min-w-0 flex-1 truncate text-2xs text-ink-2"
          title={`${task.direction === 'upload' ? t('files.ui.dock.dirUpload') : t('files.ui.dock.dirDownload')}\n${task.localPath} ⇄ ${task.remotePath}${
            task.error ? `\n${task.error}` : ''
          }${task.note ? `\n${task.note}` : ''}`}
        >
          {name}
        </span>
        <span
          className={cn(
            'shrink-0 font-mono text-2xs',
            failed
              ? 'text-danger'
              : task.status === 'done'
                ? 'text-success'
                : paused
                  ? 'text-warning'
                  : 'text-ink-3'
          )}
        >
          {statusText(task)}
        </span>

        {/*
         * 传输控制：暂停 / 继续 / 终止
         */}
        {canResume && (
          <button
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-hover hover:text-accent"
            title={t('files.ui.dock.resume')}
            onClick={() => void resumeTask(task.id)}
          >
            <Play size={10} />
          </button>
        )}
        {canPause && (
          <button
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-hover hover:text-accent"
            title={t('files.ui.dock.pause')}
            onClick={() => void pauseTask(task.id)}
          >
            <Pause size={10} />
          </button>
        )}
        {canCancel && (
          <button
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors hover:bg-hover hover:text-danger"
            title={t('files.ui.dock.cancel')}
            onClick={() => void cancelTask(task.id)}
          >
            <Ban size={10} />
          </button>
        )}

        {/*
         * 结束后能定位就定位：下载给「在文件管理器中显示」，
         * 上传给「在远端目录打开」。进行中不给 —— 那时文件还没落成成品。
         */}
        {!isLive(task) && (
          <button
            className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 opacity-0 transition-opacity hover:bg-hover hover:text-accent group-hover:opacity-100"
            title={task.direction === 'download' ? t('files.ui.dock.revealLocal') : t('files.ui.dock.openRemote')}
            onClick={() => void revealTask(task)}
          >
            <FolderOpen size={10} />
          </button>
        )}

        <button
          className={cn(
            'shrink-0 text-ink-3 opacity-0 transition-opacity hover:text-ink group-hover:opacity-100',
            isLive(task) ? 'invisible' : ''
          )}
          title={t('files.ui.dock.dismiss')}
          onClick={onDismiss}
        >
          <X size={10} />
        </button>
      </div>

      <ProgressBar
        className="mt-1"
        tone={tone}
        pulse={task.status === 'pending'}
        value={
          task.status === 'done'
            ? 100
            : task.status === 'running'
              ? withMinVisible(pct)
              : pct
        }
      />

      <div className="mt-0.5 flex items-center gap-2 font-mono text-3xs leading-3 text-ink-3">
        <span className="min-w-0 flex-1 truncate">
          {failed ? task.error ?? t('files.ui.dock.failedTitle') : amount.left}
        </span>
        {!failed && amount.right && (
          <span className="shrink-0 whitespace-nowrap">{amount.right}</span>
        )}
      </div>

      {/*
       * 断线续传的实时状态。原来是只写进 title 提示框里 —— 传输卡住时
       * 用户根本不会去 hover，看到的就是「进度条不动了」。必须显式可见。
       */}
      {!failed && task.note && isLive(task) && (
        <div className="mt-0.5 flex items-center gap-1 text-3xs leading-3 text-warning">
          <RefreshCw size={9} className="shrink-0 animate-spin" />
          <span className="min-w-0 flex-1 truncate" title={task.note}>
            {task.note}
          </span>
        </div>
      )}
    </div>
  )
}
