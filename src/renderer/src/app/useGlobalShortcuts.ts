import { useEffect } from 'react'
import { hasOpenOverlay, overlayDepth } from '@/lib/overlayKeys'
import { matchShortcut, matchShortcutIgnoringShift, resolveShortcuts } from '@/lib/shortcuts'
import { useSettingsStore } from '@/stores/settingsStore'
import { useSessionStore } from '@/stores/sessionStore'
import { useLayoutStore } from '@/stores/layoutStore'
import { useSftpStore } from '@/stores/sftpStore'
import { useSplitStore } from '@/stores/splitStore'
import { useUiStore } from '@/stores/uiStore'
import { focusSiblingPane } from './focusSiblingPane'

/** 全局快捷键（capture 阶段，避免被终端吞掉；组合键可自定义） */
export function useGlobalShortcuts(): void {
  const shortcuts = useSettingsStore((s) => s.settings.shortcuts)
  const openConnEditor = useUiStore((s) => s.openConnEditor)
  const setSettingsOpen = useLayoutStore((s) => s.setSettingsOpen)

  useEffect(() => {
    const map = resolveShortcuts(shortcuts)
    const onKey = (e: KeyboardEvent): void => {
      const consume = (): void => {
        e.preventDefault()
        e.stopPropagation()
      }

      /*
       * 焦点在终端里时，终端专属快捷键让给终端自己。
       *
       * 这个监听是 capture 阶段，比 xterm 的 keydown 早：用户把某个全局动作
       * 绑到了 Ctrl+F（终端搜索）这类终端动作的同一组合上时，capture 先吃掉，
       * 终端永远收不到。终端的键位（Ctrl+C 复制/中断、Ctrl+F 搜索、
       * Ctrl+V 粘贴）由 TerminalView 自己按 attachCustomKeyEventHandler 判定，
       * 这里只要认出「这是终端作用域的键」就直接放行。
       */
      const inTerminal = Boolean(document.activeElement?.closest('.xterm'))
      if (
        inTerminal &&
        (matchShortcut(e, map.terminalSearch) ||
          matchShortcut(e, map.terminalCopy) ||
          matchShortcut(e, map.terminalPaste))
      ) {
        return
      }

      /*
       * 有弹层开着就整体让路。
       *
       * 这个监听挂在 capture 阶段（必须的，否则终端的 keydown 会先吃掉 Ctrl+K
       * 之类的组合），代价是它比任何组件内监听都早 —— 设置面板里「录制快捷键」
       * 录 Ctrl+K 会直接弹出命令中心，永远录不进去。弹层在场时把分发交还给它。
       *
       * 唯一例外是命令中心自己：Ctrl+K 是开关式快捷键，让路的话它只能开不能关，
       * 用户只能先点一下再按 Esc。层数恰为 1（栈顶就是它、没有叠着变量框）时
       * 放行这一条；叠了子层或开着别的弹窗时仍旧整体让路。
       */
      const commandCenterOnly = overlayDepth() === 1 && useUiStore.getState().commandCenterOpen
      if (hasOpenOverlay() && !commandCenterOnly) return

      /*
       * 编辑器文件标签在前台时，Ctrl+Tab / Ctrl+Shift+W 先服务于这个标签：
       * 前者退回终端，后者交给编辑器走未保存确认。否则会误关掉后台终端会话。
       */
      const sftp = useSftpStore.getState()
      const editorVisible = sftp.editing !== null && sftp.editorTabActive
      if (editorVisible && matchShortcut(e, map.closeTab)) {
        consume()
        sftp.requestCloseEditor()
        return
      }
      if (
        editorVisible &&
        (matchShortcut(e, map.nextTab) || matchShortcutIgnoringShift(e, map.nextTab))
      ) {
        consume()
        sftp.setEditorTabActive(false)
        return
      }

      if (matchShortcut(e, map.commandCenter)) {
        consume()
        useUiStore.getState().toggleCommandCenter()
        return
      }
      if (hasOpenOverlay()) return

      if (matchShortcut(e, map.newConnection)) {
        consume()
        openConnEditor(null)
      } else if (matchShortcut(e, map.settings)) {
        consume()
        setSettingsOpen(true)
      } else if (matchShortcut(e, map.togglePanel)) {
        consume()
        // Ctrl+B：折叠/展开左侧边栏
        useLayoutStore.getState().toggleSidebar()
      } else if (matchShortcut(e, map.toggleCommandRail)) {
        consume()
        // Ctrl+Alt+B：折叠/展开右侧命令栏（与侧边栏分开，各管一块）
        useLayoutStore.getState().toggleCommandRail()
      } else if (matchShortcut(e, map.toggleZen)) {
        consume()
        // Ctrl+Shift+Z：专注模式（双栏一起收起，退出时按进入前的快照精准还原）
        useLayoutStore.getState().toggleZenMode()
      } else if (matchShortcut(e, map.paneLeft) && focusSiblingPane('left')) {
        consume()
      } else if (matchShortcut(e, map.paneRight) && focusSiblingPane('right')) {
        consume()
      } else if (matchShortcut(e, map.paneUp) && focusSiblingPane('up')) {
        consume()
      } else if (matchShortcut(e, map.paneDown) && focusSiblingPane('down')) {
        consume()
      } else if (matchShortcut(e, map.nextTab)) {
        consume()
        useSessionStore.getState().cycle(e.shiftKey ? -1 : 1)
      } else if (matchShortcutIgnoringShift(e, map.nextTab)) {
        /*
         * Ctrl+Shift+Tab = 上一个标签。
         * 上面分支的精确比对要求 shift 一致，nextTab 默认是 Ctrl+Tab（无 shift），
         * 所以 Ctrl+Shift+Tab 根本命中不了 —— 那个 `? -1 : 1` 的反向分支是死代码。
         * 这里补一个忽略 shift 的兜底，专门承接反向切换。
         */
        consume()
        useSessionStore.getState().cycle(-1)
      } else if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        consume()
        const { activeId: current, openTerminal } = useSessionStore.getState()
        if (current) openTerminal(current)
      } else if (matchShortcut(e, map.closeTab)) {
        consume()
        /*
         * 走 splitStore.closePane：有分屏时只关焦点那一格（树收缩），
         * 没分屏时它内部直接 close(id)。用户按 Ctrl+Shift+W 想看的是
         * 「关掉我正在看的这个」，而不是「连带另三格一起关」。
         */
        const { activeId: current } = useSessionStore.getState()
        if (current) useSplitStore.getState().closePane(current)
      }
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => window.removeEventListener('keydown', onKey, { capture: true })
  }, [shortcuts, openConnEditor, setSettingsOpen])
}
