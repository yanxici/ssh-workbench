import type { Terminal } from '@xterm/xterm'
import { useSettingsStore } from '@/stores/settingsStore'
import { matchShortcut, resolveShortcuts } from '@/lib/shortcuts'
import { call } from '@/lib/ipc'
import { hasOpenOverlay } from '@/lib/overlayKeys'
import { decideTerminalCopy, stepTempFontSize } from '@/lib/terminalUx'
import type { MutableRef } from './types'

interface InputGuardOptions {
  term: Terminal
  el: HTMLElement
  tempFontSizeRef: MutableRef<number | null>
  scheduleFit: () => void
  requestPaste: (raw: string) => void
  openSearch: () => void
}

/**
 * 挂上键盘快捷键、选中即复制、Ctrl+滚轮临时缩放与原生粘贴接管，返回统一的释放函数。
 * 释放顺序与挂载前的单文件实现一致：先清复制定时器，再撤选区监听，最后撤容器事件。
 */
export function attachInputGuards({
  term,
  el,
  tempFontSizeRef,
  scheduleFit,
  requestPaste,
  openSearch
}: InputGuardOptions): () => void {
  /*
   * 快捷键：复制/粘贴/搜索。
   * 组合键一律从 settingsStore 现取，不再写死 —— 设置页把它们列为可自定义项，
   * 之前硬编码导致「改了没反应」。用 getState() 取而非闭包捕获 settings，
   * 这样用户改完键位立刻生效，不必重建终端（init effect 只依赖 sessionId）。
   */
  term.attachCustomKeyEventHandler((e) => {
    /*
     * 有弹层时一律让 xterm 别管（必须排在 e.type !== 'keydown' 之前）：
     * 否则 keydown 返回 false 不设 _keyDownHandled，随后的 keypress/keyup 仍会进 xterm
     * 把可打印字符/Enter 漏发给远端 SSH 或重新把焦点拉回终端。
     */
    if (hasOpenOverlay()) return false
    if (e.type !== 'keydown') return true
    const map = resolveShortcuts(useSettingsStore.getState().settings.shortcuts)
    const copyAction = decideTerminalCopy(e, map.terminalCopy, term.hasSelection())
    if (copyAction === 'copy') {
      e.preventDefault()
      const selection = term.getSelection()
      if (selection) void call(window.api.clip.write(selection), { silent: true })
      return false
    }
    if (copyAction === 'passthrough') return true
    if (copyAction === 'noop') {
      e.preventDefault()
      return false
    }
    if (matchShortcut(e, map.terminalPaste)) {
      e.preventDefault()
      void call(window.api.clip.read(), { silent: true }).then((text) => {
        if (text) requestPaste(text)
      })
      return false
    }
    if (matchShortcut(e, map.terminalSearch)) {
      e.preventDefault()
      openSearch()
      return false
    }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key === '0') {
      if (tempFontSizeRef.current !== null) {
        e.preventDefault()
        tempFontSizeRef.current = null
        term.options.fontSize = useSettingsStore.getState().settings.terminal.fontSize
        scheduleFit()
        return false
      }
    }
    return true
  })

  // Copy-on-select (debounced to avoid spamming clipboard during drag)
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  const selectionDisposer = term.onSelectionChange(() => {
    if (useSettingsStore.getState().settings.terminal.copyOnSelect !== true) return
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copyTimer = undefined
      if (useSettingsStore.getState().settings.terminal.copyOnSelect !== true) return
      const selection = term.getSelection()
      if (selection) void call(window.api.clip.write(selection), { silent: true })
    }, 120)
  })

  // Per-terminal temporary font zoom via Ctrl+wheel (capture phase so TUI apps do not swallow it)
  const onWheel = (e: WheelEvent): void => {
    if (!e.ctrlKey && !e.metaKey) return
    e.preventDefault()
    e.stopPropagation()
    const base =
      tempFontSizeRef.current ?? useSettingsStore.getState().settings.terminal.fontSize
    const next = stepTempFontSize(base, e.deltaY)
    if (next === base) return
    tempFontSizeRef.current = next
    term.options.fontSize = next
    scheduleFit()
  }
  el.addEventListener('wheel', onWheel, { passive: false, capture: true })

  /*
   * 接管原生粘贴。
   *
   * Ctrl+V 走的是上面那个 keydown 处理器（已经过 requestPaste），但
   * Shift+Insert、鼠标右键系统菜单、输入法工具栏走的都是浏览器原生 paste ——
   * xterm 自己监听 textarea 的 paste 直接写进终端，多行 / 危险命令确认框
   * 全程被绕过。这里在捕获阶段拦下来，把所有来源统一送回唯一入口。
   *
   * 用 capture 且挂在容器上：textarea 是 xterm 内部创建的，我们拿不到稳定引用；
   * 捕获阶段会先经过容器，抢在 xterm 的处理器之前。
   */
  const onNativePaste = (e: ClipboardEvent): void => {
    const text = e.clipboardData?.getData('text') ?? ''
    if (!text) return
    e.preventDefault()
    e.stopPropagation()
    requestPaste(text)
  }
  el.addEventListener('paste', onNativePaste, { capture: true })

  return () => {
    if (copyTimer) clearTimeout(copyTimer)
    selectionDisposer.dispose()
    el.removeEventListener('wheel', onWheel, { capture: true })
    el.removeEventListener('paste', onNativePaste, { capture: true })
  }
}
