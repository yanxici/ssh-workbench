/**
 * 传输浮层的纯辅助函数：状态判定、百分比、剩余时间与文案、结束后定位。
 * 从 TransferProgressDock 拆出，供浮层主体与单行 TransferRow 共用。
 */

import type { TransferTask } from '@shared/types'
import { useSftpStore } from '@/stores/sftpStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useToastStore } from '@/stores/toastStore'
import { formatBytes } from '@/lib/utils'
import { closePanelsExcept } from '@/lib/panels'
import { tNow } from '@/i18n'

/** 超过该大小或持续该时长，才认为值得弹出进度浮层（避免小文件一闪而过） */
export const LONG_TASK_BYTES = 8 * 1024 * 1024
export const LONG_TASK_MS = 1200

/*
 * 传输列表硬上限（阶段 3）。原实现无上限：批量上传 500 个文件就挂 500 行 DOM，
 * 每行都订阅进度事件并参与重排。200 覆盖「一次批量传一个目录」的常见规模。
 * 超出部分不渲染行，但底部汇总数字仍按全量统计（用户看到的进度是对的）。
 */
export const MAX_TRANSFERS = 200

/** 仍在队列里的状态（paused 不是终态，计时清空时必须算作活动） */
const LIVE: TransferTask['status'][] = ['pending', 'running', 'paused']

export function isLive(task: TransferTask): boolean {
  return LIVE.includes(task.status)
}

export function fileName(p: string): string {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p
}

/**
 * 结束后定位到文件。
 *
 * 下载直接调系统的「在文件夹中显示」；上传没有本机路径，
 * 打开该连接的文件管理面板并进入远端目录 —— 主进程那条 openDir
 * 只认本机路径，所以远端定位走渲染层的 navRemote。
 */
export async function revealTask(task: TransferTask): Promise<void> {
  if (task.direction === 'download') {
    await window.api.transfer.reveal(task.localPath).catch(() => undefined)
    return
  }
  const dir = task.remotePath.slice(0, task.remotePath.lastIndexOf('/')) || '/'
  const session = useSessionStore
    .getState()
    .sessions.find((s) => s.id === task.sessionId && s.status === 'connected')
  if (!session) {
    useToastStore.getState().push({
      kind: 'warning',
      title: tNow('files.ui.transfer.disconnected'),
      detail: tNow('files.ui.transfer.reconnectToOpenRemote')
    })
    return
  }
  // 互斥：浮层里点定位时，底下可能还开着传输记录/固件等面板，不关就看不见文件面板
  closePanelsExcept('sftp')
  await useSftpStore.getState().openFor(session.id, session.target)
  await useSftpStore.getState().navRemote(dir)
}

export function taskPercent(task: TransferTask): number {
  if (task.status === 'done') return 100
  if (task.total <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((task.transferred / task.total) * 100)))
}

function etaText(task: TransferTask): string | null {
  if (task.status !== 'running' || !task.speedBps || task.speedBps <= 0) return null
  if (task.total <= 0 || task.transferred >= task.total) return null
  const seconds = (task.total - task.transferred) / task.speedBps
  if (!Number.isFinite(seconds) || seconds <= 0) return null
  if (seconds < 60) return tNow('files.ui.dock.etaSec', { s: Math.max(1, Math.round(seconds)) })
  if (seconds < 3600) {
    return tNow('files.ui.dock.etaMinSec', {
      m: Math.floor(seconds / 60),
      s: Math.round(seconds % 60)
    })
  }
  return tNow('files.ui.dock.etaHourMin', {
    h: Math.floor(seconds / 3600),
    m: Math.round((seconds % 3600) / 60)
  })
}

/** 传输量文案：字节任务与目录任务（文件数）分开表达 */
export function amountText(task: TransferTask): { left: string; right: string } {
  if (task.unit === 'files') {
    if (task.total <= 0) {
      return {
        left:
          task.status === 'running'
            ? tNow('files.ui.dock.scanningDirs')
            : tNow('files.ui.dock.waitingStart'),
        right: ''
      }
    }
    return {
      left: tNow('files.ui.transfer.filesCount', {
        done: Math.min(task.transferred, task.total),
        total: task.total
      }),
      right: task.status === 'running' ? etaText(task) ?? '' : ''
    }
  }
  if (task.total <= 0) {
    return {
      left: task.transferred > 0 ? formatBytes(task.transferred) : tNow('files.ui.dock.waitingStart'),
      right: task.status === 'running' ? tNow('files.ui.dock.calculating') : ''
    }
  }
  return {
    left: `${formatBytes(task.transferred)} / ${formatBytes(task.total)}`,
    right:
      task.status === 'running'
        ? [task.speedBps ? `${formatBytes(task.speedBps)}/s` : null, etaText(task)]
            .filter(Boolean)
            .join(' · ')
        : task.status === 'paused'
          ? tNow('files.ui.dock.pausedResumeHint')
          : ''
  }
}

export function statusText(task: TransferTask): string {
  if (task.status === 'pending') return tNow('files.ui.transfer.status.pending')
  if (task.status === 'running') return `${taskPercent(task)}%`
  if (task.status === 'paused') return tNow('files.ui.transfer.status.paused')
  if (task.status === 'done') return tNow('files.ui.transfer.status.done')
  if (task.status === 'canceled') return tNow('files.ui.transfer.status.canceled')
  return tNow('files.ui.transfer.status.error')
}
