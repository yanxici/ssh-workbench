import type * as React from 'react'
import { FileUp } from 'lucide-react'
import { formatBytes } from '@/lib/utils'
import { useI18n } from '@/i18n'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useSftpStore } from '@/stores/sftpStore'
import { StepCard } from './StepCard'

/** ① 选择固件 */
export function StepSelectFile(): React.JSX.Element {
  const { t } = useI18n()
  const file = useFirmwareStore((s) => s.file)
  return (
    <StepCard index={1} title={t('panel.firmware.step1Title')} status={file ? 'done' : 'todo'}>
      <div className="flex flex-wrap items-center gap-2">
        <button className="btn h-7 px-3 text-xs" onClick={() => void useFirmwareStore.getState().pickFile()}>
          <FileUp size={12} />
          {file ? t('panel.firmware.reselect') : t('panel.firmware.browseFile')}
        </button>
        {file && (
          <span className="min-w-0 text-xs text-ink-2">
            <span className="font-medium">{file.name}</span>
            <span className="ml-2 font-mono text-2xs text-ink-3">
              {formatBytes(file.size)} · {file.path}
            </span>
          </span>
        )}
      </div>
    </StepCard>
  )
}

/** ② 上传 */
export function StepUpload(): React.JSX.Element {
  const { t } = useI18n()
  const file = useFirmwareStore((s) => s.file)
  const remoteDir = useFirmwareStore((s) => s.remoteDir)
  const uploadTaskId = useFirmwareStore((s) => s.uploadTaskId)
  const uploadedPath = useFirmwareStore((s) => s.uploadedPath)
  const uploading = useFirmwareStore((s) => s.uploading)

  const transfers = useSftpStore((s) => s.transfers)
  const task = transfers.find((t) => t.id === uploadTaskId)

  /*
   * 上传完成 → 记录远端路径这条链路已移到 sftpStore.applyProgress：
   * 面板关掉（含按 Esc）后组件内 useEffect 不再运行，上传完成态会永久丢失；
   * 而且组件里无法只在「本轮」触发，重传时会把旧固件路径复活。
   */

  const pct = task && task.total > 0 ? Math.round((task.transferred / task.total) * 100) : 0

  return (
    <StepCard
      index={2}
      title={t('panel.firmware.step2Title')}
      hint={t('panel.firmware.step2Hint')}
      status={uploadedPath ? 'done' : uploading || (task && task.status === 'running') ? 'doing' : 'todo'}
    >
      <div className="flex items-center gap-2">
        <span className="shrink-0 text-2xs text-ink-3">{t('panel.firmware.uploadDir')}</span>
        <input
          className="input h-7 w-[220px] font-mono"
          value={remoteDir}
          onChange={(e) => useFirmwareStore.getState().setRemoteDir(e.target.value)}
          placeholder="/tmp"
        />
        <button
          className="btn h-7 px-3 text-xs"
          disabled={!file || uploading || task?.status === 'running'}
          onClick={() => void useFirmwareStore.getState().startUpload()}
        >
          <FileUp size={12} />
          {t('panel.firmware.startUpload')}
        </button>
        {uploadedPath && (
          <span className="min-w-0 flex-1 truncate font-mono text-2xs text-success">
            {t('panel.firmware.uploadedAt', { path: uploadedPath })}
          </span>
        )}
      </div>

      {task && (task.status === 'running' || task.status === 'pending') && (
        <div className="mt-2 flex items-center gap-2">
          <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-raised">
            <div className="h-full bg-accent transition-[width] duration-150" style={{ width: `${pct}%` }} />
          </div>
          <span className="shrink-0 font-mono text-2xs text-ink-3">
            {pct}%{task.speedBps ? ` · ${formatBytes(task.speedBps)}/s` : ''}
          </span>
        </div>
      )}
      {task?.status === 'error' && (
        <div className="mt-2 text-2xs text-danger">
          {t('panel.firmware.uploadFailed', { error: task.error ?? '' })}
        </div>
      )}
    </StepCard>
  )
}
