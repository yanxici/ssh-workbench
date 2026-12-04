import type * as React from 'react'
import { lazy, Suspense, useEffect, useRef, type DragEvent } from 'react'
import { BellOff, BellRing, Loader2, Maximize2, Minimize2, X } from 'lucide-react'
import type { ConnStatus } from '@shared/types'
import type { SessionUi } from '@/stores/sessionStore'
import { cn } from '@/lib/utils'
import { LazyTerminalView as TerminalView, loadTerminalChunk } from '@/lib/terminalChunk'
import { useSplitStore } from '@/stores/splitStore'
import { useSftpStore } from '@/stores/sftpStore'
import { WelcomeQuickLaunch } from './WelcomeQuickLaunch'
import { isNestedPane } from '@/lib/paneRegistry'
import { useI18n } from '@/i18n'
import {
  layoutPaneTree,
  leafIds,
  type PaneDivider,
  type PaneNode,
  type PaneRect
} from '@/lib/paneTree'

const ZmodemOverlay = lazy(() =>
  import('@/components/terminal/ZmodemOverlay').then((m) => ({ default: m.ZmodemOverlay }))
)
const RemoteEditor = lazy(() =>
  import('@/components/files/RemoteEditor').then((m) => ({ default: m.RemoteEditor }))
)
const LargeLogView = lazy(() =>
  import('@/components/files/LargeLogView').then((m) => ({ default: m.LargeLogView }))
)

const PANE_STATUS_DOT: Record<ConnStatus, string> = {
  connecting: 'bg-warning animate-pulse-soft',
  connected: 'bg-success',
  disconnected: 'bg-ink-3',
  error: 'bg-danger'
}

/**
 * 主工作区：终端 / 编辑器的容器。
 *
 * 性能红线（必须守住，改代码时别踩）：
 * - 容器及其所有父级**不许** `backdrop-filter`。xterm.js 每帧都在 canvas 上重绘，
 *   上层一旦有毛玻璃，合成器要额外做一次离屏采样，输出流快的时候直接掉帧；
 *   在 Windows 上还会出现「关掉浮层后整窗发虚」的残留。
 * - 容器**不许**有会持续变化的 CSS 动画背景。纯色 `bg-app` 是最省的做法。
 * - 所有会话保持挂载、只切 `display` —— 这样切标签不会重建 xterm 实例，
 *   回滚缓冲、滚动位置、正在跑的进程全都保留。
 *
 * 分屏是「一个标签 = 一棵 pane 树」：标签只切一次 display，标签内部按树
 * 算出每格的百分比矩形。所有格子仍然常挂，只是切 display —— 同一条红线。
 */

/* ------------------------------------------------------------------ *
 *  分隔条
 * ------------------------------------------------------------------ */

/**
 * 分屏分隔条。
 *
 * 拖拽时只写内存里的 ratio（splitStore.setSplitRatio 不落盘），
 * 松手才 setDragging(false) 触发一次 fit + 一次落盘。
 * 拖拽期间 TerminalView 的 fit 被 draggingSplit 旁路掉 —— 否则每帧重排整屏，
 * 画面抖得没法看（这一条踩过）。
 */
function SplitDivider({
  divider,
  ownerId,
  containerRef
}: {
  divider: PaneDivider
  ownerId: string
  containerRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const { t } = useI18n()
  const row = divider.dir === 'row'

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = containerRef.current
    if (!el) return
    const box = el.getBoundingClientRect()
    if (box.width === 0 || box.height === 0) return

    const store = useSplitStore.getState()
    store.setDragging(true)
    const basePct = row ? divider.splitRect.x : divider.splitRect.y
    const spanPct = row ? divider.splitRect.w : divider.splitRect.h

    const move = (ev: PointerEvent): void => {
      /*
       * 换算必须用**该 split 自己的矩形**，不能用整个容器：
       * 嵌套时分隔条只管其中一小块，按容器换算会把指针位移放大一倍，
       * 拖起来像「飞出去」。
       */
      const pct = ((row ? ev.clientX - box.left : ev.clientY - box.top) / (row ? box.width : box.height)) * 100
      const ratio = spanPct > 0 ? (pct - basePct) / spanPct : 0.5
      store.setSplitRatio(ownerId, divider.id, ratio)
    }
    const up = (): void => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
      // 松手：解除旁路 + refitTick+1 + 落盘
      useSplitStore.getState().setDragging(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  return (
    <div
      role="separator"
      aria-orientation={row ? 'vertical' : 'horizontal'}
      aria-label={t('common.workspace.splitDivider')}
      className={cn(
        'group/sd absolute z-20',
        row ? 'w-[6px] cursor-col-resize' : 'h-[6px] cursor-row-resize'
      )}
      style={{
        // 热区 6px 盖在分割线上，用负偏移让视觉中线对齐计算出的边界
        left: `${divider.rect.x}%`,
        top: `${divider.rect.y}%`,
        width: row ? 6 : `${divider.rect.w}%`,
        height: row ? `${divider.rect.h}%` : 6,
        marginLeft: row ? -3 : 0,
        marginTop: row ? 0 : -3
      }}
      onPointerDown={onPointerDown}
    >
      <span
        className={cn(
          'pointer-events-none absolute bg-edge transition-colors duration-150 group-hover/sd:bg-accent/70',
          row
            ? 'inset-y-0 left-1/2 w-px -translate-x-1/2'
            : 'inset-x-0 top-1/2 h-px -translate-y-1/2'
        )}
      />
    </div>
  )
}

/* ------------------------------------------------------------------ *
 *  同步输入条
 * ------------------------------------------------------------------ */

/**
 * 同步输入条只在多窗格时出现，且只占一条 28px —— 单窗格标签什么都不多。
 *
 * 开启态必须足够刺眼：之后在这屏里敲的每一个字都会进到所有已连接的窗格，
 * 包括那台正在跑 rm -rf 的机器。一条安静的灰色小开关不够，用琥珀色整条铺满
 * 再加一个实心点，扫一眼就知道自己在「同时指挥多台」。
 */
function SyncBar({ ownerId, syncOn }: { ownerId: string; syncOn: boolean }): React.JSX.Element {
  const { t } = useI18n()
  const toggleSync = useSplitStore((s) => s.toggleSync)
  return (
    <div
      className={cn(
        'z-30 flex h-7 shrink-0 items-center gap-2 border-b px-2.5',
        syncOn
          ? 'border-warning/50 bg-warning/15 text-warning'
          : 'border-edge-soft bg-panel/80 text-ink-3'
      )}
    >
      <button
        type="button"
        onClick={() => toggleSync(ownerId)}
        title={syncOn ? t('workspace.sync.on') : t('workspace.sync.off')}
        className={cn(
          'flex h-5 shrink-0 items-center gap-1 rounded border px-1.5 text-2xs transition-colors duration-150',
          syncOn
            ? 'border-warning/60 bg-warning/20 text-warning hover:bg-warning/30'
            : 'border-edge bg-raised text-ink-3 hover:text-ink-2'
        )}
      >
        <span
          className={cn('h-1.5 w-1.5 rounded-full', syncOn ? 'bg-warning' : 'bg-ink-3/60')}
        />
        {syncOn ? t('workspace.sync.active') : t('workspace.sync.label')}
      </button>
      <span className="min-w-0 flex-1 truncate text-2xs">
        {syncOn ? t('workspace.sync.on') : t('workspace.sync.off')}
      </span>
    </div>
  )
}

export function MainWorkspace({
  sessions,
  activeId,
  dragOver,
  onDragOver,
  onDragLeave,
  onDrop,
  onNewConnection
}: {
  sessions: SessionUi[]
  activeId: string | null
  dragOver: boolean
  onDragOver: (e: DragEvent<HTMLDivElement>) => void
  onDragLeave: (e: DragEvent<HTMLDivElement>) => void
  onDrop: (e: DragEvent<HTMLDivElement>) => void
  onNewConnection: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const trees = useSplitStore((s) => s.trees)
  const syncByTab = useSplitStore((s) => s.syncByTab)
  const zoomedPaneByTab = useSplitStore((s) => s.zoomedPaneByTab)
  const syncMutedIds = useSplitStore((s) => s.syncMutedIds)
  const toggleZoomPane = useSplitStore((s) => s.toggleZoomPane)
  const toggleSyncMute = useSplitStore((s) => s.toggleSyncMute)
  const closePane = useSplitStore((s) => s.closePane)
  const largeLog = useSftpStore((s) => s.largeLog)
  const sftpPanelOpen = useSftpStore((s) => s.open)
  const editing = useSftpStore((s) => s.editing)
  const editorTabActive = useSftpStore((s) => s.editorTabActive)
  const editorReadMs = useSftpStore((s) => s.editorReadMs)
  const editorCloseRequest = useSftpStore((s) => s.editorCloseRequest)
  const pendingEditorOpen = useSftpStore((s) => s.pendingEditorOpen)
  const openingEditor = useSftpStore((s) => s.openingEditor)
  const cancelOpeningEditor = useSftpStore((s) => s.cancelOpeningEditor)
  const closeEditor = useSftpStore((s) => s.closeEditor)
  const reloadEditor = useSftpStore((s) => s.reloadEditor)
  const editorConflict = useSftpStore((s) => s.editorConflict)
  const resolveEditorConflict = useSftpStore((s) => s.resolveEditorConflict)
  const saveEditor = useSftpStore((s) => s.saveEditor)
  const setEditorDirty = useSftpStore((s) => s.setEditorDirty)
  const confirmPendingEditorOpen = useSftpStore((s) => s.confirmPendingEditorOpen)
  const cancelPendingEditorOpen = useSftpStore((s) => s.cancelPendingEditorOpen)
  const stageRef = useRef<HTMLDivElement | null>(null)
  /*
   * 标签 = 顶层的那些会话。嵌套格不单独成为标签，否则标签栏里会出现
   * 「同一连接开了 3 个标签」的错觉 —— 它们本来就在同一屏里。
   */
  const tabs = sessions.filter((s) => !isNestedPane(s.id))
  const byId = new Map(sessions.map((s) => [s.id, s]))

  // 首个会话出现时立刻预热终端 chunk，与「打开会话」的 IPC 并行，不等渲染
  const hasTabs = tabs.length > 0
  const editorVisible = editing !== null && editorTabActive
  useEffect(() => {
    if (hasTabs) void loadTerminalChunk()
  }, [hasTabs])

  /*
   * 摊平成「所有窗格」的单一列表。
   *
   * 为什么不能按标签分别包一层 key={ownerId} 渲染：owner 会在「关掉原来的主窗格、
   * 树根迁给兄弟格」时从 s1 变成 s2。那个 key 一变，React 认为旧子树整体被替换，
   * 于是卸载并销毁 s2/s3 里**还活着**的 <TerminalView> —— xterm 实例、回滚缓冲、
   * ZMODEM、搜索态全没了，只剩一块刚建好的空白终端。
   * 摊平之后每个终端在 React 树里的父路径固定为「舞台 > 自己的 div」，
   * key 永远是自己的 sessionId，活多久实例就活多久；关哪个标签、怎么迁根都不影响。
   */
  const panes: {
    sessionId: string
    ownerId: string
    paneIndex: number
    rect: PaneRect
    visible: boolean
    shown: boolean
    focused: boolean
    multi: boolean
    zoomed: boolean
  }[] = []
  let activeOwnerId: string | null = null
  let activeTree: PaneNode | null = null
  for (const s of tabs) {
    const tree: PaneNode = trees[s.id] ?? { type: 'leaf', sessionId: s.id }
    /*
     * 显隐判据是「焦点是否在这棵树里」，不是「焦点是否等于标签 id」——
     * 分屏后焦点会落在非主人格上，按后者判断整棵树会瞬间消失。
     */
    const visible = activeId !== null && leafIds(tree).includes(activeId)
    if (visible) {
      activeOwnerId = s.id
      activeTree = tree
    }
    const { rects } = layoutPaneTree(tree)
    const multi = rects.size > 1
    const leaves = leafIds(tree)
    const zoomedId = zoomedPaneByTab[s.id]
    const zoomed =
      multi && zoomedId !== undefined && zoomedId !== null && leaves.includes(zoomedId)
    for (const [sessionId, originalRect] of rects.entries()) {
      // 会话已被关掉但树还没 reconcile：先留空，下一次 reconcile 会把它摘掉
      if (!byId.has(sessionId)) continue
      const isZoomTarget = zoomed && sessionId === zoomedId
      panes.push({
        sessionId,
        ownerId: s.id,
        paneIndex: Math.max(0, leaves.indexOf(sessionId)) + 1,
        rect: isZoomTarget ? { x: 0, y: 0, w: 100, h: 100 } : originalRect,
        visible,
        shown: !zoomed || isZoomTarget,
        focused: sessionId === activeId,
        multi,
        zoomed
      })
    }
  }
  /*
   * 分隔条与同步条只按**当前可见的那个标签**渲染。
   * 它们本来就只服务一屏，摊平后同一个舞台里再叠上隐藏标签的分隔条，
   * 会变成一屏两套热区互相抢指针。
   */
  const activeLayout = activeTree ? layoutPaneTree(activeTree) : null
  const activeMulti = activeLayout !== null && activeLayout.rects.size > 1
  const syncOn = activeOwnerId !== null && syncByTab[activeOwnerId] === true
  const activeZoomed =
    activeOwnerId !== null &&
    activeTree !== null &&
    zoomedPaneByTab[activeOwnerId] !== undefined &&
    zoomedPaneByTab[activeOwnerId] !== null &&
    leafIds(activeTree).includes(zoomedPaneByTab[activeOwnerId] as string)

  return (
    <main
      className={cn(
        'relative min-w-0 flex-1 overflow-hidden bg-app',
        // 拖拽命令到终端时的落点提示：用 inset ring 而不是改变布局
        dragOver && 'ring-2 ring-inset ring-accent/50'
      )}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {editing && (
        <div
          className={cn(
            'absolute inset-0 z-10 bg-app',
            !editorTabActive && 'pointer-events-none invisible'
          )}
        >
          <Suspense
            fallback={
              <div className="flex h-full w-full items-center justify-center gap-2 bg-app text-xs text-ink-3">
                <Loader2 size={14} className="animate-spin" />
                {t('editor.loading')}
              </div>
            }
          >
            <RemoteEditor
              key={`${editing.sessionId}:${editing.path}:${editing.rev}`}
              path={editing.path}
              content={editing.content}
              encoding={editing.encoding}
              active={editorTabActive}
              readMs={editorReadMs}
              readMode={editing.readMode}
              fallbackReason={editing.fallbackReason}
              size={editing.size}
              received={editing.received}
              loading={editing.loading}
              streamId={editing.streamId}
              closeRequest={editorCloseRequest}
              pendingOpenPath={pendingEditorOpen?.path ?? null}
              onClose={closeEditor}
              onSave={(content, close) => saveEditor(content, { close })}
              onReload={reloadEditor}
              conflictOpen={
                editorConflict?.sessionId === editing.sessionId &&
                editorConflict.path === editing.path
              }
              onResolveConflict={(mode) => void resolveEditorConflict(mode)}
              onDirtyChange={setEditorDirty}
              onConfirmPendingOpen={() => void confirmPendingEditorOpen()}
              onCancelPendingOpen={cancelPendingEditorOpen}
            />
          </Suspense>
        </div>
      )}

      {largeLog && (
        <div className="absolute inset-0 z-10 bg-app">
          <Suspense fallback={<div className="h-full w-full bg-app" />}>
            <LargeLogView />
          </Suspense>
        </div>
      )}

      {tabs.length === 0 ? (
        /*
         * 空态不再是一句「双击左侧连接」的提示语，而是一个能直接动手的启动页：
         * 上半部给四个动作入口，下半部给最近连接。用户盯着的是一块空白区，
         * 他要的是「怎么让它有东西」，所以这里铺的是按钮和可点的行，不是文案。
         */
        !editorVisible && <WelcomeQuickLaunch onNewConnection={onNewConnection} />
      ) : (
        /*
         * 同步条走普通流式布局，不盖在格子上。
         * 用 absolute 压在顶上会正好吃掉每格终端 28px 的顶部（第一条输出、
         * 以及贴在顶部的 tmux/htop 标题行），看起来像终端被裁了一条。
         * 柱状布局里格子高度自动减去条高，layoutPaneTree 的百分比仍然按
         * 剩余区域算 —— 分屏比例不受影响。
         */
        <div
          className={cn(
            'absolute inset-0 flex flex-col',
            editorVisible && 'pointer-events-none invisible'
          )}
        >
          {activeOwnerId !== null && activeMulti ? (
            <SyncBar ownerId={activeOwnerId} syncOn={syncOn} />
          ) : null}
          {/**
           * 这一层才是分屏容器：布局比例、分隔条热区都按它的 rect 算。
           * 条本身不参与，所以「有同步条时格子被压扁」不会影响分隔条命中。
           */}
          <div ref={stageRef} className="relative min-h-0 flex-1">
            {panes.map((p) => {
              const s = byId.get(p.sessionId)
              if (!s) return null
              return (
                <div
                  key={p.sessionId}
                  data-pane-id={p.sessionId}
                  className="absolute p-[2px]"
                  style={{
                    display: p.visible && p.shown ? 'block' : 'none',
                    left: `${p.rect.x}%`,
                    top: `${p.rect.y}%`,
                    width: `${p.rect.w}%`,
                    height: `${p.rect.h}%`
                  }}
                >
                  <div
                    className={cn(
                      'relative flex h-full w-full flex-col overflow-hidden rounded',
                      // 焦点格描边：分屏之后「命令会落到哪一格」必须是看一眼就知道的
                      p.multi && p.focused && 'ring-1 ring-accent/45',
                      p.multi && !p.focused && 'ring-1 ring-edge/70'
                    )}
                  >
                    {p.multi && (
                      <div
                        className={cn(
                          'flex h-5 shrink-0 items-center gap-1 border-b border-t-2 bg-panel px-1.5 text-3xs',
                          p.focused
                            ? 'border-t-accent border-b-edge-soft text-ink-2'
                            : 'border-t-transparent border-b-edge-soft text-ink-3'
                        )}
                      >
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            PANE_STATUS_DOT[s.status]
                          )}
                        />
                        <span className="shrink-0 tabular-nums text-ink-3">#{p.paneIndex}</span>
                        <span className="min-w-0 flex-1 truncate">{s.title}</span>
                        {syncOn && (
                          <button
                            type="button"
                            className={cn(
                              'flex h-4 w-4 shrink-0 items-center justify-center rounded-sm transition-colors duration-150 hover:bg-hover',
                              syncMutedIds[p.sessionId] ? 'text-warning' : 'text-ink-3 hover:text-ink'
                            )}
                            title={
                              syncMutedIds[p.sessionId]
                                ? t('common.workspace.unmuteSync')
                                : t('common.workspace.muteSync')
                            }
                            aria-label={
                              syncMutedIds[p.sessionId]
                                ? t('common.workspace.unmuteSync')
                                : t('common.workspace.muteSync')
                            }
                            onClick={() => toggleSyncMute(p.sessionId)}
                          >
                            {syncMutedIds[p.sessionId] ? (
                              <BellOff size={10} />
                            ) : (
                              <BellRing size={10} />
                            )}
                          </button>
                        )}
                        <button
                          type="button"
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
                          title={
                            p.zoomed
                              ? t('common.workspace.restorePane')
                              : t('common.workspace.zoomPane')
                          }
                          aria-label={
                            p.zoomed
                              ? t('common.workspace.restorePane')
                              : t('common.workspace.zoomPane')
                          }
                          onClick={() => toggleZoomPane(p.ownerId, p.sessionId)}
                        >
                          {p.zoomed ? <Minimize2 size={10} /> : <Maximize2 size={10} />}
                        </button>
                        <button
                          type="button"
                          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink"
                          title={t('common.workspace.closePane')}
                          aria-label={t('common.workspace.closePane')}
                          onClick={() => closePane(p.sessionId)}
                        >
                          <X size={10} />
                        </button>
                      </div>
                    )}
                    {/*
                      * fallback 用纯色铺满格子：不能白屏、不能有布局跳动，
                      * 也不能用 backdrop-filter（xterm 重绘时 Windows 会发虚）。
                      */}
                    <div className="min-h-0 flex-1">
                      <Suspense fallback={<div className="h-full w-full bg-app" />}>
                        <TerminalView session={s} active={p.focused} />
                      </Suspense>
                    </div>
                  </div>
                </div>
              )
            })}
            {activeOwnerId !== null && activeLayout && !activeZoomed
              ? activeLayout.dividers.map((d) => (
                  <SplitDivider key={d.id} divider={d} ownerId={activeOwnerId} containerRef={stageRef} />
                ))
              : null}
          </div>
        </div>
      )}

      {/*
        * 慢速打开占位（>180ms 才出现）：小文件不会闪这一层。
        * 纯色底，不用 backdrop-filter；旧编辑器始终挂载，取消后直接回到原视图。
        * 双栏文件管理面板打开时它是全宽 fixed z-30，遮罩同步扩到 panel-shell fixed
        * inset-x-0 z-40 盖住全屏工作区（同时保留标题栏与状态栏），避免露半边本地栏；
        * aria-busy="true" 跳过 .panel-shell 的 wall-in 进场动画，避免打开占位闪烁。
        */}
      {openingEditor?.slow && (
        <div
          aria-busy="true"
          className={cn(
            'z-40 flex items-center justify-center bg-app',
            sftpPanelOpen ? 'panel-shell fixed inset-x-0' : 'absolute inset-0'
          )}
        >
          <div className="flex w-[320px] max-w-[80vw] flex-col items-center gap-3 text-center">
            <Loader2 size={18} className="animate-spin text-accent" />
            <div
              className="w-full min-w-0 truncate text-xs text-ink-2"
              title={openingEditor.path}
            >
              {t('files.ui.openingFile', {
                name:
                  openingEditor.path.slice(openingEditor.path.lastIndexOf('/') + 1) ||
                  openingEditor.path
              })}
            </div>
            <button className="btn h-7 px-3 text-xs" onClick={cancelOpeningEditor}>
              {t('files.ui.cancel')}
            </button>
          </div>
        </div>
      )}

      {/*
        * ZMODEM 传输确认与进度（跟随当前活动会话；无会话时不拉取 zmodem chunk）。
        * 编辑器在前台（z-10）时也要保持挂载，确认弹窗（z-60）与进度条（z-50）才能正常浮出；
        * 此时传 allowEscAbort=false 避免用户在编辑器按 Esc 误中断后台传输。
        */}
      {tabs.length > 0 && (
        <Suspense fallback={null}>
          <ZmodemOverlay allowEscAbort={!editorVisible} />
        </Suspense>
      )}
    </main>
  )
}
