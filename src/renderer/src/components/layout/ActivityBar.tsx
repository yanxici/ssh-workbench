import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  Archive,
  ArrowUpDown,
  BookUser,
  Boxes,
  Cable,
  FolderTree,
  Gauge,
  History,
  Play,
  Radar,
  Rocket,
  Settings,
  ScrollText,
  TerminalSquare,
  Wrench
} from 'lucide-react'
import { useLayoutStore, type ActivityView } from '@/stores/layoutStore'
import { useDiagStore } from '@/stores/diagStore'
import { useBatchStore } from '@/stores/batchStore'
import { useProfileStore } from '@/stores/profileStore'
import { useMetricsStore } from '@/stores/metricsStore'
import { useFirmwareStore } from '@/stores/firmwareStore'
import { useDiscoveryStore } from '@/stores/discoveryStore'
import { useBackupStore } from '@/stores/backupStore'
import { useTransferStore } from '@/stores/transferStore'
import { useTftpStore } from '@/stores/tftpStore'
import { useTunnelStore } from '@/stores/tunnelStore'
import { cn } from '@/lib/utils'
import { prefetchPanelsIdle } from '@/lib/panelPrefetch'
import { useI18n, type I18nKey } from '@/i18n'

let toolsPrefetched = false

/**
 * 左侧活动栏（44px，图标竖排）。
 *
 * 交互：点已激活的条目 = 收起/展开侧栏；点其它条目 = 切换视图并展开。
 * 视觉：激活项左侧 2px 品牌色指示线（16px 高，不顶满整格）+ 低透明微底 +
 * 图标描边加粗一档。**不改 box-shadow、不做缩放**，因为指示线本身已经足够
 * 表达状态，加阴影会在浅色底上显脏。
 *
 * 宽度从 48 收到 44：与 36px 标题栏一起构成「窄轨外壳」，横向留给内容更多，
 * 图标 19px 在 44px 轨道里仍然左右各留 12px 呼吸区。
 *
 * 为什么没有「常用命令」这一项：命令栏已经常驻在窗口右侧了。
 * 再从活动栏切一个「常用命令」视图出来，等于同一个东西两个入口，
 * 而且切过去会让左侧的连接列表消失 —— 执行命令时最常做的正是
 * 「瞄一眼主机名」，不该为此多切一次。
 *
 * 为什么把「工具」单列一个：诊断 / 批量 / 固件这些是重面板，用底部图标
 * 会跟主视图混在一起；放进一个 Wrench 入口，点开后是一列弹层入口，
 * 活动栏就能保持 5 个主视图 + 1 个工具入口的克制数量。
 */

const MAIN_ITEMS: Array<{ view: ActivityView; labelKey: I18nKey; icon: typeof FolderTree }> = [
  { view: 'connections', labelKey: 'common.activity.connections', icon: TerminalSquare },
  { view: 'files', labelKey: 'common.activity.files', icon: FolderTree },
  { view: 'history', labelKey: 'common.activity.history', icon: History },
  { view: 'logs', labelKey: 'common.activity.logs', icon: ScrollText },
  { view: 'tunnels', labelKey: 'common.activity.tunnels', icon: Cable }
]

export function ActivityBar(): React.JSX.Element {
  const { t } = useI18n()
  const activityView = useLayoutStore((s) => s.activityView)
  const sidebarVisible = useLayoutStore((s) => s.sidebarVisible)
  const commandRailVisible = useLayoutStore((s) => s.commandRailVisible)
  const toggleActivityView = useLayoutStore((s) => s.toggleActivityView)
  const toggleCommandRail = useLayoutStore((s) => s.toggleCommandRail)
  const setSettingsOpen = useLayoutStore((s) => s.setSettingsOpen)

  const diagOpen = useDiagStore((s) => s.panelOpen)
  const batchOpen = useBatchStore((s) => s.panelOpen)
  const profileOpen = useProfileStore((s) => s.panelOpen)
  const metricsOpen = useMetricsStore((s) => s.panelOpen)
  const firmwareOpen = useFirmwareStore((s) => s.panelOpen)
  const discoveryOpen = useDiscoveryStore((s) => s.panelOpen)
  const backupOpen = useBackupStore((s) => s.panelOpen)
  const transferOpen = useTransferStore((s) => s.panelOpen)
  const activeTunnelCount = useTunnelStore(
    (s) => Object.values(s.runtimes).filter((r) => r.status === 'active').length
  )

  /** 任一工具面板打开时，「工具」入口也要点亮 */
  const toolsActive =
    diagOpen ||
    batchOpen ||
    profileOpen ||
    metricsOpen ||
    firmwareOpen ||
    discoveryOpen ||
    backupOpen ||
    transferOpen

  return (
    <nav
      aria-label={t('common.activity.navLabel')}
      className="flex w-11 shrink-0 flex-col items-stretch border-r border-edge bg-chrome"
    >
      {MAIN_ITEMS.map(({ view, labelKey, icon: Icon }) => {
        const label = t(labelKey)
        const active = activityView === view && sidebarVisible
        return (
          <button
            key={view}
            data-activity={view}
            className={cn('activity-item', active && 'activity-item-active')}
            title={active ? t('common.activity.collapseHint', { label }) : label}
            aria-label={label}
            aria-pressed={active}
            onClick={() => toggleActivityView(view)}
          >
            {/*
              * 激活指示线：2px 品牌色，绝对定位贴在左沿（不占布局宽度）。
              * 用 inset-y-0 + my-auto 而不是 top-1/2 + -translate-y-1/2：活动栏有几何禁令，
              * 静态居中也不引入 transform，且不写死像素偏移。
              */}
            {active && (
              <span className="pointer-events-none absolute inset-y-0 left-0 my-auto h-4 w-0.5 rounded-r bg-brand" />
            )}
            <span
              className={cn(
                'relative flex h-8 w-8 items-center justify-center rounded-md border transition-colors duration-150',
                active
                  ? 'border-edge/80 bg-app text-accent dark:bg-raised'
                  : 'border-transparent bg-transparent'
              )}
            >
              <Icon size={17} strokeWidth={active ? 2.1 : 1.7} />
              {view === 'tunnels' && activeTunnelCount > 0 && (
                <span className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-success" />
              )}
            </span>
          </button>
        )
      })}

      <span className="mx-3 my-1 h-px shrink-0 bg-edge-soft" />

      {/*
        * 工具：点开是弹层入口列表，而不是又一屏内容
        */}
      <ToolsButton active={toolsActive} />

      <div className="flex-1" />

      {/*
        * 第二道分组线：上方是「工具」，下方是常驻的全局入口（命令栏 / 设置）
        */}
      <span className="mx-3 my-1 h-px shrink-0 bg-edge-soft" />

      {/*
        * 命令栏开关：命令栏有自己头部的关闭按钮，但收起之后那个按钮也跟着没了，
        * 所以活动栏底部必须留一个常驻入口，否则收起后无法再打开。
        */}
      <button
        data-activity="command-rail"
        className={cn('activity-item', commandRailVisible && 'activity-item-active')}
        title={
          commandRailVisible
            ? t('common.activity.commandRailCollapse')
            : t('common.activity.commandRailExpand')
        }
        aria-label={t('common.activity.commandRail')}
        aria-pressed={commandRailVisible}
        onClick={() => toggleCommandRail()}
      >
        {commandRailVisible && (
          <span className="pointer-events-none absolute inset-y-0 left-0 my-auto h-4 w-0.5 rounded-r bg-brand" />
        )}
        <span
          className={cn(
            'flex h-8 w-8 items-center justify-center rounded-md border transition-colors duration-150',
            commandRailVisible
              ? 'border-edge/80 bg-app text-accent dark:bg-raised'
              : 'border-transparent bg-transparent'
          )}
        >
          <Play size={17} strokeWidth={commandRailVisible ? 2.1 : 1.7} />
        </span>
      </button>

      <button
        className="activity-item"
        title={t('common.activity.settingsTitle')}
        aria-label={t('common.activity.settings')}
        onClick={() => setSettingsOpen(true)}
      >
        <span className="flex h-8 w-8 items-center justify-center rounded-md">
          <Settings size={17} strokeWidth={1.7} />
        </span>
      </button>
    </nav>
  )
}

/** 工具入口：悬浮出列表，避免在 48px 宽的竖条里塞二级菜单 */
function ToolsButton({ active }: { active: boolean }): React.JSX.Element {
  const { t } = useI18n()
  const diagRunning = useDiagStore((s) => s.running)
  const batchRunning = useBatchStore((s) => s.running)
  const metricsCount = useMetricsStore((s) => s.order.length)
  const tftpRunning = useTftpStore((s) => s.server?.running === true)
  const [hoverOpen, setHoverOpen] = useState(false)
  const [clickOpen, setClickOpen] = useState(false)
  const [hoverLocked, setHoverLocked] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const open = (hoverOpen || clickOpen) && !hoverLocked
  const anyBackground = diagRunning || batchRunning || metricsCount > 0 || tftpRunning

  const close = (): void => {
    setClickOpen(false)
    setHoverOpen(false)
    setHoverLocked(true)
  }

  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (!rootRef.current?.contains(e.target as Node)) close()
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open])

  const items: Array<{
    label: string
    icon: React.JSX.Element
    running?: boolean
    onClick: () => void
  }> = [
    {
      label: t('common.panel.diag'),
      icon: <Wrench size={14} />,
      running: diagRunning,
      onClick: () => useDiagStore.getState().togglePanel()
    },
    {
      label: t('common.panel.batch'),
      icon: <Boxes size={14} />,
      running: batchRunning,
      onClick: () => useBatchStore.getState().togglePanel()
    },
    {
      label: t('common.panel.profile'),
      icon: <BookUser size={14} />,
      onClick: () => useProfileStore.getState().togglePanel()
    },
    {
      label: t('common.panel.metrics'),
      icon: <Gauge size={14} />,
      running: metricsCount > 0,
      onClick: () => useMetricsStore.getState().togglePanel()
    },
    {
      label: t('common.panel.firmware'),
      icon: <Rocket size={14} />,
      onClick: () => useFirmwareStore.getState().togglePanel()
    },
    {
      label: t('common.panel.discovery'),
      icon: <Radar size={14} />,
      onClick: () => useDiscoveryStore.getState().togglePanel()
    },
    {
      label: t('common.panel.backup'),
      icon: <Archive size={14} />,
      onClick: () => useBackupStore.getState().togglePanel()
    },
    {
      label: t('common.panel.transfer'),
      icon: <ArrowUpDown size={14} />,
      onClick: () => useTransferStore.getState().togglePanel()
    }
  ]

  return (
    <div
      ref={rootRef}
      className="relative"
      onMouseEnter={() => {
        setHoverOpen(true)
        setHoverLocked(false)
        if (!toolsPrefetched) {
          toolsPrefetched = true
          prefetchPanelsIdle()
        }
      }}
      onMouseLeave={() => {
        setHoverOpen(false)
        setHoverLocked(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
        }
      }}
    >
      <button
        data-activity="tools"
        className={cn('activity-item', active && 'activity-item-active')}
        title={t('common.activity.tools')}
        aria-label={t('common.activity.tools')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (clickOpen) close()
          else {
            setClickOpen(true)
            setHoverLocked(false)
          }
        }}
      >
        {active && (
          <span className="pointer-events-none absolute inset-y-0 left-0 my-auto h-4 w-0.5 rounded-r bg-brand" />
        )}
        <span
          className={cn(
            'relative flex h-8 w-8 items-center justify-center rounded-md border transition-colors duration-150',
            active
              ? 'border-edge/80 bg-app text-accent dark:bg-raised'
              : 'border-transparent bg-transparent'
          )}
        >
          <Wrench size={17} strokeWidth={active ? 2.1 : 1.7} />
          {anyBackground && (
            <span
              className="absolute right-1 top-1 h-1.5 w-1.5 rounded-full bg-success"
              title={t('common.activity.backgroundRunning')}
            />
          )}
        </span>
      </button>

      {/*
        * hover 展开的浮层用纯色底（不能 backdrop-blur：终端容器父级禁止该属性；
        * 虽然这里不在终端链路上，但统一规则更容易守）。
        * 用 left-full 贴住活动栏右沿，不留缝隙 —— 有缝就会「鼠标移过去菜单先关」。
        */}
      <div
        role="menu"
        className={cn(
          'absolute left-full top-0 z-50 w-44 rounded-md border border-edge bg-panel p-1 shadow-pop transition-opacity duration-150',
          open ? 'visible opacity-100' : 'invisible opacity-0'
        )}
      >
        {items.map((it) => (
          <button
            key={it.label}
            role="menuitem"
            className="menu-item"
            onClick={() => {
              it.onClick()
              close()
            }}
          >
            {it.icon}
            {it.label}
            {it.running && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-success" />}
          </button>
        ))}
      </div>
    </div>
  )
}
