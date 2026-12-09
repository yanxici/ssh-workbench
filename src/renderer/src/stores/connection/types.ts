import type { Connection, ConnectionInput } from '@shared/types'

export interface ConnectionState {
  connections: Connection[]
  loaded: boolean
  keyword: string

  load: () => Promise<void>
  save: (input: ConnectionInput) => Promise<Connection | null>
  remove: (id: string) => Promise<boolean>
  /** 批量删除，返回实际删除条数 */
  removeMany: (ids: string[]) => Promise<number>
  /**
   * 批量改标签：一次 IPC + 一次落盘 + 一次重渲染。
   * 原来多选打标签是逐条 save()，500 条 = 500 次 IPC 与 500 次全量重渲染。
   */
  updateTags: (ids: string[], tags: string[], mode?: 'add' | 'remove' | 'replace') => Promise<number>
  setKeyword: (kw: string) => void
  /** 「只看这组」：限定只渲染某个分组，null = 不限制 */
  onlyGroup: string | null
  setOnlyGroup: (group: string | null) => void
  /** 设置分组色标（传 undefined 清除） */
  setGroupColor: (group: string, color: string | undefined) => Promise<void>
  /**
   * 折叠/展开一个分组。
   * currentlyCollapsed 必须传「界面当前的视觉状态」——超长分组是默认折叠但
   * collapsed[group] 仍是 undefined，若只按 !collapsed[group] 取反，
   * 第一次点击会把它设成「折叠」，看起来像点了没反应。
   */
  toggleGroup: (group: string, currentlyCollapsed?: boolean) => void

  /** 新建一个空分组（还不含连接），返回是否成功 */
  createGroup: (name: string) => Promise<boolean>
  /** 重命名分组：整组连接一次迁移 */
  /** @returns 是否真的改了名（false = 空名/重名/IPC 失败） */
  renameGroup: (oldName: string, newName: string) => Promise<boolean>
  /** 删除分组及其下全部连接，返回删除的连接数；null 表示失败 */
  deleteGroup: (group: string) => Promise<number | null>
  /** 批量把连接移到另一个分组（用于「移到分组」菜单） */
  moveToGroup: (ids: string[], group: string) => Promise<number>
  /** 设置分组显示顺序 */
  setGroupOrder: (order: string[]) => Promise<void>
}
