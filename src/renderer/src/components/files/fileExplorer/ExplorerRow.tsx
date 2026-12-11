import type * as React from 'react'
import { ChevronRight, File as FileIcon, Folder, Loader2 } from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import { cn, formatBytes, remoteDirname } from '@/lib/utils'
import { useI18n } from '@/i18n'
import type { MutRef, TreeNode } from './explorerHelpers'

/** 行渲染所需的共享上下文：由 FileExplorer 每次渲染组装一份，所有行共用 */
export interface ExplorerRowCtx {
  listRows: TreeNode[]
  measureElement: (el: Element | null) => void
  rowEls: MutRef<Map<string, HTMLElement>>
  focusKeyRef: MutRef<string | null>
  pendingFocusRef: MutRef<string | null>
  moveFocus: (fromIdx: number, delta: 1 | -1) => void
  focusRowAt: (idx: number) => void
  toggleDir: (path: string) => void
  goto: (dir: string) => void
  setSelected: (path: string | null) => void
  openFile: (path: string) => void
  requestDelete: (file: RemoteFile) => void
  openRowMenu: (e: React.MouseEvent, file: RemoteFile) => void
}

const ABS = { position: 'absolute' as const, top: 0, left: 0, width: '100%' }

/** 展开失败的行：不渲染成可操作的条目，避免用户对着点却没反应 */
export function ExplorerErrorRow({
  index,
  start,
  depth,
  error,
  measureElement
}: {
  index: number
  start: number
  depth: number
  error: string
  measureElement: (el: Element | null) => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      data-index={index}
      ref={measureElement}
      className="flex h-6 items-center gap-1 pr-2 text-2xs text-danger"
      style={{ ...ABS, transform: `translateY(${start}px)`, paddingLeft: 6 + depth * 12 }}
      title={error}
    >
      <span className="min-w-0 flex-1 truncate">{t('files.ui.readRowFailed', { error })}</span>
    </div>
  )
}

export function ExplorerRow({
  row,
  rowId,
  index,
  start,
  isOpen,
  isSel,
  isPending,
  rowLocked,
  ctx
}: {
  row: TreeNode
  /** 虚拟行 key（rowKey）：焦点与挂载登记都按它找行 */
  rowId: string
  index: number
  start: number
  isOpen: boolean
  isSel: boolean
  /** 展开中：目录已展开但数据还没回来（批量补齐在途） */
  isPending: boolean
  /** 正在打开编辑器 / 删除改名在途：行级锁，防止重复操作 */
  rowLocked: boolean
  ctx: ExplorerRowCtx
}): React.JSX.Element {
  const { file, depth } = row
  const isDir = file.type === 'directory'
  const { listRows } = ctx

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (e.target !== e.currentTarget || e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      ctx.moveFocus(index, 1)
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      ctx.moveFocus(index, -1)
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      const first = listRows.findIndex((r) => !r.error)
      if (first >= 0) ctx.focusRowAt(first)
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      for (let i = listRows.length - 1; i >= 0; i -= 1) {
        if (!listRows[i].error) {
          ctx.focusRowAt(i)
          break
        }
      }
      return
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault()
      if (isDir && !isOpen) {
        if (!rowLocked) ctx.toggleDir(file.path)
      } else if (isDir && isOpen) {
        ctx.moveFocus(index, 1)
      }
      return
    }
    if (e.key === 'ArrowLeft') {
      e.preventDefault()
      if (isDir && isOpen) {
        if (!rowLocked) ctx.toggleDir(file.path)
      } else {
        const parent = remoteDirname(file.path)
        const pIdx = listRows.findIndex((r) => !r.error && r.file.path === parent)
        if (pIdx >= 0) ctx.focusRowAt(pIdx)
      }
      return
    }
    if (rowLocked) return
    /*
     * Enter：目录则展开/收起，文件则打开编辑器。
     * Delete：走现有确认框（不直接删，远端删除不可撤销）。
     * 先选中再执行，保证「操作的是焦点这一行」。
     */
    if (e.key === 'Enter') {
      e.preventDefault()
      ctx.setSelected(file.path)
      if (isDir) ctx.toggleDir(file.path)
      else ctx.openFile(file.path)
    } else if (e.key === 'Delete') {
      e.preventDefault()
      ctx.setSelected(file.path)
      ctx.requestDelete(file)
    }
  }

  return (
    <div
      data-index={index}
      data-file-path={file.path}
      ref={(el) => {
        ctx.measureElement(el)
        if (el) {
          ctx.rowEls.current.set(rowId, el)
          // 键盘导航的目标行刚被虚拟器挂上：此刻补 focus
          if (ctx.pendingFocusRef.current === rowId) {
            ctx.pendingFocusRef.current = null
            el.focus()
          }
        } else {
          ctx.rowEls.current.delete(rowId)
        }
      }}
      onFocus={() => {
        ctx.focusKeyRef.current = rowId
      }}
      /*
       * 键盘可达性。
       * 行原本是无 tabIndex 的 div，Tab 键永远落不到它上面 ——
       * §5.5 的 focus-visible 约束在文件树上等于摆设，
       * 而连接列表的行是有 tabIndex + Enter/Delete 的，两处不一致。
       * tabIndex={0} 让行进入 Tab 序列，Enter 展开/打开、Delete 删除，
       * 与连接列表保持同一套手感。
       */
      tabIndex={0}
      className={cn(
        'file-row-cv group flex h-6 cursor-default items-center gap-1 pr-2 text-xs transition-colors duration-fast',
        'focus-visible:bg-hover focus-visible:outline-hidden',
        isSel ? 'bg-select text-ink' : 'text-ink-2 hover:bg-hover',
        rowLocked && 'opacity-60'
      )}
      style={{ ...ABS, transform: `translateY(${start}px)`, paddingLeft: 6 + depth * 12 }}
      onClick={() => ctx.setSelected(file.path)}
      onKeyDown={onKeyDown}
      onContextMenu={(e) => {
        if (rowLocked) {
          e.preventDefault()
          return
        }
        // 先选中再开菜单：菜单项读的是同一个 target，避免右键后视觉选中不跟手
        ctx.setSelected(file.path)
        ctx.openRowMenu(e, file)
      }}
      onDoubleClick={() => {
        if (rowLocked) return
        if (isDir) {
          /*
           * 双击 = 进入该目录，而进入目录会清空 openDirs（见 goto）。
           * 旧写法先 setCurrentDir 再 toggleDir：toggle 把路径塞进 openDirs
           * 之后立刻被 goto/重拉的清空逻辑覆盖不掉，结果回到父级时
           * 那个目录还固执地保持着展开态。这里只做导航，不碰展开集合。
           */
          ctx.goto(file.path)
        } else {
          ctx.openFile(file.path)
        }
      }}
      title={`${file.path}${isDir ? '' : ` · ${formatBytes(file.size)}`}`}
    >
      {isPending ? (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          <Loader2 size={10} className="animate-spin text-ink-3" />
        </span>
      ) : isDir ? (
        <button
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm text-ink-3 hover:text-ink"
          disabled={rowLocked}
          onClick={(e) => {
            e.stopPropagation()
            ctx.toggleDir(file.path)
          }}
        >
          <ChevronRight
            size={11}
            className={cn('transition-transform duration-fast', isOpen && 'rotate-90')}
          />
        </button>
      ) : (
        <span className="h-4 w-4 shrink-0" />
      )}

      {rowLocked ? (
        <Loader2 size={13} className="shrink-0 animate-spin text-ink-3" />
      ) : isDir ? (
        <Folder size={13} className={cn('shrink-0', isSel ? 'text-accent' : 'text-ink-3')} />
      ) : (
        <FileIcon size={13} className="shrink-0 text-ink-3" />
      )}

      <span className="min-w-0 flex-1 truncate">{file.name}</span>
    </div>
  )
}
