import { useEffect, useState } from 'react'
import { clearFlashTarget, takeFlashTarget, watchFlash } from '@/lib/taskNotify'
import { paneOwnerOf } from '@/lib/paneRegistry'
import { FLASH_MS } from './constants'

/**
 * 任务完成后在对应标签上闪一下，返回当前应闪烁的标签 id。
 *
 * 为什么不是「高亮直到用户看一眼」：那会变成一个需要手动消除的状态，
 * 而用户点通知回来时已经盯着那个标签了 —— 只需要一次提示性闪烁，
 * 而且它必须自己消失，否则这个标记会永远挂在那里失去意义。
 */
export function useTabFlash(): string | null {
  const [flashId, setFlashId] = useState<string | null>(null)
  useEffect(() => {
    let timer: number | null = null
    const sync = (): void => {
      const t = takeFlashTarget()
      if (!t) return
      clearFlashTarget()
      /*
       * 通知带的是**会话** id，标签条上渲染的是**标签**（pane owner）id。
       * 通知来自分屏副窗格时两者不同，直接存 sessionId 会一个标签也不闪 ——
       * 用户看到通知点过来，屏幕却毫无反应。
       */
      setFlashId(paneOwnerOf(t.sessionId))
      if (timer !== null) window.clearTimeout(timer)
      timer = window.setTimeout(() => {
        setFlashId(null)
        timer = null
      }, FLASH_MS)
    }
    const off = watchFlash(sync)
    // 挂载时先把遗留请求吃掉：通知点击可能发生在组件挂载之前
    sync()
    return () => {
      off()
      if (timer !== null) window.clearTimeout(timer)
    }
  }, [])
  return flashId
}
