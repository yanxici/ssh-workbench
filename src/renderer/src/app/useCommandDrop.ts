import { useEffect, useRef, useState, type DragEvent } from 'react'
import { isCommandDrag, readDraggedCommandId, stripDragPayload } from '@/lib/commandDrag'
import { useSessionStore } from '@/stores/sessionStore'
import { useCommandStore } from '@/stores/commandStore'
import { runCommand } from '@/stores/executionStore'
import { useToastStore } from '@/stores/toastStore'
import { tNow } from '@/i18n'

export interface CommandDrop {
  dragOverTerminal: boolean
  handleTerminalDragOver: (e: DragEvent<HTMLDivElement>) => void
  handleTerminalDragLeave: (e: DragEvent<HTMLDivElement>) => void
  handleTerminalDrop: (e: DragEvent<HTMLDivElement>) => void
}

/** 常用命令拖到终端执行：全局拖拽记账 + 终端容器的 dragover/drop 处理 */
export function useCommandDrop(): CommandDrop {
  const [dragOverTerminal, setDragOverTerminal] = useState(false)
  /** 拖拽期间记录命令 id：dragOver 阶段会清空 dataTransfer，drop 时只能靠它兜底 */
  const dragCommandIdRef = useRef<string | null>(null)

  useEffect(() => {
    const onStart = (e: globalThis.DragEvent): void => {
      const t = e.target
      if (!(t instanceof HTMLElement)) return
      const item = t.closest('[data-cmd-id]')
      dragCommandIdRef.current = item?.getAttribute('data-cmd-id') ?? null
    }
    /*
     * 拖到终端外松手（或按 Esc 取消拖拽）时浏览器只对源元素发 dragend，
     * 容器的 dragleave 未必命中 currentTarget —— 高亮环就一直挂着不消失，
     * 看起来像终端进入了「等待投放」的死状态。全局兜一层。
     */
    const onEnd = (): void => {
      dragCommandIdRef.current = null
      setDragOverTerminal(false)
    }
    window.addEventListener('dragstart', onStart, { capture: true })
    window.addEventListener('dragend', onEnd, { capture: true })
    /*
     * drop 必须走**冒泡**，不能 capture。
     *
     * 终端容器（<main onDrop={handleTerminalDrop}>）在冒泡阶段读取
     * dragCommandIdRef.current 做兜底 —— 因为 handleTerminalDragOver 为了
     * 阻止浏览器默认行为已经把 dataTransfer 的内容清掉了。而 window 上的
     * capture 监听严格早于冒泡：先把它清成 null，handleTerminalDrop 随后
     * 读到 null，拖命令到终端就静默失败（看起来像拖拽根本没生效）。
     * 改成冒泡后，终端先消费，未命中终端的外部投放再由这里兜底清理。
     */
    window.addEventListener('drop', onEnd)
    return () => {
      window.removeEventListener('dragstart', onStart, { capture: true })
      window.removeEventListener('dragend', onEnd, { capture: true })
      window.removeEventListener('drop', onEnd)
    }
  }, [])

  const handleTerminalDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!isCommandDrag(e.dataTransfer.types)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    // 摘掉载荷：既避免终端把 id 当文本插入，也避免后续 dragover/drop 被 xterm 抢走
    stripDragPayload(e.dataTransfer)
    setDragOverTerminal(true)
  }

  const handleTerminalDragLeave = (e: DragEvent<HTMLDivElement>): void => {
    if (e.currentTarget === e.target) setDragOverTerminal(false)
  }

  const handleTerminalDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (!dragOverTerminal) return
    setDragOverTerminal(false)
    e.preventDefault()
    const id = readDraggedCommandId(e.dataTransfer, dragCommandIdRef.current)
    dragCommandIdRef.current = null
    if (!id) return
    if (useSessionStore.getState().sessions.length === 0) {
      useToastStore.getState().push({
        kind: 'warning',
        title: tNow('common.app.dropNoSessionTitle'),
        detail: tNow('common.app.dropNoSessionDetail')
      })
      return
    }
    const cmd = useCommandStore.getState().commands.find((c) => c.id === id)
    if (cmd) runCommand(cmd)
  }

  return { dragOverTerminal, handleTerminalDragOver, handleTerminalDragLeave, handleTerminalDrop }
}
