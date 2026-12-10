import type * as React from 'react'
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import {
  ArrowUp,
  FileText,
  Folder,
  FolderPlus,
  Loader2,
  Pencil,
  RefreshCw,
  Trash2,
  Upload
} from 'lucide-react'
import type { LocalFile } from '@shared/types'
import { useSftpStore } from '@/stores/sftpStore'
import { call } from '@/lib/ipc'
import { cn, formatBytes, formatTime, localDirname } from '@/lib/utils'
import {
  ConfirmDialog,
  ContextMenu,
  PromptDialog,
  useContextMenu,
  type MenuEntry
} from '@/components/ui'
import { isImeComposing } from '@/lib/ime'
import { useTokenFlag } from '@/lib/useTokenFlag'
import { useI18n } from '@/i18n'
import { useVirtualizer } from '@tanstack/react-virtual'

/** 文件管理器左栏：本地文件系统（上传来源 / 下载目标） */
export function LocalPane(): React.JSX.Element {
  const { t } = useI18n()
  const dir = useSftpStore((s) => s.localDir)
  /** 本面板所属会话：上传/下载执行链路要求显式传入（不再依赖 store.sessionId） */
  const sessionId = useSftpStore((s) => s.sessionId)
  const files = useSftpStore((s) => s.localFiles)
  const loading = useSftpStore((s) => s.localLoading)
  const sel = useSftpStore((s) => s.localSel)
  const setSel = useSftpStore((s) => s.setLocalSel)
  const nav = useSftpStore((s) => s.navLocal)
  const refresh = useSftpStore((s) => s.refreshLocal)
  const requestUpload = useSftpStore((s) => s.requestUpload)
  const downloadPaths = useSftpStore((s) => s.downloadPaths)
  const mkdir = useSftpStore((s) => s.mkdirLocal)
  const rename = useSftpStore((s) => s.renameLocal)
  const remove = useSftpStore((s) => s.removeLocal)

  const [pathInput, setPathInput] = useState(dir)
  const [drives, setDrives] = useState<string[]>([])
  const [dialog, setDialog] = useState<{ kind: 'mkdir' | 'rename'; target?: string } | null>(null)
  const [pendingDelete, setPendingDelete] = useState<LocalFile | null>(null)
  const { menu, openMenu, closeMenu } = useContextMenu<string>()

  useEffect(() => setPathInput(dir), [dir])

  useEffect(() => {
    void call(window.api.local.drives(), { silent: true }).then((d) => setDrives(d ?? []))
  }, [])

  /* 选中集合 Set 化：与 RemotePane 同理，原来的每行 includes 是 O(n²) */
  const selSet = useMemo(() => new Set(sel), [sel])

  /*
   * 虚拟滚动（阶段 3）：与 RemotePane 同一口径。原来截断到 300 项，
   * 本地目录动辄几千个文件（node_modules、构建产物），截断后用户找不到目标。
   * 选中语义仍基于 files 全量。
   */
  /* 设计 token 灰度（阶段 1）：行高 24px */
  const tokensOn = useTokenFlag('sftp')
  const ROW_H = tokensOn ? 24 : 22
  const scrollRef = useRef<HTMLDivElement>(null)
  const vrow = useVirtualizer({
    count: files.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 8
  })

  const clickRow = (path: string, e: MouseEvent): void => {
    if (e.ctrlKey || e.metaKey) {
      setSel(selSet.has(path) ? sel.filter((p) => p !== path) : [...sel, path])
    } else {
      setSel([path])
    }
  }

  const menuItems = (path: string): MenuEntry[] => {
    const targets = selSet.has(path) ? sel : [path]
    return [
      {
        label: t('files.ui.local.uploadMenu'),
        icon: <Upload size={12} />,
        onClick: () => void requestUpload(sessionId, targets)
      },
      {
        label: t('files.ui.rename'),
        icon: <Pencil size={12} />,
        disabled: targets.length !== 1,
        onClick: () => setDialog({ kind: 'rename', target: path })
      },
      {
        label: t('files.ui.delete'),
        icon: <Trash2 size={12} />,
        danger: true,
        separatorBefore: true,
        onClick: () => {
          const f = files.find((x) => x.path === path)
          if (f) setPendingDelete(f)
        }
      }
    ]
  }

  const currentDrive = drives.find((d) => dir.toLowerCase().startsWith(d.toLowerCase()))

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-1 border-b border-edge-soft px-2 py-1.5">
        <span className="shrink-0 text-2xs font-semibold text-ink-2">{t('files.ui.local.title')}</span>
        {drives.length > 1 && (
          <select
            className="input h-6 w-[68px] shrink-0 px-1 text-2xs"
            value={currentDrive ?? ''}
            onChange={(e) => {
              if (e.target.value) void nav(e.target.value)
            }}
          >
            {drives.map((d) => (
              <option key={d} value={d}>
                {d.replace(/\\$/, '')}
              </option>
            ))}
          </select>
        )}
        <button
          className="btn-icon h-6 w-6 shrink-0"
          title={t('files.ui.parentDir')}
          onClick={() => void nav(localDirname(dir))}
        >
          <ArrowUp size={13} />
        </button>
        <input
          className="input h-6 min-w-0 flex-1 font-mono text-2xs"
          value={pathInput}
          onChange={(e) => setPathInput(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return
            if (e.key === 'Enter') void nav(pathInput.trim())
          }}
          title={dir}
        />
        <button
          className="btn-icon h-6 w-6 shrink-0"
          title={t('files.ui.newFolder')}
          onClick={() => setDialog({ kind: 'mkdir' })}
        >
          <FolderPlus size={13} />
        </button>
        <button
          className="btn-icon h-6 w-6 shrink-0"
          title={t('files.ui.refresh')}
          onClick={() => void refresh()}
        >
          <RefreshCw size={13} className={cn(loading && 'animate-spin')} />
        </button>
      </div>

      {/*
       * 列表（同时是下载落点）
       */}
      <div
        ref={scrollRef}
        className="scroll-thin min-h-0 flex-1 overflow-y-auto p-1"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('application/x-remote-paths')) e.preventDefault()
        }}
        onDrop={(e) => {
          const raw = e.dataTransfer.getData('application/x-remote-paths')
          if (!raw) return
          e.preventDefault()
          try {
            void downloadPaths(sessionId, JSON.parse(raw) as string[])
          } catch {
            /* 无效拖拽数据 */
          }
        }}
      >
        {loading && files.length === 0 && (
          <div className="flex items-center justify-center gap-2 py-8 text-2xs text-ink-3">
            <Loader2 size={13} className="animate-spin" /> {t('files.ui.reading')}
          </div>
        )}
        {/*
         * 虚拟滚动：只渲染视口内的行
         */}
        <div style={{ height: vrow.getTotalSize(), position: 'relative', width: '100%' }}>
          {vrow.getVirtualItems().map((vi) => {
            const f = files[vi.index]
            if (!f) return null
            return (
              <div
                key={f.path}
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: vi.size,
                  transform: `translateY(${vi.start}px)`
                }}
              >
                <div
                  key={f.path}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData(
                      'application/x-local-paths',
                      JSON.stringify(selSet.has(f.path) ? sel : [f.path])
                    )
                    e.dataTransfer.effectAllowed = 'copy'
                  }}
                  onClick={(e) => clickRow(f.path, e)}
                  onDoubleClick={() => {
                    if (f.isDir) void nav(f.path)
                  }}
                  onContextMenu={(e) => openMenu(e, f.path)}
                  className={cn(
                    'flex h-full cursor-default items-center gap-2 rounded-sm px-2 text-xs',
                    selSet.has(f.path)
                      ? 'bg-accent/15 text-ink'
                      : 'text-ink-2 hover:bg-hover/60'
                  )}
                  title={f.path}
                >
                  {f.isDir ? (
                    <Folder size={13} className="shrink-0 text-accent/80" />
                  ) : (
                    <FileText size={13} className="shrink-0 text-ink-3" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{f.name}</span>
                  <span className="w-16 shrink-0 text-right font-mono text-2xs text-ink-3">
                    {f.isDir ? '—' : formatBytes(f.size)}
                  </span>
                  <span className="w-[104px] shrink-0 text-right font-mono text-2xs text-ink-3">
                    {formatTime(f.mtime)}
                  </span>
                </div>
              </div>
            )
          })}
        </div>
      </div>

      {menu && <ContextMenu x={menu.x} y={menu.y} items={menuItems(menu.target)} onClose={closeMenu} />}

      <PromptDialog
        open={dialog !== null}
        title={dialog?.kind === 'rename' ? t('files.ui.rename') : t('files.ui.newFolder')}
        label={dialog?.kind === 'rename' ? t('files.ui.newName') : t('files.ui.folderName')}
        defaultValue={dialog?.kind === 'rename' ? (dialog.target?.split(/[\\/]/).pop() ?? '') : ''}
        onCancel={() => setDialog(null)}
        onConfirm={(value) => {
          const d = dialog
          setDialog(null)
          if (!d) return
          if (d.kind === 'mkdir') void mkdir(value)
          else if (d.target) void rename(d.target, value)
        }}
      />

      <ConfirmDialog
        open={pendingDelete !== null}
        title={t('files.ui.deleteLocal.title')}
        danger
        confirmText={t('files.ui.delete')}
        message={
          <>
            {t('files.ui.deleteLocal.prefix')}
            {pendingDelete?.isDir
              ? t('files.ui.deleteLocal.kindDir')
              : t('files.ui.deleteLocal.kindFile')}
            <span className="font-medium text-ink">「{pendingDelete?.name}」</span>
            {t('files.ui.deleteRemote.suffix')}
            <div className="mt-2 selectable break-all font-mono text-2xs text-ink-3">
              {pendingDelete?.path}
            </div>
            <div className="mt-1 text-2xs text-danger">{t('files.ui.deleteLocal.warn')}</div>
          </>
        }
        onCancel={() => setPendingDelete(null)}
        onConfirm={() => {
          const f = pendingDelete
          setPendingDelete(null)
          if (f) void remove(f.path)
        }}
      />
    </div>
  )
}