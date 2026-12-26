import { useCallback, useState } from 'react'
import { terminalRegistry } from '@/stores/sessionStore'
import { clearTerminalInputBuffer } from '@/stores/cwdStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { analyzePaste, type PasteAnalysis } from '@/lib/pasteGuard'
import { isTerminalSensitiveContext } from './terminalInput'

export interface PasteRequest {
  text: string
  analysis: PasteAnalysis
  /** 当前终端正处于密码/口令提示行或备用屏 */
  sensitiveContext: boolean
}

/**
 * 三处粘贴入口（快捷键 / 右键菜单 / 右键直接粘贴）的唯一汇合点。
 *
 * 单行内容走 else 分支，与改造前的行为逐字节一致：不弹窗、不加延时、
 * 不抢焦点。只有 pasteGuard 判定需要确认时才会拦下来 —— 拦截本身必须
 * 便宜，因为它挂在每一次 Ctrl+V 上。
 *
 * 终端处于密码/口令提示行或备用屏时，无论是否弹出确认框，均立即清空本地行缓冲，
 * 避免敏感粘贴内容落入命令行追踪或历史记录。
 */
export function usePasteRequest(sessionId: string): {
  pasteRequest: PasteRequest | null
  setPasteRequest: (req: PasteRequest | null) => void
  requestPaste: (raw: string) => void
} {
  /* 待确认的多行粘贴；非空时渲染确认框 */
  const [pasteRequest, setPasteRequest] = useState<PasteRequest | null>(null)

  const requestPaste = useCallback(
    (raw: string): void => {
      if (!raw) return
      const entry = terminalRegistry.get(sessionId)
      const sensitiveContext = entry ? isTerminalSensitiveContext(entry.term) : false
      if (sensitiveContext) clearTerminalInputBuffer(sessionId)
      const { terminal, dangerPatterns } = useSettingsStore.getState().settings
      const analysis = analyzePaste(raw, dangerPatterns, terminal.confirmMultilinePaste !== false)
      if (!analysis.shouldConfirm) {
        /*
         * 这里刻意只写本地 xterm，不自己再广播一遍：term.paste() 会触发
         * onData，而那条路已经统一走 sendTerminalInput —— 同步开启时自然
         * 跟着广播。在这里补一次广播等于每个字符发两遍。
         */
        entry?.term.paste(raw)
        entry?.term.focus()
        return
      }
      setPasteRequest({ text: raw, analysis, sensitiveContext })
    },
    [sessionId]
  )

  return { pasteRequest, setPasteRequest, requestPaste }
}
