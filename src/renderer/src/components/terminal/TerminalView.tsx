import type * as React from 'react'
import { useRef } from 'react'
// 终端样式随终端 chunk 按需加载（原在 main.tsx 静态引入，会阻塞欢迎页首绘）
import '@xterm/xterm/css/xterm.css'
import type { Terminal } from '@xterm/xterm'
import type { SessionUi } from '@/stores/sessionStore'
import { terminalRegistry } from '@/stores/sessionStore'
import { clearTerminalInputBuffer } from '@/stores/cwdStore'
import { isTerminalSensitiveContext } from './terminalView/terminalInput'
import { ContextMenu } from '@/components/ui'
import { PasteConfirmDialog } from './PasteConfirmDialog'
import { SerialBootBar } from './SerialBootBar'
import { usePasteRequest } from './terminalView/usePasteRequest'
import { useTerminalSearch } from './terminalView/useTerminalSearch'
import { useTerminalInstance } from './terminalView/useTerminalInstance'
import { useTerminalSettings } from './terminalView/useTerminalSettings'
import { useTerminalDrop } from './terminalView/useTerminalDrop'
import { useTerminalMenu } from './terminalView/useTerminalMenu'
import { TerminalSearchBar } from './terminalView/TerminalSearchBar'
import { DropHintOverlay } from './terminalView/DropHintOverlay'
import { TerminalStatusOverlay } from './terminalView/TerminalStatusOverlay'

/**
 * 终端视图：一个 SessionUi 对应一个 xterm 实例。
 * - 实例挂到 terminalRegistry，会话数据事件由 App 层写入；
 * - 容器尺寸变化（含标签切换、窗口缩放）自动 fit 并同步 cols/rows 到主进程；
 * - Ctrl+F 打开搜索条，右键菜单提供 复制/粘贴/全选/清屏/查找。
 *
 * 本文件只做编排：各职责见 ./terminalView 下的同名模块。
 * hook 调用顺序有讲究 —— useTerminalInstance 必须排在 useTerminalSettings 之前，
 * 同一轮提交里后者的 effect 才能拿到已注册的 xterm 实例。
 */
export function TerminalView({
  session,
  active,
  visible = active
}: {
  session: SessionUi
  active: boolean
  visible?: boolean
}): React.JSX.Element {
  const sessionId = session.id
  const containerRef = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal | null>(null)
  const webglRef = useRef<{ dispose(): void } | null>(null)
  const tempFontSizeRef = useRef<number | null>(null)

  const search = useTerminalSearch(sessionId)
  const { pasteRequest, setPasteRequest, requestPaste } = usePasteRequest(sessionId)

  /* ---------- 初始化（每个会话一次） ---------- */
  useTerminalInstance({
    sessionId,
    containerRef,
    termRef,
    webglRef,
    tempFontSizeRef,
    requestPaste,
    setSearchOpen: search.setOpen,
    setSearchCount: search.setCount
  })

  /* ---------- 设置 / WebGL / 补 fit ---------- */
  useTerminalSettings({
    sessionId,
    active,
    visible,
    sessionStatus: session.status,
    termRef,
    webglRef,
    tempFontSizeRef
  })

  const drop = useTerminalDrop(session)
  const { menu, closeMenu, menuItems, handleContextMenu } = useTerminalMenu({
    session,
    requestPaste,
    openSearch: () => search.setOpen(true)
  })

  /* ---------- 状态覆盖层 ---------- */
  const showOverlay = session.status !== 'connected'

  return (
    <div className="relative flex h-full flex-col bg-app">
      {
        /* 串口会话顶部的刷机引导条（SSH 会话不渲染） */
      }
      {session.kind === 'serial' && <SerialBootBar session={session} />}

      {
        /* 终端挂载点：外层留呼吸边距，内层容器不设 padding，保证 fit 计算的尺寸精确 */
      }
      <div className="min-h-0 flex-1 px-3.5 py-2.5">
        <div
          ref={containerRef}
          className="h-full w-full"
          onContextMenu={handleContextMenu}
          /* 拖文件进终端 = 上传到远端（默认 SFTP 直传 cwd，Alt 或设置项切 trzsz），见 useTerminalDrop */
          onDragOver={drop.onDragOver}
          onDragLeave={drop.onDragLeave}
          onDrop={drop.onDrop}
        />

        {drop.dropHint && drop.dropHint.action !== 'ignore' && (
          <DropHintOverlay dropHint={drop.dropHint} />
        )}
      </div>

      {search.open && <TerminalSearchBar search={search} />}

      {showOverlay && <TerminalStatusOverlay session={session} />}

      {
        /* 多行粘贴确认框：挂在终端容器之外，免得成为 xterm 兄弟节点影响 fit */
      }
      {pasteRequest && (
        <PasteConfirmDialog
          target={session.title || session.target}
          analysis={pasteRequest.analysis}
          text={pasteRequest.text}
          onCancel={() => {
            setPasteRequest(null)
            /* 取消后把焦点还给终端：用户接下来大概率要继续敲命令 */
            terminalRegistry.get(sessionId)?.term.focus()
          }}
          onConfirm={(finalText) => {
            setPasteRequest(null)
            const entry = terminalRegistry.get(sessionId)
            if (pasteRequest.sensitiveContext || (entry && isTerminalSensitiveContext(entry.term))) {
              clearTerminalInputBuffer(sessionId)
            }
            entry?.term.paste(finalText)
            entry?.term.focus()
          }}
        />
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={closeMenu} />}
    </div>
  )
}
