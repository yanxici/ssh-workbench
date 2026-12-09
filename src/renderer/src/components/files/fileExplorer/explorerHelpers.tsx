import type * as React from 'react'
import { FileText, Folder, HardDrive, Home } from 'lucide-react'
import type { RemoteFile } from '@shared/types'
import type { I18nKey } from '@/i18n'
import { remoteDirname } from '@/lib/utils'

/*
 * 侧栏文件面板（FileExplorer）的常量、行模型与纯辅助函数。
 * 不含状态，供各子 hook / 子组件共用。
 */

/*
 * 结构化 setState / ref 类型：React 18 与 React 19 的 @types/react 都满足，
 * 子 hook 之间传递时不绑定任一版本。
 */
export type SetState<T> = (value: T | ((prev: T) => T)) => void
export interface MutRef<T> {
  current: T
}

/**
 * 空闲预取的目录上限。
 *
 * 取 6 是因为典型目录里用户下一步最可能点的是前几个子目录（列表已按
 * 目录优先+名称排序，用户视线也落在上半屏）。再多就是拿链路带宽赌命中率：
 * 每条预取在慢链路上都要占一个 SFTP 通道槽位，反而拖慢用户真正点开的那一个。
 */
export const PREFETCH_DIRS = 6

/**
 * 虚拟列表的行高估值。行本身是 h-6（24px），标准密度下 CSS 把它拉到 28px；
 * 实际高度由 measureElement 实测，估值只影响首帧滚动条长度。
 */
export const ROW_EST = 24
/** 列表上下留白：原来是滚动容器的 py-1，虚拟化后交给虚拟器计算，scrollToIndex 才不会差 4px */
export const LIST_PAD = 4

export interface TreeNode {
  file: RemoteFile
  depth: number
  /** 展开失败时在该目录下显示的一行提示（file 是占位，不可点） */
  error?: string
}

/** 虚拟行 key：展开失败的占位行与目录行同 path，必须区分 */
export function rowKey(row: TreeNode): string {
  return row.error ? `${row.file.path}\u0000err` : row.file.path
}

/**
 * 虚拟化会卸载视口外的行。若焦点行被滚出去卸载，DOM 焦点会掉回 body，
 * 之后的方向键/Enter/Delete 全部失效。所以焦点行无论在不在视口都额外渲染。
 */
export function keepFocused(base: number[], idx: number | undefined): number[] {
  if (idx === undefined || base.includes(idx)) return base
  return [...base, idx].sort((a, b) => a - b)
}

export const WORKSPACE_SPOTS: Array<{
  labelKey: I18nKey
  get: (home: string) => string
  icon: React.JSX.Element
}> = [
  { labelKey: 'files.ui.spot.home', get: (h) => h || '/', icon: <Home size={13} /> },
  { labelKey: 'files.ui.spot.root', get: () => '/', icon: <HardDrive size={13} /> },
  { labelKey: 'files.ui.spot.tmp', get: () => '/tmp', icon: <Folder size={13} /> },
  { labelKey: 'files.ui.spot.varLog', get: () => '/var/log', icon: <FileText size={13} /> },
  { labelKey: 'files.ui.spot.etc', get: () => '/etc', icon: <Folder size={13} /> }
]

/** 扁平行：从 roots 起，按 openDirs 递归拼装（纯内存，不发请求） */
export function buildRows(
  roots: { dir: string; files: RemoteFile[] },
  subDirs: Map<string, RemoteFile[]>,
  openDirs: Set<string>,
  dirErrors: Map<string, string>
): TreeNode[] {
  const out: TreeNode[] = []
  const seen = new Set<string>()
  const walk = (dir: string, depth: number, files: RemoteFile[]): void => {
    if (seen.has(dir)) return
    seen.add(dir)
    // 目录在前、文件在后，各自按名称排序（与 VS Code 一致）
    const sorted = [...files].sort((a, b) => {
      if (a.type !== b.type) return a.type === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name, 'en')
    })
    for (const f of sorted) {
      out.push({ file: f, depth })
      if (f.type === 'directory' && openDirs.has(f.path)) {
        const failed = dirErrors.get(f.path)
        if (failed) out.push({ file: f, depth: depth + 1, error: failed })
        else {
          const kids = subDirs.get(f.path)
          if (kids) walk(f.path, depth + 1, kids)
        }
      }
    }
  }
  walk(roots.dir, 0, roots.files)
  return out
}

/** 面包屑：把路径拆成可点的段 */
export function buildCrumbs(currentDir: string): Array<{ label: string; path: string }> {
  const p = currentDir || '/'
  const parts = p.split('/').filter(Boolean)
  const out: Array<{ label: string; path: string }> = [{ label: '/', path: '/' }]
  let acc = ''
  for (const part of parts) {
    acc = `${acc}/${part}`
    out.push({ label: part, path: acc })
  }
  return out
}

/** 右键目标对应的「落点目录」：文件行落到它自己的父目录，空白处落到 currentDir */
export function targetDir(target: RemoteFile | null, currentDir: string): string {
  return target
    ? target.type === 'directory'
      ? target.path
      : remoteDirname(target.path)
    : currentDir
}
