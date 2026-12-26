import type { Command, ConnKind } from '@shared/types'

/** 当前活跃终端会话的上下文快照，用于命令墙与命令中心的自动置顶匹配 */
export interface SessionContext {
  kind: ConnKind
  /** 归一化前的组合标签（包含名称、主机、目标、分组与标签） */
  label: string
}

export interface SessionContextSource {
  kind?: ConnKind
  connectionName?: string
  title?: string
  host?: string
  target?: string
}

export interface ConnectionContextSource {
  name?: string
  host?: string
  group?: string
  tags?: string[]
}

/** 从当前活跃会话及其连接元信息构建匹配上下文；无活跃会话时返回 null */
export function buildSessionContext(
  session: SessionContextSource | null | undefined,
  connection?: ConnectionContextSource | null
): SessionContext | null {
  if (!session) return null
  const kind: ConnKind = session.kind ?? 'ssh'
  const parts = [
    session.connectionName,
    session.title,
    session.host,
    session.target,
    connection?.name,
    connection?.host,
    connection?.group,
    ...(connection?.tags ?? [])
  ]
    .map((part) => part?.trim())
    .filter((part): part is string => Boolean(part))
  return { kind, label: parts.join(' ') }
}

/**
 * 判断命令的 `contextMatch` 是否命中当前活跃会话。
 *
 * 规则与新版 `SnippetEntry::matches_context` 保持一致：
 * - `contextMatch` 支持逗号/分号/竖线/空白分隔多关键词（任一命中即匹配）；
 * - `serial` / `com` / `uart` 匹配串口会话；
 * - `ssh` 匹配非空标签的 SSH 会话；
 * - `local` / `shell` 匹配本地终端会话；
 * - 其余关键词按不区分大小写子串匹配会话主机名/名称/分组/标签。
 */
export function matchesCommandContext(
  command: Pick<Command, 'contextMatch'>,
  ctx: SessionContext | null | undefined
): boolean {
  if (!ctx) return false
  const raw = command.contextMatch?.trim()
  if (!raw) return false
  const lowerLabel = ctx.label.toLowerCase()
  const tokens = raw
    .split(/[,;|\uFF0C\uFF1B\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean)

  return tokens.some((token) => {
    if (token === 'serial' || token === 'com' || token === 'uart') return ctx.kind === 'serial'
    if (token === 'ssh') return ctx.kind === 'ssh' && lowerLabel.length > 0
    if (token === 'local' || token === 'shell') return ctx.kind === 'local'
    return lowerLabel.includes(token)
  })
}

export interface ContextPrioritizedGroup<TItem> {
  group: string
  items: TItem[]
  /** 该分组内至少有一条命令命中当前活跃会话上下文 */
  contextMatched: boolean
}

/**
 * 按当前会话上下文对分组和组内命令做稳定置顶：
 * - 无活跃会话或无任何命中时，原样保持手动分组顺序与组内顺序；
 * - 有命中的分组整体上浮到顶部，组内命中的命令排在未命中命令之前（各自保持相对顺序）。
 */
export function prioritizeGroupsByContext<TItem>(
  groups: ReadonlyArray<{ group: string; items: TItem[] }>,
  getCommand: (item: TItem) => Pick<Command, 'contextMatch'>,
  ctx: SessionContext | null | undefined
): Array<ContextPrioritizedGroup<TItem>> {
  if (!ctx) {
    return groups.map((g) => ({ group: g.group, items: g.items, contextMatched: false }))
  }
  const matchedGroups: Array<ContextPrioritizedGroup<TItem>> = []
  const otherGroups: Array<ContextPrioritizedGroup<TItem>> = []
  for (const g of groups) {
    const matchedItems: TItem[] = []
    const restItems: TItem[] = []
    for (const item of g.items) {
      if (matchesCommandContext(getCommand(item), ctx)) matchedItems.push(item)
      else restItems.push(item)
    }
    if (matchedItems.length > 0) {
      matchedGroups.push({
        group: g.group,
        items: [...matchedItems, ...restItems],
        contextMatched: true
      })
    } else {
      otherGroups.push({
        group: g.group,
        items: g.items,
        contextMatched: false
      })
    }
  }
  return [...matchedGroups, ...otherGroups]
}
