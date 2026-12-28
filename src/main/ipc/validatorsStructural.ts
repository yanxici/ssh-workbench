/**
 * IPC STRUCTURAL 入参校验（字段级 / 枚举 / 端口整数与范围）。
 * 从 validators.ts 拆出以保持单文件 <= 480 行 / 19.5 KB。
 */
import type { IpcInvokeChannel } from '@shared/ipc'

export type Guard = (args: unknown[]) => string | null

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)
const isValidPort = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => isFiniteNumber(item))

export const STRUCTURAL_GUARDS: Partial<Record<IpcInvokeChannel, Guard>> = {
  'session:open': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.sessionId)) return 'sessionId 必须是非空字符串'
    if (!isNonEmptyString(input.connectionId)) return 'connectionId 必须是非空字符串'
    if (!isFiniteNumber(input.cols) || input.cols <= 0) return 'cols 必须是正数'
    if (!isFiniteNumber(input.rows) || input.rows <= 0) return 'rows 必须是正数'
    return null
  },
  'session:openLocal': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (input.sessionId !== undefined && !isNonEmptyString(input.sessionId)) {
      return 'sessionId 必须是非空字符串或省略'
    }
    if (input.shellId !== undefined && !isNonEmptyString(input.shellId)) {
      return 'shellId 必须是非空字符串或省略'
    }
    if (input.cwd !== undefined && !isNonEmptyString(input.cwd)) {
      return 'cwd 必须是非空字符串或省略'
    }
    if (input.cols !== undefined && (!isFiniteNumber(input.cols) || input.cols <= 0)) {
      return 'cols 必须是正数或省略'
    }
    if (input.rows !== undefined && (!isFiniteNumber(input.rows) || input.rows <= 0)) {
      return 'rows 必须是正数或省略'
    }
    return null
  },
  'session:openShell': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.sessionId)) return 'sessionId 必须是非空字符串'
    if (!isNonEmptyString(input.connectionId)) return 'connectionId 必须是非空字符串'
    if (!isNonEmptyString(input.hostSessionId)) return 'hostSessionId 必须是非空字符串'
    if (!isFiniteNumber(input.cols) || input.cols <= 0) return 'cols 必须是正数'
    if (!isFiniteNumber(input.rows) || input.rows <= 0) return 'rows 必须是正数'
    return null
  },
  'transfer:record-upsert': (args) => {
    const record = args[0]
    if (!isPlainObject(record)) return '参数 1 必须是对象'
    if (!isNonEmptyString(record.id)) return '记录缺少 id'
    if (record.direction !== 'upload' && record.direction !== 'download') {
      return '记录 direction 必须是 upload/download'
    }
    if (record.via !== 'sftp' && record.via !== 'trzsz' && record.via !== 'zmodem') {
      return '记录 via 必须是 sftp/trzsz/zmodem'
    }
    return null
  },
  'diag:report-export': (args) =>
    args[1] === 'md' || args[1] === 'html' ? null : '导出格式必须是 md 或 html',
  'diag:report-text': (args) =>
    args[1] === 'md' || args[1] === 'html' ? null : '报告格式必须是 md 或 html',
  'conn:import-apply': (args) =>
    args[2] === 'skip' || args[2] === 'overwrite' || args[2] === 'replace'
      ? null
      : '导入模式必须是 skip、overwrite 或 replace',
  'conn:ext-import-apply': (args) =>
    args[2] === 'skip' || args[2] === 'overwrite' ? null : '导入模式必须是 skip 或 overwrite',
  'conn:update-tags': (args) =>
    args[2] === undefined || args[2] === 'add' || args[2] === 'remove' || args[2] === 'replace'
      ? null
      : '标签模式必须是 add/remove/replace',
  'log:read-index': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.handleId)) return 'handleId 必须是非空字符串'
    if (!isFiniteNumber(input.limit) || input.limit <= 0) return 'limit 必须是正数'
    const hasStart = isFiniteNumber(input.start)
    const hasFrom = isFiniteNumber(input.from)
    if (!hasStart && !hasFrom) return 'start 或 from 必须有一个是数字'
    if (hasStart && hasFrom) return 'start 与 from 只能二选一'
    return null
  },
  'highlight:export': (args) => (Array.isArray(args[0]) ? null : '导出的规则必须是数组'),
  'dialog:pick-dir': (args) => {
    const o = args[0]
    if (!isPlainObject(o)) return null
    const { title, defaultPath } = o
    if (title !== undefined && (!isString(title) || title.length > 200)) {
      return 'title 必须是不超过 200 字的字符串'
    }
    if (defaultPath !== undefined && (!isString(defaultPath) || defaultPath.length > 4096)) {
      return 'defaultPath 必须是不超过 4096 字的字符串'
    }
    return null
  },
  'cmd:import': (args) =>
    args[0] === 'merge' || args[0] === 'replace' ? null : '导入模式必须是 merge 或 replace',
  'tunnel:open-local': (args) =>
    args[0] === 'http' || args[0] === 'https' ? null : '协议必须是 http 或 https',
  'tunnel:save': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.name)) return '隧道名称必须是非空字符串'
    if (!isValidPort(input.bindPort)) return '本地端口必须是 1…65535 的整数'
    if (input.targetPort !== undefined && !isValidPort(input.targetPort)) {
      return '目标端口必须是 1…65535 的整数'
    }
    return null
  },
  'cmd:save': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.name)) return '命令名称必须是非空字符串'
    if (input.steps !== undefined && !isStringArray(input.steps)) return 'steps 必须是字符串数组'
    const hasMacroStep =
      Array.isArray(input.steps) && input.steps.some((s) => s.trim().length > 0)
    if (hasMacroStep) {
      if (!isString(input.command)) return '命令内容必须是字符串'
    } else if (!isNonEmptyString(input.command)) {
      return '命令内容必须是非空字符串'
    }
    if (!isString(input.group)) return '命令分组必须是字符串'
    if (typeof input.confirmRequired !== 'boolean') return 'confirmRequired 必须是布尔值'
    if (!Array.isArray(input.variables)) return 'variables 必须是数组'
    return null
  },
  'diag:section-save': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.name)) return '巡检项名称必须是非空字符串'
    if (!isNonEmptyString(input.command)) return '巡检命令必须是非空字符串'
    if (!isFiniteNumber(input.timeoutMs) || input.timeoutMs <= 0) return 'timeoutMs 必须是正数'
    return null
  },
  'profile:save': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.customerName)) return '客户名称必须是非空字符串'
    if (!isStringArray(input.connectionIds)) return 'connectionIds 必须是字符串数组'
    return null
  },
  'notify:show': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.title)) return '通知标题必须是非空字符串'
    if (input.body !== undefined && !isString(input.body)) return '通知正文必须是字符串'
    return null
  },
  'err:report': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.source)) return 'source 必须是非空字符串'
    if (!isNonEmptyString(input.title)) return 'title 必须是非空字符串'
    return null
  },
  'session:export-buffer': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.suggestedName)) return 'suggestedName 必须是非空字符串'
    if (!isString(input.content)) return 'content 必须是字符串'
    return null
  },
  'hist:add': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isString(input.command)) return 'command 必须是字符串'
    return null
  },
  'known:probe': (args) => (isValidPort(args[1]) ? null : '端口必须是 1…65535 的整数'),
  'known:refresh': (args) => (isValidPort(args[1]) ? null : '端口必须是 1…65535 的整数'),
  'net:probe': (args) => (isValidPort(args[1]) ? null : '端口必须是 1…65535 的整数'),
  'discover:scan': (args) => {
    const ports = args[2]
    if (!isNumberArray(ports)) return 'ports 必须是数字数组'
    if (ports.length === 0) return 'ports 不能为空'
    if (ports.length > 1024) return 'ports 一次最多 1024 个'
    if (!ports.every((p) => isValidPort(p))) return 'ports 每项必须是 1…65535 的整数'
    return null
  }
}
