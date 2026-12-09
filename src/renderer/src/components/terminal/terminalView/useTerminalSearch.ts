import { useEffect, useState } from 'react'
import { terminalRegistry } from '@/stores/sessionStore'
import type { SearchCount } from './types'

export interface TerminalSearch {
  open: boolean
  setOpen: (open: boolean) => void
  text: string
  setText: (text: string) => void
  count: SearchCount
  setCount: (count: SearchCount) => void
  run: (text: string, backwards?: boolean) => void
  close: () => void
}

/**
 * 终端查找条的状态与动作；串口关键字命中按钮通过窗口事件直接拉起本会话的查找条。
 */
export function useTerminalSearch(sessionId: string): TerminalSearch {
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const onKeywordSearch = (e: Event): void => {
      const detail = (e as CustomEvent<{ sessionId?: string }>).detail
      if (detail?.sessionId === sessionId) setOpen(true)
    }
    window.addEventListener('portix:serial-keyword-search', onKeywordSearch)
    return () => window.removeEventListener('portix:serial-keyword-search', onKeywordSearch)
  }, [sessionId])
  const [text, setText] = useState('')
  const [count, setCount] = useState<SearchCount>({
    index: -1,
    count: 0
  })

  /*
   * 必须带 decorations 调用 findNext/findPrevious。
   *
   * @xterm/addon-search 在 options.decorations 缺省时会直接短路返回，
   * 既不画匹配括号也不派发 onDidChangeResults —— 于是查找框永远显示「无结果」，
   * 命中了也看不见。颜色用半透明，深浅两套主题下都不至于糊掉文字。
   */
  const searchOptions = {
    caseSensitive: false,
    decorations: {
      matchBackground: 'rgba(255, 196, 0, 0.35)',
      matchOverviewRuler: '#ffc400',
      activeMatchBackground: 'rgba(255, 122, 0, 0.65)',
      activeMatchColorOverviewRuler: '#ff7a00'
    }
  }
  const run = (value: string, backwards = false): void => {
    const entry = terminalRegistry.get(sessionId)
    if (!entry) return
    if (!value) {
      /* 清空输入时把高亮一起收掉，别留一块黄底在屏幕上 */
      entry.search.clearDecorations()
      setCount({ index: -1, count: 0 })
      return
    }
    if (backwards) entry.search.findPrevious(value, searchOptions)
    else entry.search.findNext(value, searchOptions)
  }

  const close = (): void => {
    setOpen(false)
    terminalRegistry.get(sessionId)?.search.clearDecorations()
    terminalRegistry.get(sessionId)?.term.focus()
  }

  return { open, setOpen, text, setText, count, setCount, run, close }
}
