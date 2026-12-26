// 命令墙扩展词典分片（上下文匹配徽章 / 多步宏编辑器等），由 commands.ts 合并重导出
export const zhCommandsExtra = {
  'cmd.context.badge': '匹配',
  'cmd.context.groupTitle': '匹配当前活跃会话，已自动置顶',
  'cmd.editor.contextMatchLabel': '上下文匹配',
  'cmd.editor.contextMatchHint':
    '逗号分隔（如 serial, ssh, nano, 生产）；命中当前会话时自动置顶并显示「匹配」徽章',
  'cmd.editor.contextMatchPlaceholder': 'serial, ssh, 主机名或分组关键字（可选）'
} as const

export const enCommandsExtra: Record<keyof typeof zhCommandsExtra, string> = {
  'cmd.context.badge': 'Match',
  'cmd.context.groupTitle': 'Matches active session — pinned to top',
  'cmd.editor.contextMatchLabel': 'Context match',
  'cmd.editor.contextMatchHint':
    'Comma-separated (e.g. serial, ssh, nano, prod); floats to top with a Match badge on matching sessions',
  'cmd.editor.contextMatchPlaceholder': 'serial, ssh, host or group keywords (optional)'
}
