import type * as React from 'react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import type { Command } from '@shared/types'
import { useLayoutStore } from '@/stores/layoutStore'
import { useUiStore } from '@/stores/uiStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useExecutionStore } from '@/stores/executionStore'
import { useToastStore } from '@/stores/toastStore'
// 纯类型导入：编译期擦除，不会把弹窗模块拉回首包
import type * as ExecutionDialogsModule from '@/components/execution/ExecutionDialogs'
import { ToastHost } from '@/components/ui'
import { UnsavedExitDialog } from '@/components/files/UnsavedExitDialog'
import { checkDirtyDocuments, handleWinCloseRequest, saveAllAndCheckClean } from './closeWindowGuard'
import { useI18n } from '@/i18n'
/**
 * 面板 chunk 的空闲预加载与骨架兜底（阶段 2）。
 *
 * lazy() 本身不变 —— 它负责「按需拆包」；本阶段补的是「切换时不该白屏」：
 *   - 启动后空闲时把其余面板的 chunk 逐步拉下来（prefetchPanelsIdle）；
 *   - 真没加载完时才用 PanelSkeleton 兜底，骨架尺寸与真实面板一致。
 */
import { PanelSkeleton } from '@/components/panels/PanelSkeleton'
import { panelIdFor } from '@/lib/panelPrefetch'
import { PANEL_BY_ID, PANELS, usePanelOpenState } from '@/lib/panelRegistry'

/**
 * 重量级功能面板改为按需加载。
 *
 * 这些面板即使都自带 `if (!open) return null` 守卫、不产生渲染开销，
 * 代码本身仍会全部打进首包并在启动时求值。拆出去之后只有真正打开时才取 chunk。
 * 注意：挂载条件必须与面板自身的守卫一致，否则会破坏它们首次打开时的
 * 数据加载副作用（如 diag 的 loadSections）。
 */
const ConnectionEditor = lazy(() =>
  import('@/components/connections/ConnectionEditor').then((m) => ({ default: m.ConnectionEditor }))
)
const CommandCenter = lazy(() =>
  import('@/components/commands/CommandCenter').then((m) => ({ default: m.CommandCenter }))
)
const CommandEditor = lazy(() =>
  import('@/components/commands/CommandEditor').then((m) => ({ default: m.CommandEditor }))
)
const SettingsPanel = lazy(() =>
  import('@/components/settings/SettingsPanel').then((m) => ({ default: m.SettingsPanel }))
)
/*
 * 变量填写 / 危险确认弹窗：只在执行流水线真的挂起时才出现，欢迎页首帧用不到。
 * 两个 lazy 共用同一个 loader，模块缓存保证只取一次 chunk；
 * 挂载条件与组件内部的 `if (!pending) return null` 守卫一致，
 * 组件里的 useOverlayEscape 随挂载/卸载入栈出栈，行为与常驻时等价。
 */
const loadExecutionDialogs = (): Promise<typeof ExecutionDialogsModule> =>
  import('@/components/execution/ExecutionDialogs')
const VariablePromptDialog = lazy(() =>
  loadExecutionDialogs().then((m) => ({ default: m.VariablePromptDialog }))
)
const DangerConfirmDialog = lazy(() =>
  loadExecutionDialogs().then((m) => ({ default: m.DangerConfirmDialog }))
)

export interface CommandEditorState {
  open: boolean
  initial: Command | null
  presetGroup: string | undefined
}

/**
 * 外壳末尾的弹窗/模态编排：命令中心、连接/命令编辑器、按需面板、设置与全局对话框。
 *
 * 渲染为 Fragment，DOM 仍是根容器的直接子节点，层级与顺序和拆分前一致。
 */
export function AppOverlays({
  cmdEditor,
  onCloseCmdEditor,
  onEditCommand
}: {
  cmdEditor: CommandEditorState
  onCloseCmdEditor: () => void
  onEditCommand: (initial: Command | null, presetGroup?: string) => void
}): React.JSX.Element {
  const settingsOpen = useLayoutStore((s) => s.settingsOpen)
  const setSettingsOpen = useLayoutStore((s) => s.setSettingsOpen)

  // 按需加载面板的挂载条件：唯一来源在 panelRegistry（usePanelOpenState）
  const openState = usePanelOpenState()
  /*
   * 骨架标题：从「当前打开的面板」反推，让兜底时不出现「加载中…」这种无信息文案。
   * 用 panelIdFor 而不是自己判断顺序，保证与下面的挂载顺序是同一份真相。
   */
  const { t } = useI18n()
  const currentPanel = panelIdFor(openState)
  const commandCenterOpen = useUiStore((s) => s.commandCenterOpen)
  const panelSkeletonTitle = currentPanel ? t(PANEL_BY_ID[currentPanel].titleKey) : undefined

  const connEditorOpen = useUiStore((s) => s.connEditorOpen)
  const editingConn = useUiStore((s) => s.editingConn)
  const connPreset = useUiStore((s) => s.connPreset)
  const closeConnEditor = useUiStore((s) => s.closeConnEditor)

  const varPending = useExecutionStore((s) => Boolean(s.pending))
  const dangerPending = useExecutionStore((s) => Boolean(s.danger))

  const [pendingCloseToken, setPendingCloseToken] = useState<string | null>(null)
  const pendingCloseTokenRef = useRef<string | null>(null)

  /*
   * 订阅主进程关窗请求事件
   */
  useEffect(() => {
    const unsubscribe = window.api.on.winCloseRequest(({ token }) => {
      handleWinCloseRequest(
        token,
        useSftpStore.getState,
        window.api.win.replyClose,
        (nextToken) => {
          pendingCloseTokenRef.current = nextToken
          setPendingCloseToken(nextToken)
        }
      )
    })
    return unsubscribe
  }, [])

  const handleSaveAllAndClose = async (): Promise<void> => {
    const token = pendingCloseTokenRef.current
    if (token === null) return

    const allClean = await saveAllAndCheckClean(useSftpStore.getState)

    if (allClean) {
      // 全部保存成功且干净，放行关闭
      pendingCloseTokenRef.current = null
      setPendingCloseToken(null)
      void window.api.win.replyClose({ token, action: 'allow' })
    } else {
      // 有文件保存失败/冲突/仍在加载/保存期间又被修改
      pendingCloseTokenRef.current = null
      setPendingCloseToken(null)
      void window.api.win.replyClose({ token, action: 'cancel' })
      useToastStore.getState().push({
        kind: 'warning',
        title: t('editor.saveAllFailedTitle'),
        detail: t('editor.saveAllFailedDetail')
      })
    }
  }

  const handleDiscardAndClose = (): void => {
    const token = pendingCloseTokenRef.current
    if (token === null) return
    pendingCloseTokenRef.current = null
    setPendingCloseToken(null)
    void window.api.win.replyClose({ token, action: 'allow' })
  }

  const handleCancelClose = (): void => {
    const token = pendingCloseTokenRef.current
    if (token === null) return
    pendingCloseTokenRef.current = null
    setPendingCloseToken(null)
    void window.api.win.replyClose({ token, action: 'cancel' })
  }

  /*
   * 启动后空闲时预取弹窗 chunk：用户第一次点带变量/危险命令时弹窗即刻出现，
   * 不会因为现取 chunk 慢半拍。失败静默，真正需要时 lazy() 会再试。
   */
  useEffect(() => {
    const timer = setTimeout(() => {
      loadExecutionDialogs().catch(() => undefined)
    }, 1500)
    return () => clearTimeout(timer)
  }, [])

  return (
    <>
      {commandCenterOpen && (
        <Suspense fallback={null}>
          <CommandCenter onEdit={onEditCommand} />
        </Suspense>
      )}
      {connEditorOpen && (
        <Suspense fallback={null}>
          <ConnectionEditor
            open={connEditorOpen}
            initial={editingConn}
            preset={connPreset}
            onClose={closeConnEditor}
          />
        </Suspense>
      )}
      {cmdEditor.open && (
        <Suspense fallback={null}>
          <CommandEditor
            open={cmdEditor.open}
            initial={cmdEditor.initial}
            presetGroup={cmdEditor.presetGroup}
            onClose={onCloseCmdEditor}
          />
        </Suspense>
      )}
      {/*
        * 按需加载的功能面板：只有对应开关打开时才挂载并拉取 chunk。
        *
        * fallback 从 null 换成了 PanelSkeleton：null 会让「首次切换」直接白屏，
        * 而白屏正是本阶段要消灭的现象。骨架只在预加载没赶上时才出现。
        */}
      <div
        data-panel-current={currentPanel ?? ''}
        className="contents"
      >
        <Suspense fallback={<PanelSkeleton title={panelSkeletonTitle} />}>
          {PANELS.map((panel) => {
            if (!openState[panel.id]) return null
            const Panel = panel.component
            return <Panel key={panel.id} />
          })}
        </Suspense>
      </div>
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsPanel open={settingsOpen} onClose={() => setSettingsOpen(false)} />
        </Suspense>
      )}
      {varPending && (
        <Suspense fallback={null}>
          <VariablePromptDialog />
        </Suspense>
      )}
      {dangerPending && (
        <Suspense fallback={null}>
          <DangerConfirmDialog />
        </Suspense>
      )}
      {pendingCloseToken !== null && (
        <UnsavedExitDialog
          open={pendingCloseToken !== null}
          dirtyTabs={checkDirtyDocuments(useSftpStore.getState()).dirtyTabs}
          onSaveAll={handleSaveAllAndClose}
          onDiscardAll={handleDiscardAndClose}
          onCancel={handleCancelClose}
        />
      )}
      <ToastHost />
    </>
  )
}
