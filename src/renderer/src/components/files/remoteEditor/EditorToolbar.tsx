import type * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import {
  Check,
  Copy,
  CornerDownLeft,
  FileText,
  Replace,
  RefreshCw,
  Search,
  WrapText,
  X
} from 'lucide-react'
import type { TextEncoding } from '@shared/types'
import { useI18n } from '@/i18n'
import { call } from '@/lib/ipc'

/** 顶部工具栏：路径、复制路径、编码徽标与换行/跳转/查找/替换/重载/关闭按钮 */
export function EditorToolbar({
  path,
  isLarge,
  encoding,
  wordWrap,
  gotoOpen,
  findOpen,
  replaceOpen,
  onToggleWordWrap,
  onOpenGoto,
  onCloseGoto,
  onOpenFind,
  onCloseFind,
  onReload,
  onRequestClose
}: {
  path: string
  isLarge: boolean
  encoding: TextEncoding
  wordWrap: boolean
  gotoOpen: boolean
  findOpen: boolean
  replaceOpen: boolean
  onToggleWordWrap: () => void
  onOpenGoto: () => void
  onCloseGoto: () => void
  onOpenFind: (withReplace: boolean) => void
  onCloseFind: () => void
  onReload: () => void
  onRequestClose: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [pathCopied, setPathCopied] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  // 复制路径同样走 window.api.clip 桥；null 表示桥失败，不点亮「已复制」
  const handleCopyPath = (): void => {
    void call(window.api.clip.write(path), { silent: true }).then((res) => {
      if (res === null) return
      setPathCopied(true)
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = setTimeout(() => setPathCopied(false), 1800)
    })
  }

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current)
    }
  }, [])

  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-edge bg-panel px-3">
      <FileText size={13} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate font-mono text-2xs text-ink" title={path}>
        {path}
      </span>
      <button
        type="button"
        data-editor-copy-path=""
        className="btn-icon h-6 w-6 shrink-0"
        title={pathCopied ? t('editor.pathCopied') : t('editor.copyPath')}
        onClick={handleCopyPath}
      >
        {pathCopied ? <Check size={12} className="text-success" /> : <Copy size={12} />}
      </button>
      {isLarge && (
        <span className="shrink-0 rounded border border-edge bg-app px-1.5 py-0.5 text-3xs text-ink-3">
          {t('editor.largeFile')}
        </span>
      )}
      <span
        className="shrink-0 rounded border border-edge bg-app px-1.5 py-0.5 font-mono text-3xs uppercase text-ink-3"
        title={t('editor.encoding')}
      >
        {encoding}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        <button
          type="button"
          data-editor-wrap-toggle=""
          className={`btn-icon h-6 w-6 ${wordWrap ? 'bg-active text-accent' : ''}`}
          title={t('editor.wordWrap')}
          onClick={onToggleWordWrap}
        >
          <WrapText size={13} />
        </button>
        <button
          type="button"
          data-editor-goto-toggle=""
          className={`btn-icon h-6 w-6 ${gotoOpen ? 'bg-active text-ink' : ''}`}
          title={t('editor.gotoLineTitle')}
          onClick={() => (gotoOpen ? onCloseGoto() : onOpenGoto())}
        >
          <CornerDownLeft size={13} />
        </button>
        <button
          type="button"
          className={`btn-icon h-6 w-6 ${findOpen ? 'bg-active text-ink' : ''}`}
          title={`${t('editor.find')} (Ctrl+F)`}
          onClick={() => (findOpen ? onCloseFind() : onOpenFind(false))}
        >
          <Search size={13} />
        </button>
        <button
          type="button"
          className={`btn-icon h-6 w-6 ${findOpen && replaceOpen ? 'bg-active text-ink' : ''}`}
          title={`${t('editor.replaceOne')} (Ctrl+H)`}
          onClick={() => onOpenFind(true)}
        >
          <Replace size={13} />
        </button>
        <button
          type="button"
          className="btn-icon h-6 w-6"
          title={t('editor.reload')}
          onClick={onReload}
        >
          <RefreshCw size={13} />
        </button>
        <button
          type="button"
          className="btn-icon h-6 w-6"
          title={t('editor.close')}
          onClick={onRequestClose}
        >
          <X size={13} />
        </button>
      </div>
    </div>
  )
}
