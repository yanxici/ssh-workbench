import type * as React from 'react'
import { FolderOpen, FolderTree, Terminal } from 'lucide-react'
import type { ExplorerTabKey } from '@/lib/cwdFollow'
import { useI18n } from '@/i18n'
import { TransferTab } from '../TransferTab'
import { ExplorerTabs } from './ExplorerTabs'

/* ---------- 未连接：引导去连接 ---------- */
export function ExplorerDisconnected({
  serialOnly,
  localOnly = false,
  tab,
  onTabChange,
  onBrowseSessions
}: {
  /**
   * 串口会话走到这里说明它不是 SFTP 会话 —— 串口上跑不了 SFTP，
   * 单独给一句说明，否则用户会以为「连上了但文件面板坏了」。
   */
  serialOnly: boolean
  /** 本地终端同样没有 SFTP，给一句「去用终端/拖文件」的说明，而不是「去连接设备」 */
  localOnly?: boolean
  tab: ExplorerTabKey
  onTabChange: (t: ExplorerTabKey) => void
  onBrowseSessions: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const title = localOnly
    ? t('files.ui.explorer.localTitle')
    : serialOnly
      ? t('files.ui.explorer.serialTitle')
      : t('files.ui.explorer.noSessionTitle')
  const desc = localOnly
    ? t('files.ui.explorer.localDesc')
    : serialOnly
      ? t('files.ui.explorer.serialDesc')
      : t('files.ui.explorer.noSessionDesc')
  const action =
    localOnly || serialOnly ? t('files.ui.explorer.switchSsh') : t('files.ui.explorer.connectDevice')
  return (
    <div className="flex h-full flex-col">
      <div className="panel-head">
        <FolderTree size={13} className="shrink-0 text-ink-3" />
        <span className="panel-title">{t('files.ui.title')}</span>
        <span className="flex-1" />
      </div>
      <ExplorerTabs tab={tab} onChange={onTabChange} />
      {/*
       * 传输记录不依赖会话：没连设备时照样能查上一批文件落在哪儿
       */}
      {tab === 'transfer' && <TransferTab />}
      {tab !== 'transfer' && (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 px-5 text-center">
          <FolderOpen size={26} className="text-ink-3/60" />
          <div className="text-xs font-medium text-ink-2">{title}</div>
          <div className="text-2xs leading-relaxed text-ink-3">{desc}</div>
          <button className="btn btn-primary mt-1 h-7 px-3 text-2xs" onClick={onBrowseSessions}>
            <Terminal size={12} />
            {action}
          </button>
        </div>
      )}
    </div>
  )
}
