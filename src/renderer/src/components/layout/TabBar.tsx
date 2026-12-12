import type * as React from 'react'
import { useMemo, useState } from 'react'
import { Plus, SquarePlus } from 'lucide-react'
import { useSessionStore } from '@/stores/sessionStore'
import { useConnectionStore } from '@/stores/connectionStore'
import { useUiStore } from '@/stores/uiStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useSplitStore } from '@/stores/splitStore'
import { ContextMenu, useContextMenu } from '@/components/ui'
import { useI18n } from '@/i18n'
import { isNestedPane, paneOwnerOf } from '@/lib/paneRegistry'
import { MAX_TABS, paneCountOf } from './tabBar/constants'
import { useTabStripScroll } from './tabBar/useTabStripScroll'
import { useTabFlash } from './tabBar/useTabFlash'
import { useTabRename } from './tabBar/useTabRename'
import { useTabMenu } from './tabBar/useTabMenu'
import { SessionTab } from './tabBar/SessionTab'
import { EditorTabs } from './tabBar/EditorTabs'
import { TabSwitcher } from './tabBar/TabSwitcher'
import { LocalShellButton } from './tabBar/LocalShellButton'
import { canMultiShell } from '@/stores/session/selectors'

/**
 * 顶部标签栏（位于 TitleBar 里，同时是窗口拖拽区）。
 * 支持：切换、关闭、双击重命名、右键菜单、拖拽排序、横向滚动。
 *
 * 视觉约定（中性面板底上的标签）：
 * - 标签**满高**（撑满 36px 标题栏），不做上下留边。留边时标签像悬在
 *   标题栏中间的一张小卡片，上下两道缝把标题栏切成三条横向色带，看着「不满格」。
 * - 满高之后不再需要圆角：四角圆角在满高状态下会顶到窗口上沿、并和下方内容
 *   边缘撞在一起。改直边 + 1px 面板缝，读起来就是一条真正的标签条。
 * - 激活标签 = 画布底（bg-app）+ 正文色，并在**顶部**画一条 2px 品牌色指示线，
 *   与下方工作区连成一片 —— 这是「标签属于内容」的唯一表达；
 *   未激活 = 透明底 + ink-3，hover 只提亮到面板的 hover 层。
 * - 全程不用 transform / box-shadow：标题栏本身视觉重心已经很高，再加位移会晃。
 *
 * 滚动条为什么不能用（历史 bug，2026-10 修复）：
 * 1) 原来滚动容器本身就挂着 `drag-region`（`-webkit-app-region: drag`）。Electron 把
 *    拖拽区内的鼠标事件交给窗口管理器，滚动条的 thumb 收不到 mousedown，于是「看得见、
 *    拖不动、点了也没反应」。→ 拖拽区挪到外层包装，滚动容器改 `no-drag`。
 * 2) 原生横向滚动条要占掉 8px 高度（非 overlay），44px 的标题栏只剩 36px 给标签，
 *    满高约定直接破功。→ 隐藏原生滚动条，自绘一条 5px 的悬浮滑块，只在溢出时出现，
 *    并且可以真正拖动。
 * 3) 只有 wheel 事件按 deltaY 映射成横向位移，鼠标滚轮才能在标签条上滚动（触控板
 *    原生就支持横向，两种都给）。
 *
 * 子模块（./tabBar/）：单个会话标签、编辑器标签、切换器面板（portal 挂 body）、
 * 右键菜单条目、滚动/闪烁/重命名 hooks。本文件只做编排。
 */
export function TabBar(): React.JSX.Element {
  const sessions = useSessionStore((s) => s.sessions)
  const connections = useConnectionStore((s) => s.connections)
  const activeId = useSessionStore((s) => s.activeId)
  const setActive = useSessionStore((s) => s.setActive)
  const reorder = useSessionStore((s) => s.reorder)
  const reconnect = useSessionStore((s) => s.reconnect)
  const openTerminal = useSessionStore((s) => s.openTerminal)
  const openConnEditor = useUiStore((s) => s.openConnEditor)
  const clearActiveWorkspaceFileTab = useSftpStore((s) => s.clearActiveWorkspaceFileTab)
  const activeEditorKey = useSftpStore((s) => s.activeEditorKey)
  const activeLogKey = useSftpStore((s) => s.activeLogKey)
  /*
   * 标签 = 顶层的那些会话。分屏格不单独成为标签 —— 它们本来就在同一屏里，
   * 各占一个标签位会让标签条多出「同一连接开了三个」的错觉。
   * 过滤放在 slice 之前，否则 20 个上限会被隐藏的格子白白吃掉名额。
   */
  const tabs = sessions.filter((x) => !isNestedPane(x.id))
  const visibleTabs = tabs.slice(0, MAX_TABS)
  const hiddenTabs = Math.max(0, tabs.length - MAX_TABS)
  /*
   * 当前**标签**（pane owner）而不是当前会话：
   * 焦点在子窗格里时 activeId 是嵌套 id，标签条里根本没有它，
   * 按 activeId 比对会让整条标签栏看起来「一个都没选中」。
   */
  const activeOwner = activeId ? paneOwnerOf(activeId) : null

  /*
   * 旧实现每个标签各 find 一次，标签一多就是 O(n²)；
   * 且每次会话状态变化都要重扫。改成一次建索引 + 复用。
   */
  const sessionById = useMemo(() => new Map(sessions.map((x) => [x.id, x])), [sessions])
  const connectionColorById = useMemo(
    () => new Map(connections.map((c) => [c.id, c.color])),
    [connections]
  )
  const reconnectById = useSessionStore((s) => s.reconnectById)
  const unreadById = useSessionStore((s) => s.unreadById)
  const trees = useSplitStore((s) => s.trees)
  const closePane = useSplitStore((s) => s.closePane)
  const { t } = useI18n()
  const activeSession = activeId ? sessionById.get(activeId) : undefined

  const rename = useTabRename()
  /*
   * 拖拽按**会话 id**记账，不按下标：标签列表是过滤掉分屏格之后的 tabs，
   * 而 reorder 走的是未过滤的 sessions —— 下标混用会把顺序彻底打乱。
   */
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropTarget, setDropTarget] = useState<number | null>(null)
  const { menu, openMenu, closeMenu } = useContextMenu<string>()
  const strip = useTabStripScroll(sessions.length)
  const flashId = useTabFlash()
  const menuItems = useTabMenu({
    sessionById,
    tabCount: tabs.length,
    startRename: rename.startRename
  })

  return (
    /*
     * `h-full` 不能省。
     * 外层 `<div className="min-w-0 flex-1 self-stretch overflow-hidden">` 是块级元素，
     * 它的高度靠父级 align-items:stretch 撑到 44px；但块级子元素的 height 默认是 auto，
     * 于是这个 flex 容器只有「内容高度」（≈28px），标签上下各留一条绿边 ——
     * 就是用户说的「连接在标题绿栏里不满格」。之前注释写着「满高」，实际没生效。
     */
    <div className="glass-tabbar drag-region relative flex h-full min-w-0 flex-1 items-stretch gap-px">
      {/*
       * 滚动容器：`no-drag` 是关键。挂在 drag-region 里时原生滚动条收不到鼠标事件，
       * 引擎把这里的按下动作当成拖窗口 —— 这就是「滚动条无法使用」的直接原因。
       * 不用 `flex-1`：标签不满一行时容器应当只有内容宽度，剩下的空白留给右边
       * 那个 `flex-1` 的 span 继续当窗口拖拽区；溢出时靠 min-w-0 + shrink 收窄。
       */}
      <div
        ref={strip.stripRef}
        data-tab-strip=""
        className="tabs-scroll no-drag flex h-full min-w-0 shrink items-stretch gap-px"
      >
        {visibleTabs.map((s, i) => (
          <SessionTab
            key={s.id}
            session={s}
            isActive={s.id === activeOwner && activeEditorKey === null && activeLogKey === null}
            reconnecting={reconnectById[s.id]}
            color={connectionColorById.get(s.connectionId)}
            unread={unreadById[s.id] === true}
            flashing={flashId === s.id}
            dropHighlight={dropTarget === i && dragId !== null && dragId !== s.id}
            multiPane={paneCountOf(trees, s.id) > 1}
            rename={rename}
            onDragStart={(e) => {
              setDragId(s.id)
              e.dataTransfer.effectAllowed = 'move'
            }}
            onDragOver={(e) => {
              e.preventDefault()
              setDropTarget(i)
            }}
            onDragLeave={() => setDropTarget((t) => (t === i ? null : t))}
            onDrop={(e) => {
              e.preventDefault()
              // 下标在未过滤的 sessions 里重新算一次，不能拿 tabs 的下标直接用
              const from = dragId ? sessions.findIndex((x) => x.id === dragId) : -1
              const to = sessions.findIndex((x) => x.id === s.id)
              if (from >= 0 && to >= 0 && from !== to) reorder(from, to)
              setDragId(null)
              setDropTarget(null)
            }}
            onDragEnd={() => {
              setDragId(null)
              setDropTarget(null)
            }}
            onActivate={() => {
              clearActiveWorkspaceFileTab()
              setActive(s.id)
            }}
            onContextMenu={(e) => openMenu(e, s.id)}
            onReconnect={() => reconnect(s.id)}
            onClose={() => closePane(s.id)}
          />
        ))}
        {/*
          * 溢出提示只能放在 map 外面：写进循环里的话每个标签都会长出一条 +N
          */}
        {hiddenTabs > 0 && (
          <div
            className="flex shrink-0 items-center px-2 text-2xs text-ink-3"
            title={t('common.tab.hiddenTabs', { count: hiddenTabs, max: MAX_TABS })}
          >
            +{hiddenTabs}
          </div>
        )}
        <EditorTabs />
      </div>

      {/*
        * 本地终端启动器：与 SSH/串口会话并列
        */}
      <LocalShellButton />

      {/*
        * 在当前会话上新建终端（SSH 复用连接，本地再起 PTY；串口不支持）
        */}
      {activeSession && canMultiShell(activeSession) && (
        <button
          className="no-drag titlebar-btn ml-0.5 h-6 w-6 shrink-0 self-center"
          title={t('common.tab.newTerminalHint')}
          disabled={activeSession.status !== 'connected'}
          onClick={() => {
            clearActiveWorkspaceFileTab()
            openTerminal(activeSession.id)
          }}
        >
          <SquarePlus size={14} />
        </button>
      )}

      <TabSwitcher
        tabs={visibleTabs}
        activeOwner={activeOwner}
        connectionColorById={connectionColorById}
      />

      <button
        className="no-drag titlebar-btn ml-0.5 h-6 w-6 shrink-0 self-center"
        title={t('common.tab.newConnectionHint')}
        onClick={() => openConnEditor(null)}
      >
        <Plus size={14} />
      </button>

      {/*
        * 标签右侧的空白仍是拖拽区，方便拖动窗口
        */}
      <span className="min-w-[16px] flex-1" />

      {/*
       * 自绘横向滚动条：只在溢出时出现，5px 高贴在标题栏最下沿。
       * 用 absolute 定位，不参与 flex 布局，因此不会压缩标签高度（原生条会吃掉 8px）。
       * 宽度锁在滚动容器自身宽度上 —— 右侧还有「新建终端 / 新建连接」按钮，
       * 轨道铺满整条标题栏会让滑块与标签的位移对不上。
       */}
      {strip.overflow && (
        <div
          className="tabs-scrollbar no-drag"
          style={{ width: strip.trackW }}
          onMouseDown={strip.onTrackDown}
          title={t('common.tab.scrollHint')}
        >
          <div
            className="tabs-scrollbar-thumb"
            style={{ width: strip.thumbW, left: strip.thumbX }}
            onMouseDown={strip.startThumbDrag}
          />
        </div>
      )}

      {/* ContextMenu portals to body, outside titlebar drag-region */}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.target)} onClose={closeMenu} />
      )}
    </div>
  )
}
