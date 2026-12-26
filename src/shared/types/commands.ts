import type { ConnKind } from './connection'

/* ------------------------------------------------------------------ *
 *  常用命令（重点模块）
 * ------------------------------------------------------------------ */

export interface CommandVariable {
  /** 占位符名，对应命令内的 {{name}} */
  name: string
  /** 表单展示名 */
  label?: string
  type: 'text' | 'select'
  defaultValue?: string
  /** type = select 时的候选项 */
  options?: string[]
  placeholder?: string
  required?: boolean
}

export interface Command {
  id: string
  name: string
  /** 命令原文，支持 {{var}} 占位符 */
  command: string
  description?: string
  /** 分组名，'/' 分隔表示层级 */
  group: string
  /** lucide-react 图标名 */
  icon?: string
  color?: string
  /** 危险命令：发送前必须二次确认 */
  confirmRequired: boolean
  /**
   * 适用环境。缺省（undefined）= SSH 与串口都适用。
   * 内置命令大多是为 shell 写的（systemctl / journalctl / lsblk），
   * 串口 Console 接的常是 bootloader、U-Boot 或 BusyBox，一半按钮按下去只会报错，
   * 所以需要这个标记把不适用的从串口会话里滤掉。
   */
  envs?: ConnKind[]
  /** 可选上下文匹配关键词（如 serial / ssh / 主机名或分组关键字），命中当前活跃会话时自动置顶 */
  contextMatch?: string
  /** 可选多步宏序列（非空时视为真多步宏：支持 wait/sleep、@命令引用与跨步骤 {{var}}） */
  steps?: string[]
  variables: CommandVariable[]
  sortOrder: number
  /** 使用次数，用于「最常用」排序 */
  useCount: number
  lastUsedAt?: number
  createdAt: number
  updatedAt: number
}

export interface CommandHistoryEntry {
  id: string
  sessionId: string
  connectionId: string
  connectionName: string
  /** 实际发送到终端的命令原文（变量已替换） */
  command: string
  /** 变量取值，便于一键还原 */
  variables?: Record<string, string>
  source: 'manual' | 'snippet'
  /** 来自哪条常用命令 */
  snippetId?: string
  executedAt: number
}


export interface CommandInput {
  id?: string
  name: string
  command: string
  description?: string
  group: string
  icon?: string
  color?: string
  confirmRequired: boolean
  /** 适用环境，见 Command.envs；缺省 = 两者都适用 */
  envs?: ConnKind[]
  /** 可选上下文匹配关键词，见 Command.contextMatch */
  contextMatch?: string
  /** 可选多步宏序列，见 Command.steps */
  steps?: string[]
  variables: CommandVariable[]
}

export interface HistoryFilter {
  connectionId?: string
  /** 关键字，模糊匹配命令文本 */
  keyword?: string
  limit?: number
}

export interface ImportCommandsResult {
  canceled: boolean
  imported: number
  skipped: number
  path?: string
}

export interface ExportCommandsResult {
  canceled: boolean
  count: number
  path?: string
}
