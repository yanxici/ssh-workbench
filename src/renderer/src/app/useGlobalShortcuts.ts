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

/** 一条全局快捷键：match 命中后执行 run；run 显式返回 false 表示未处理，不拦截按键 */
interface ShortcutHandler {
  match: () => boolean
  run: () => boolean | void
}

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
      const hit = (combo: string | undefined): boolean =>
        Boolean(combo && matchShortcut(e, combo))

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
        (hit(map.terminalSearch) || hit(map.terminalCopy) || hit(map.terminalPaste))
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
       * 唯一例外是命令中心自己：Ctrl+K 是开关式快捷键，让路的话它只能开不能关。
       * 层数恰为 1（栈顶就是它、没有叠着变量框）时放行这一条；其余一律让路。
       */
      if (hasOpenOverlay()) {
        const commandCenterOnly = overlayDepth() === 1 && useUiStore.getState().commandCenterOpen
        if (commandCenterOnly && hit(map.commandCenter)) {
          consume()
          useUiStore.getState().toggleCommandCenter()
        }
        return
      }

      /*
       * 编辑器文件标签在前台时，Ctrl+Tab / Ctrl+Shift+W 先服务于这个标签：
       * 前者退回终端，后者交给编辑器走未保存确认。否则会误关掉后台终端会话。
       */
      const sftp = useSftpStore.getState()
      const editorVisible = sftp.activeEditorKey !== null
      const editorHandlers: ShortcutHandler[] = [
        {
          match: () => hit(map.closeTab),
          run: () => {
            if (sftp.activeEditorKey) sftp.requestCloseEditorTab(sftp.activeEditorKey)
          }
        },
        {
          match: () => hit(map.nextTab) || Boolean(matchShortcutIgnoringShift(e, map.nextTab)),
          run: () => sftp.clearActiveWorkspaceFileTab()
        }
      ]

      const globalHandlers: ShortcutHandler[] = [
        {
          match: () => hit(map.commandCenter),
          run: () => useUiStore.getState().toggleCommandCenter()
        },
        { match: () => hit(map.newConnection), run: () => openConnEditor(null) },
        { match: () => hit(map.settings), run: () => setSettingsOpen(true) },
        // Ctrl+B：折叠/展开左侧边栏
        { match: () => hit(map.togglePanel), run: () => useLayoutStore.getState().toggleSidebar() },
        // Ctrl+Alt+B：折叠/展开右侧命令栏（与侧边栏分开，各管一块）
        {
          match: () => hit(map.toggleCommandRail),
          run: () => useLayoutStore.getState().toggleCommandRail()
        },
        // Ctrl+Shift+Z：专注模式（双栏一起收起，退出时按进入前的快照精准还原）
        { match: () => hit(map.toggleZen), run: () => useLayoutStore.getState().toggleZenMode() },
        // 分屏焦点移动：没有相邻格时返回 false，不拦截按键
        { match: () => hit(map.paneLeft), run: () => focusSiblingPane('left') },
        { match: () => hit(map.paneRight), run: () => focusSiblingPane('right') },
        { match: () => hit(map.paneUp), run: () => focusSiblingPane('up') },
        { match: () => hit(map.paneDown), run: () => focusSiblingPane('down') },
        {
          match: () => hit(map.nextTab),
          run: () => useSessionStore.getState().cycle(e.shiftKey ? -1 : 1)
        },
        /*
         * Ctrl+Shift+Tab = 上一个标签。
         * 上一条的精确比对要求 shift 一致，nextTab 默认是 Ctrl+Tab（无 shift），
         * 所以 Ctrl+Shift+Tab 命中不了；这里补一个忽略 shift 的兜底，专门承接反向切换。
         */
        {
          match: () => Boolean(matchShortcutIgnoringShift(e, map.nextTab)),
          run: () => useSessionStore.getState().cycle(-1)
        },
        /*
         * Ctrl+Shift+T：有活跃会话就按它的类型开同类终端（SSH 复用连接、本地再起 PTY），
         * 一个标签都没有时直接开本地终端 —— 以前这时按键什么也不发生。
         */
        {
          match: () => hit(map.newTerminal),
          run: () => {
            const { activeId: current, openTerminal, openLocal } = useSessionStore.getState()
            if (current) openTerminal(current)
            else void openLocal()
          }
        },
        /*
         * 走 splitStore.closePane：有分屏时只关焦点那一格（树收缩），
         * 没分屏时它内部直接 close(id)。用户按 Ctrl+Shift+W 想看的是
         * 「关掉我正在看的这个」，而不是「连带另三格一起关」。
         */
        {
          match: () => hit(map.closeTab),
          run: () => {
            const { activeId: current } = useSessionStore.getState()
            if (current) useSplitStore.getState().closePane(current)
          }
        }
      ]

      const handlers = editorVisible ? [...editorHandlers, ...globalHandlers] : globalHandlers
      for (const h of handlers) {
        if (!h.match()) continue
        if (h.run() === false) continue
        consume()
        return
      }
    }
    window.addEventListener('keydown', onKey, { capture: true })
    return () => window.removeEventListener('keydown', onKey, { capture: true })
  }, [shortcuts, openConnEditor, setSettingsOpen])
}
