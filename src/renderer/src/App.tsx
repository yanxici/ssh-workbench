import type * as React from 'react'
import { lazy, Suspense, useState } from 'react'
import type { Command, ConnectionInput } from '@shared/types'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { useUiStore } from '@/stores/uiStore'
import { TitleBar } from '@/components/layout/TitleBar'
import { ActivityBar } from '@/components/layout/ActivityBar'
import { SideNav } from '@/components/layout/SideNav'
import { CommandRail } from '@/components/layout/CommandRail'
import { PaneResizer, usePaneSizes } from '@/components/layout/PaneResizer'
import { MainWorkspace } from '@/components/layout/MainWorkspace'
import { StatusBar } from '@/components/layout/StatusBar'
import { useStartupSync } from './app/useStartupSync'
import { useMainEvents } from './app/useMainEvents'
import { useGlobalShortcuts } from './app/useGlobalShortcuts'
import { useCommandDrop } from './app/useCommandDrop'
import { AppOverlays } from './app/AppOverlays'
// 副作用模块：仅 ZM_TEST 构建挂载 window.__lazy_test
import './app/testHooks'

/*
 * 传输浮层（含 transferDock/* 与一批图标）只在有传输任务时才挂载：
 * 原组件在 transfers 为空时本来就 return null，worthShowing 也会被重置，
 * 所以「有任务才挂载」与常驻挂载行为一致，冷启动却少求值一整棵子树。
 */
const TransferProgressDock = lazy(() =>
  import('@/components/files/TransferProgressDock').then((m) => ({
    default: m.TransferProgressDock
  }))
)

/**
 * 应用外壳。
 *
 * 外壳结构：
 *   TitleBar 36px（中性仪器底）
 *   ├─ ActivityBar 44px │ SideNav 280px（可折叠）│ MainWorkspace（终端）│ CommandRail 400px（可折叠）
 *   StatusBar 28px
 *
 * 与旧版的差别不只是配色：旧版把「连接 / 文件树 / 命令」三栏同时铺开，
 * 1280 宽的窗口里终端只剩 500px 出头；中间那版把三者收进同一个侧栏位置，
 * 终端宽了但「边看主机名边点命令」要来回切视图。现在左侧只留一个可切换的
 * 导航栏，命令栏常驻右侧 —— 两者本来就是并行信息。
 *
 * 本文件只保留布局骨架；事件订阅、启动同步、快捷键、拖放与弹窗编排
 * 分别在 ./app/ 下的同名模块里。
 */
export function App(): React.JSX.Element {
  // 启动加载 / 会话与分屏恢复 / 退出记账 / 启发式巡检
  useStartupSync()

  const sessions = useSessionStore((s) => s.sessions)
  const activeId = useSessionStore((s) => s.activeId)
  const settings = useSettingsStore((s) => s.settings)

  const sidebarVisible = useLayoutStore((s) => s.sidebarVisible)
  const commandRailVisible = useLayoutStore((s) => s.commandRailVisible)
  const { sizes: paneSizes, setLive: setPaneLive, commit: commitPane } = usePaneSizes()

  const openConnEditor = useUiStore((s) => s.openConnEditor)
  const hasTransfers = useSftpStore((s) => s.transfers.length > 0)

  const [cmdEditorOpen, setCmdEditorOpen] = useState(false)
  const [editingCmd, setEditingCmd] = useState<Command | null>(null)
  const [cmdPresetGroup, setCmdPresetGroup] = useState<string | undefined>(undefined)

  // 主进程事件 -> 终端写入 / 会话状态 / 各 store 进度
  useMainEvents()
  useGlobalShortcuts()
  const drop = useCommandDrop()

  const openCommandEditor = (initial: Command | null, presetGroup?: string): void => {
    setEditingCmd(initial)
    setCmdPresetGroup(presetGroup)
    setCmdEditorOpen(true)
  }

  const openNewConnection = (): void => openConnEditor(null)

  /** 侧栏里的「连接」编辑器回调（类型由 ConnectionSidebar 决定） */
  const handleEditConnection = (
    initial: Parameters<typeof openConnEditor>[0],
    preset?: ConnectionInput
  ): void => openConnEditor(initial, preset)

  return (
    <div
      data-density={settings.uiDensity ?? 'compact'}
      className="app-shell flex h-screen w-screen flex-col overflow-hidden bg-app text-ink-2"
    >
      {/*
        * ================= 顶部标题栏（36px，中性仪器底） =================
        */}
      <TitleBar />

      {/*
        * ================= 主体：活动栏 + 侧栏 + 工作区 =================
        */}
      <div className="flex min-h-0 flex-1">
        <ActivityBar />
        <SideNav width={paneSizes.sidebar} onEditConnection={handleEditConnection as never} />
        {/*
          * 分隔条只在侧栏可见时存在；收起时它会把 6px 热区留在窗口边缘，
          * 拖拽会「拖出」一个看不见的侧栏宽度，非常困惑。
          */}
        {sidebarVisible && (
          <PaneResizer
            pane="sidebar"
            value={paneSizes.sidebar}
            onChange={(next) => setPaneLive('sidebar', next)}
            onCommit={(next) => commitPane('sidebar', next)}
          />
        )}
        <MainWorkspace
          sessions={sessions}
          activeId={activeId}
          dragOver={drop.dragOverTerminal}
          onDragOver={drop.handleTerminalDragOver}
          onDragLeave={drop.handleTerminalDragLeave}
          onDrop={drop.handleTerminalDrop}
          onNewConnection={openNewConnection}
        />
        {/*
          * 命令栏分隔条：与左侧同理，收起时不渲染（否则 6px 热区留在窗口边缘）
          */}
        {commandRailVisible && (
          <PaneResizer
            pane="commandRail"
            value={paneSizes.commandRail}
            onChange={(next) => setPaneLive('commandRail', next)}
            onCommit={(next) => commitPane('commandRail', next)}
          />
        )}
        <CommandRail width={paneSizes.commandRail} onEdit={openCommandEditor} />
      </div>

      {/*
        * ================= 状态栏（28px） =================
        */}
      <StatusBar />

      {/*
        * 全局传输进度浮层：不依赖文件管理面板，长文件下载也能随时看到进度
        */}
      {hasTransfers && (
        <Suspense fallback={null}>
          <TransferProgressDock />
        </Suspense>
      )}

      <AppOverlays
        cmdEditor={{ open: cmdEditorOpen, initial: editingCmd, presetGroup: cmdPresetGroup }}
        onCloseCmdEditor={() => setCmdEditorOpen(false)}
        onEditCommand={openCommandEditor}
      />
    </div>
  )
}
