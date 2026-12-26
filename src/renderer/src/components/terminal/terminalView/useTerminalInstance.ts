import { useEffect } from 'react'
import type { Terminal } from '@xterm/xterm'
import { terminalRegistry, useSessionStore } from '@/stores/sessionStore'
import {
  applyOsc7,
  applyOscTitle,
  clearTerminalInputBuffer,
  feedTerminalInput
} from '@/stores/cwdStore'
import { useSplitStore } from '@/stores/splitStore'
import { forgetSessionData, markSessionReady } from '@/lib/sessionDataBus'
import { createTerminal } from './createTerminal'
import { attachInputGuards } from './inputGuards'
import {
  isTerminalSensitiveContext,
  readActiveNormalLine,
  sendTerminalInput
} from './terminalInput'
import type { MutableRef, ReadonlyRef, SearchCount } from './types'

interface TerminalInstanceOptions {
  sessionId: string
  containerRef: ReadonlyRef<HTMLDivElement | null>
  termRef: MutableRef<Terminal | null>
  webglRef: MutableRef<{ dispose(): void } | null>
  tempFontSizeRef: MutableRef<number | null>
  requestPaste: (raw: string) => void
  setSearchOpen: (open: boolean) => void
  setSearchCount: (count: SearchCount) => void
}

/**
 * 初始化（每个会话一次）：建 xterm、挂 fit 合帧、输入/OSC/搜索计数/守卫监听，
 * 注册到 terminalRegistry 并标记数据就绪；卸载时按原顺序逐项释放。
 *
 * 依赖里额外列出的 ref 与 setState 都是稳定引用，不会导致终端重建；
 * requestPaste 是 useCallback([sessionId])，与 sessionId 同源。
 */
export function useTerminalInstance({
  sessionId,
  containerRef,
  termRef,
  webglRef,
  tempFontSizeRef,
  requestPaste,
  setSearchOpen,
  setSearchCount
}: TerminalInstanceOptions): void {
  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const { term, fit, search } = createTerminal(el)
    termRef.current = term

    const doFit = (): void => {
      if (
        !containerRef.current ||
        containerRef.current.clientWidth === 0 ||
        containerRef.current.clientHeight === 0
      ) {
        return
      }
      try {
        fit.fit()
      } catch {
        return
      }
      if (term.cols > 0 && term.rows > 0) {
        useSessionStore.getState().setSize(sessionId, term.cols, term.rows)
        void window.api.session.resize(sessionId, term.cols, term.rows)
      }
    }

    // fit 合帧：ResizeObserver 在拖动窗口时会高频触发，若每次都新排一个 rAF
    // 而不取消上一个，回调会无上限积压（每个都做一次 fit + IPC 往返）。
    // 这里保留唯一的待执行句柄，重复触发只覆盖，确保每帧最多 fit 一次。
    let fitRaf = 0
    let disposed = false
    const scheduleFit = (): void => {
      if (disposed || fitRaf) return
      fitRaf = requestAnimationFrame(() => {
        fitRaf = 0
        /*
         * 拖分隔条期间不 fit。
         *
         * 拖拽时每帧容器宽度都在变，ResizeObserver 跟着每帧触发；
         * 而 fit.fit() 会让 xterm 重排整屏（换行位置全变、回滚区重建），
         * 拖起来画面剧烈抖动，每次 fit 还带一次 resize IPC 往返。
         * 松手时 splitStore 把 draggingSplit 置 false 并 refitTick+1，
         * 由 useTerminalSettings 里的 effect 统一补一次 fit。
         */
        if (useSplitStore.getState().draggingSplit) return
        doFit()
      })
    }

    scheduleFit()
    // 字体异步加载完成后等宽字形进位宽可能微调，补排一次 fit 防止列数漂移
    void document.fonts?.ready.then(() => {
      if (!disposed) scheduleFit()
    })
    const resizeObserver = new ResizeObserver(scheduleFit)
    resizeObserver.observe(el)

    // 输入 -> 主进程
    const dataDisposer = term.onData((data) => {
      const st = useSessionStore.getState().sessions.find((x) => x.id === sessionId)?.status
      if (st === 'disconnected' || st === 'error') {
        // 断开状态下按回车直接重连
        if (data === '\r') useSessionStore.getState().reconnect(sessionId)
        return
      }
      /*
       * 终端处于密码/口令提示行或备用屏（vim/less/htop 等全屏程序）时，
       * 严禁将输入/粘贴内容送入本地行缓冲或历史追踪，并立即清空旧缓冲。
       */
      if (isTerminalSensitiveContext(term)) {
        clearTerminalInputBuffer(sessionId)
      } else {
        const activeLine = /[\r\n]/.test(data) ? readActiveNormalLine(term) : null
        feedTerminalInput(sessionId, data, activeLine)
      }
      sendTerminalInput(sessionId, data)
    })

    /*
     * OSC 7：远端 shell 配了 shell-integration 时会上报真实 cwd，
     * 用来校正上面那层本地解析。没配的机器上永远收不到，也就零成本。
     */
    const oscDisposer = term.parser.registerOscHandler(7, (payload) => {
      applyOsc7(sessionId, payload)
      return true
    })

    /*
     * OSC 0 / OSC 2 窗口标题：Ubuntu / Debian / RHEL / CentOS / Fedora 默认 bash
     * 都会在每次提示符发 `user@host: ~/dir`（而 SSH 下默认不发 OSC 7）。
     * 用它补齐 Tab 补全、方向键历史、`cd -`、别名/脚本切目录，以及失败 cd 的回正。
     */
    const titleDisposer = term.onTitleChange((title) => {
      applyOscTitle(sessionId, title)
    })

    // 搜索计数
    const searchResultDisposer = search.onDidChangeResults(({ resultIndex, resultCount }) => {
      setSearchCount({ index: resultIndex, count: resultCount })
    })

    const disposeGuards = attachInputGuards({
      term,
      el,
      tempFontSizeRef,
      scheduleFit,
      requestPaste,
      openSearch: () => setSearchOpen(true)
    })

    terminalRegistry.set(sessionId, { term, fit, search })

    /*
     * 就绪点必须在 registry.set 之后：缓冲里的普通输出要能找到 xterm 实例。
     * ZMODEM 协议帧已在主进程被截走，这里不再需要等 Sentry 建立。
     */
    markSessionReady(sessionId)

    return () => {
      disposed = true
      forgetSessionData(sessionId)
      terminalRegistry.delete(sessionId)
      if (webglRef.current) {
        try {
          webglRef.current.dispose()
        } catch {
          /* 已释放 */
        }
        webglRef.current = null
      }
      termRef.current = null
      disposeGuards()
      cancelAnimationFrame(fitRaf)
      resizeObserver.disconnect()
      dataDisposer.dispose()
      oscDisposer.dispose()
      titleDisposer.dispose()
      searchResultDisposer.dispose()
      term.dispose()
    }
  }, [
    sessionId,
    requestPaste,
    containerRef,
    termRef,
    webglRef,
    tempFontSizeRef,
    setSearchOpen,
    setSearchCount
  ])
}
