/**
 * 文件列表的纯逻辑（单一来源）：名字过滤、目录优先排序、多选切换。
 *
 * 侧栏 FileExplorer 与双栏 RemotePane / LocalPane 以前各写一份，口径悄悄漂移过
 * （比如有的地方过滤前不 trim，输入一个空格就把整列表滤空）。收敛到这里后
 * 两套界面只负责渲染，判定规则只有一处。不依赖 React / store。
 */

import type { RemoteFile } from '@shared/types'

/** 过滤词归一：去首尾空白并转小写；空串表示「不过滤」 */
export function fileFilterNeedle(raw: string): string {
  return raw.trim().toLowerCase()
}

/** 按名字子串过滤（大小写不敏感）；没有过滤词时原样返回同一个数组，便于 useMemo 保持引用 */
export function filterByName<T>(items: T[], raw: string, nameOf: (item: T) => string): T[] {
  const needle = fileFilterNeedle(raw)
  if (!needle) return items
  return items.filter((item) => nameOf(item).toLowerCase().includes(needle))
}

/** 目录在前、文件在后，各自按名称排序（与 VS Code 一致；固定 'en' 保证跨系统语言顺序稳定） */
export function compareDirFirst(a: RemoteFile, b: RemoteFile): number {
  if (a.type !== b.type) {
    if (a.type === 'directory') return -1
    if (b.type === 'directory') return 1
  }
  return a.name.localeCompare(b.name, 'en')
}

/** 单击行的选中结果：Ctrl/Cmd 为切换该项，否则单选 */
export function nextSelection(sel: string[], path: string, additive: boolean): string[] {
  if (!additive) return [path]
  return sel.includes(path) ? sel.filter((p) => p !== path) : [...sel, path]
}
