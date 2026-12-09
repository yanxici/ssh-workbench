/**
 * 会话文件树的纯辅助：路径链推导、shell 转义、终端安全校验、拍平行模型与过滤。
 * 不依赖 React，SessionFileTree 与其子模块共用。
 */

import type { RemoteFile } from '@shared/types'

/** 由 home 路径推导需要自动展开的目录链：/home/share → ['/home', '/home/share'] */
export function expandChain(home: string): string[] {
  const parts = home.split('/').filter(Boolean)
  const chain: string[] = []
  let current = ''
  for (const p of parts) {
    current = `${current}/${p}`
    chain.push(current)
  }
  return chain
}

/** 单引号转义，供 shell 安全使用：a'b → 'a'\''b' */
export function shellQuote(p: string): string {
  return `'${p.replace(/'/g, `'\\''`)}'`
}

/**
 * 路径含控制字符（如 ^C、回车、ESC）时不能发给终端：
 * 这些字符会先被终端行规程 / readline 解释，单引号挡不住，恶意文件名可借此执行命令
 */
export function isUnsafeForTerminal(p: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x1f\x7f]/.test(p)
}

/** 虚拟列表的行高估值（实际由 measureElement 实测，估值只影响首帧滚动条长度） */
export const ROW_EST = 24
/** 列表上下留白：原来是滚动容器的 py-1，交给虚拟器算 scrollToIndex 才不会差 4px */
export const LIST_PAD = 4

/**
 * 拍平后的行：文件/目录 | 未加载占位 | 读取失败 | 后台同步提示 | 过滤无匹配
 * 非 file 行不可聚焦，方向键导航会跳过它们。
 */
export type FlatRow =
  | { kind: 'file'; file: RemoteFile; depth: number }
  | { kind: 'loading'; dir: string; depth: number }
  | { kind: 'error'; dir: string; depth: number; message: string }
  | { kind: 'syncing'; dir: string; depth: number }
  | { kind: 'noMatch' }

/** 虚拟行 key：占位/失败/同步行与目录行同 path，必须区分（\0 不可能出现在路径里） */
export function rowKey(row: FlatRow): string {
  switch (row.kind) {
    case 'file':
      return row.file.path
    case 'noMatch':
      return '\u0000noMatch'
    default:
      return `${row.dir}\u0000${row.kind}`
  }
}

/**
 * 虚拟化会卸载视口外的行。焦点行被滚出去卸载后 DOM 焦点会掉回 body，
 * 方向键/Enter/Delete 全部失效；而且行内挂着右键菜单与重命名/删除确认框，
 * 卸载会把打开的对话框一起带走。所以焦点行无论在不在视口都额外渲染。
 */
export function keepFocused(base: number[], idx: number): number[] {
  if (idx < 0 || base.includes(idx)) return base
  return [...base, idx].sort((a, b) => a - b)
}

/** 按名字过滤；已展开的目录即使名字不匹配也保留，否则它下面已加载的匹配项会一起消失 */
export function filterFiles(
  files: RemoteFile[],
  needle: string,
  openDirs: Set<string>
): RemoteFile[] {
  if (!needle) return files
  return files.filter(
    (f) =>
      f.name.toLowerCase().includes(needle) || (f.type === 'directory' && openDirs.has(f.path))
  )
}

/** 把「根 + 已展开层级」递归拍平成一维行数组，同时统计根层过滤后的可见数 */
export function flattenTree(
  dirFiles: Map<string, RemoteFile[]>,
  dirErrors: Map<string, string>,
  syncingDirs: Set<string>,
  openDirs: Set<string>,
  filterNeedle: string
): { rows: FlatRow[]; rootCount: number } {
  const out: FlatRow[] = []
  let rootShown = 0
  const walk = (dir: string, depth: number): void => {
    const files = dirFiles.get(dir)
    if (!files) {
      const err = dirErrors.get(dir)
      if (err !== undefined) out.push({ kind: 'error', dir, depth, message: err })
      else out.push({ kind: 'loading', dir, depth })
      return
    }
    const shown = filterFiles(files, filterNeedle, openDirs)
    if (depth === 0) rootShown = shown.length
    for (const f of shown) {
      out.push({ kind: 'file', file: f, depth })
      if (f.type === 'directory' && openDirs.has(f.path)) walk(f.path, depth + 1)
    }
    if (syncingDirs.has(dir)) out.push({ kind: 'syncing', dir, depth })
  }
  walk('/', 0)
  if (filterNeedle && dirFiles.has('/') && rootShown === 0) out.push({ kind: 'noMatch' })
  return { rows: out, rootCount: rootShown }
}
