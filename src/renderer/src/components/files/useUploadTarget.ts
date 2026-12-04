import { useCallback, useEffect, useRef, useState } from 'react'
import { useSftpStore } from '@/stores/sftpStore'
import { normalizeRemoteDir, resolveUploadDir } from '@/lib/uploadDir'

/**
 * 「先确认目标目录，再弹系统文件对话框」这套状态机。
 *
 * 文件侧栏和会话文件树各写了一份完全相同的实现（4 个 useState + beginUpload +
 * doUpload + 对话框 props 绑定，约 50 行 × 2）。两边唯一的差别只有 hint 文案，
 * 所以抽成一个 hook，两边只调 `request(dir)` 并渲染 `dialogProps`。
 *
 * 真正的传输链路不在这里，在 sftpStore.uploadFileDialog（解析 / 弹框 / 提示 / 失效缓存）。
 */

export interface UploadTargetDialogProps {
  open: boolean
  sessionId: string
  defaultDir: string
  hint?: string
  busy?: boolean
  /** 正在异步解析默认目录：弹窗内部显示加载态 */
  resolvingDir?: boolean
  /** 确认后执行哪条链路：选本地文件 / 选本地文件夹 */
  kind?: 'file' | 'folder'
  onCancel: () => void
  /** force=true 表示整个目录强制重传，不跳过未变化的文件 */
  onConfirm: (dir: string, force: boolean) => void
}

export function useUploadTarget(
  sessionId: string | null,
  /** 上传任务入队后回调（各面板用来刷新自己的目录树） */
  onUploaded?: () => void
): {
  /** 打开对话框；preferred 为候选落点，hint 是给用户看的额外说明 */
  request: (preferred?: string | null, hint?: string, kind?: 'file' | 'folder') => Promise<void>
  /** 直接透传给 <UploadTargetDialog> */
  dialogProps: UploadTargetDialogProps
} {
  const [open, setOpen] = useState(false)
  const [defaultDir, setDefaultDir] = useState('')
  const [hint, setHint] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [resolvingDir, setResolvingDir] = useState(false)
  const [kind, setKind] = useState<'file' | 'folder'>('file')
  const uploadFileDialog = useSftpStore((s) => s.uploadFileDialog)
  const uploadFolder = useSftpStore((s) => s.uploadFolder)

  /*
   * 当前会话 id 的实时值。request() 里 await resolveUploadDir 会跨若干帧，
   * 期间用户可能已经切到另一台主机 —— 那个 dir 是拿旧 sessionId 解析的，
   * 直接 setOpen 就把 A 机的落点摆到 B 机面前了。
   */
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId
  /** 请求序号：同一会话内连续触发时，只让最后一次解析结果落地 */
  const requestSeqRef = useRef(0)
  /** 正在执行 confirm 的序号：防同一渲染帧内双击重复弹两个系统选择框 */
  const confirmingSeqRef = useRef<number | null>(null)

  // 换会话：对话框和 busy 都作废，否则新会话一进来就顶着一个旧落点的弹窗
  useEffect(() => {
    setOpen(false)
    setBusy(false)
    setResolvingDir(false)
    confirmingSeqRef.current = null
    requestSeqRef.current += 1
  }, [sessionId])

  const request = useCallback(
    async (preferred?: string | null, hintText?: string, nextKind: 'file' | 'folder' = 'file'): Promise<void> => {
      if (!sessionId) return
      const seq = requestSeqRef.current + 1
      requestSeqRef.current = seq
      /*
       * 先开弹窗再解析：弱网下 home() 可能要 0.5–2s，以前这段时间界面
       * 完全没有反应，用户以为按钮没点上。有上下文目录时直接落值，
       * 没有时才在弹窗里显示「正在确定默认目录…」。
       */
      const explicit = normalizeRemoteDir(preferred ?? undefined)
      setHint(hintText)
      setKind(nextKind)
      setDefaultDir(explicit)
      setResolvingDir(!explicit)
      setOpen(true)
      if (explicit) return
      try {
        // 上次用过的目录 → 远端 home；都拿不到就留空让用户自己填，
        // 绝不静默退化成远端根目录（历史上就是这么把文件传到 / 下的）
        const dir = await resolveUploadDir(sessionId, preferred ?? undefined)
        // 解析期间换了会话或又点了一次：这个落点已经过期，丢弃
        if (sessionRef.current !== sessionId || requestSeqRef.current !== seq) return
        setDefaultDir(dir)
      } finally {
        if (sessionRef.current === sessionId && requestSeqRef.current === seq) {
          setResolvingDir(false)
        }
      }
    },
    [sessionId]
  )

  const cancel = useCallback(() => {
    requestSeqRef.current += 1
    confirmingSeqRef.current = null
    setResolvingDir(false)
    setOpen(false)
  }, [])

  const confirm = useCallback(
    (dir: string, force = false): void => {
      if (!sessionId) return
      const target = normalizeRemoteDir(dir)
      if (!target) return
      const seq = requestSeqRef.current
      if (confirmingSeqRef.current === seq) return
      confirmingSeqRef.current = seq
      setBusy(true)
      const run =
        kind === 'folder'
          ? uploadFolder(sessionId, target, force)
          : uploadFileDialog(sessionId, target, force)
      void run
        .then((res) => {
          if (res) onUploaded?.()
        })
        .finally(() => {
          if (confirmingSeqRef.current === seq) confirmingSeqRef.current = null
          // 系统文件框打开期间若已切换会话或重新打开了新弹窗，旧请求收尾绝不能把新弹窗关掉
          if (sessionRef.current === sessionId && requestSeqRef.current === seq) {
            setBusy(false)
            setOpen(false)
          }
        })
    },
    [sessionId, kind, uploadFileDialog, uploadFolder, onUploaded]
  )

  return {
    request,
    dialogProps: {
      open,
      sessionId: sessionId ?? '',
      defaultDir,
      hint,
      busy,
      resolvingDir,
      kind,
      onCancel: cancel,
      onConfirm: confirm
    }
  }
}
