/**
 * 功能面板注册表 —— 9 个面板的唯一数据源。
 *
 * 收口之前同一份定义漂在三处：App.tsx 的 9 个 lazy() 与 openMap、
 * panelPrefetch.ts 的 LOADERS、panels.ts 的 CLOSERS。新增/改名一个面板
 * 要同时改三处，漏一处就是「预加载了但打不开」或「打开了但关不掉」。
 *
 * 这里把「chunk loader / lazy 组件 / 标题 i18n 键 / 打开态读取 / 关闭函数」
 * 放在一条记录里；App 只遍历，不再知道每个面板对应哪个 store。
 * panelPrefetch.ts 与 panels.ts 保留原有导出，内部改为消费本表。
 */
import { lazy, type ComponentType, type LazyExoticComponent } from 'react'
import type { I18nKey } from '@/i18n'
import { useSftpStore } from '@/stores/sftpStore'
import { useDiagStore } from '@/stores/diagStore'
import { useBatchStore } from '@/stores/batchStore'
import { useProfileStore } from '@/stores/profileStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useDiscoveryStore } from '@/stores/discoveryStore'
import { useBackupStore } from '@/stores/backupStore'
import { useTransferStore } from '@/stores/transferStore'

export type PanelId =
  | 'sftp'
  | 'diag'
  | 'batch'
  | 'profile'
  | 'metrics'
  | 'firmware'
  | 'discovery'
  | 'backup'
  | 'transfer'

type PanelModule = Record<string, unknown>
type PanelLoader = () => Promise<PanelModule>
type PanelComponent = ComponentType

export interface PanelDefinition {
  id: PanelId
  /** 面板骨架标题用的 i18n 键（不是已翻译文本，语言切换要即时生效） */
  titleKey: I18nKey
  loader: PanelLoader
  component: LazyExoticComponent<PanelComponent>
  /** 打开态读取：必须是 hook，App 才能随 store 变化重渲染 */
  useOpen: () => boolean
  close: () => void
}

function definePanel(
  id: PanelId,
  titleKey: I18nKey,
  load: PanelLoader,
  exportName: string,
  useOpen: () => boolean,
  close: () => void
): PanelDefinition {
  const component = lazy(async () => {
    const mod = await load()
    const named = mod[exportName] as PanelComponent | undefined
    if (!named) throw new Error(`panel "${id}" missing export "${exportName}"`)
    return { default: named }
  })
  return { id, titleKey, loader: load, component, useOpen, close }
}

export const PANELS: readonly PanelDefinition[] = [
  definePanel(
    'sftp',
    'common.panel.sftp',
    () => import('@/components/files/FileManagerPanel'),
    'FileManagerPanel',
    () => useSftpStore((s) => s.open),
    () => useSftpStore.getState().close()
  ),
  definePanel(
    'diag',
    'common.panel.diag',
    () => import('@/components/diagnostics/DiagnosticsPanel'),
    'DiagnosticsPanel',
    () => useDiagStore((s) => s.panelOpen),
    () => useDiagStore.setState({ panelOpen: false })
  ),
  definePanel(
    'batch',
    'common.panel.batch',
    () => import('@/components/batch/BatchPanel'),
    'BatchPanel',
    () => useBatchStore((s) => s.panelOpen),
    () => useBatchStore.setState({ panelOpen: false })
  ),
  definePanel(
    'profile',
    'common.panel.profile',
    () => import('@/components/profiles/ProfilesPanel'),
    'ProfilesPanel',
    () => useProfileStore((s) => s.panelOpen),
    () => useProfileStore.setState({ panelOpen: false })
  ),
  definePanel(
    'metrics',
    'common.panel.metrics',
    () => import('@/components/metrics/MetricsPanel'),
    'MetricsPanel',
    () => useMetricsStore((s) => s.panelOpen),
    () => useMetricsStore.setState({ panelOpen: false })
  ),
  definePanel(
    'firmware',
    'common.panel.firmware',
    () => import('@/components/firmware/FirmwarePanel'),
    'FirmwarePanel',
    () => useFirmwareStore((s) => s.panelOpen),
    () => useFirmwareStore.setState({ panelOpen: false })
  ),
  definePanel(
    'discovery',
    'common.panel.discovery',
    () => import('@/components/discovery/DiscoveryPanel'),
    'DiscoveryPanel',
    () => useDiscoveryStore((s) => s.panelOpen),
    () => useDiscoveryStore.setState({ panelOpen: false })
  ),
  definePanel(
    'backup',
    'common.panel.backup',
    () => import('@/components/backup/BackupPanel'),
    'BackupPanel',
    () => useBackupStore((s) => s.panelOpen),
    () => useBackupStore.setState({ panelOpen: false })
  ),
  definePanel(
    'transfer',
    'common.panel.transfer',
    () => import('@/components/transfer/TransferPanel'),
    'TransferPanel',
    () => useTransferStore((s) => s.panelOpen),
    () => useTransferStore.setState({ panelOpen: false })
  )
]

export const PANEL_IDS: readonly PanelId[] = PANELS.map((p) => p.id)

export const PANEL_BY_ID: Record<PanelId, PanelDefinition> = PANELS.reduce(
  (acc, panel) => {
    acc[panel.id] = panel
    return acc
  },
  {} as Record<PanelId, PanelDefinition>
)

/**
 * 一次性订阅全部 9 个打开态。
 *
 * 必须是固定的 9 次 hook 调用（不能按数组 map），这里刻意写死；
 * 面板增删时 PANELS 与这里会同时被 TypeScript 提醒。
 */
export function usePanelOpenState(): Record<PanelId, boolean> {
  return {
    sftp: useSftpStore((s) => s.open),
    diag: useDiagStore((s) => s.panelOpen),
    batch: useBatchStore((s) => s.panelOpen),
    profile: useProfileStore((s) => s.panelOpen),
    metrics: useMetricsStore((s) => s.panelOpen),
    firmware: useFirmwareStore((s) => s.panelOpen),
    discovery: useDiscoveryStore((s) => s.panelOpen),
    backup: useBackupStore((s) => s.panelOpen),
    transfer: useTransferStore((s) => s.panelOpen)
  }
}
