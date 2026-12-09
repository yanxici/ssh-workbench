import { useCallback, useState } from 'react'
import { terminalRegistry } from '@/stores/sessionStore'
import { useSettingsStore } from '@/stores/settingsStore'
import { analyzePaste, type PasteAnalysis } from '@/lib/pasteGuard'

export interface PasteRequest {
  text: string
  analysis: PasteAnalysis
}

/**
 * 三处粘贴入口（快捷键 / 右键菜单 / 右键直接粘贴）的唯一汇合点。
 *
 * 单行内容走 else 分支，与改造前的行为逐字节一致：不弹窗、不加延时、
 * 不抢焦点。只有 pasteGuard 判定需要确认时才会拦下来 —— 拦截本身必须
 * 便宜，因为它挂在每一次 Ctrl+V 上。
 *
 * 设置用 getState() 现取而非闭包捕获：快捷键处理器注册在 init effect 里
 * （只依赖 sessionId），捕获的 settings 会一直是首次渲染那份，用户改了
 * 「多行确认」开关后不重启终端就永远不生效。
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
      const { terminal, dangerPatterns } = useSettingsStore.getState().settings
      const analysis = analyzePaste(raw, dangerPatterns, terminal.confirmMultilinePaste !== false)
      if (!analysis.shouldConfirm) {
        /*
         * 这里刻意只写本地 xterm，不自己再广播一遍：term.paste() 会触发
         * onData，而那条路已经统一走 sendTerminalInput —— 同步开启时自然
         * 跟着广播。在这里补一次广播等于每个字符发两遍。
         */
        const entry = terminalRegistry.get(sessionId)
        entry?.term.paste(raw)
        entry?.term.focus()
        return
      }
      setPasteRequest({ text: raw, analysis })
    },
    [sessionId]
  )

  return { pasteRequest, setPasteRequest, requestPaste }
}
