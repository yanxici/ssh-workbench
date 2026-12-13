/**
 * 高危 IPC 通道的轻量入参校验（零依赖手写 type guard）。
 *
 * 定位：这是「形状/类型」防线，不是安全边界。真正的路径沙箱仍由
 * store/pathGuard.ts、clampTimeout、importPaths 白名单负责 —— 那些检查
 * 需要知道语义（哪个目录可写、超时范围），不适合搬到这里重复一遍。
 *
 * 这里只挡住「preload 被绕过 / 渲染层传错类型」造成的最常见崩溃：
 * sessionId 传成 undefined、路径传成数组、base64 传成对象之类。
 */
import type { IpcInvokeChannel } from '@shared/ipc'

type Rule =
  | 'nonEmptyString'
  | 'string'
  | 'string?'
  | 'string[]'
  | 'number'
  | 'number?'
  | 'boolean'
  | 'boolean?'
  | 'object'
  | 'object?'
  | 'string[]?'
  | 'number[]'

type Guard = (args: unknown[]) => string | null

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isString = (value: unknown): value is string => typeof value === 'string'
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')
const isNumberArray = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => isFiniteNumber(item))

function checkRule(value: unknown, rule: Rule, label: string): string | null {
  switch (rule) {
    case 'nonEmptyString':
      return isNonEmptyString(value) ? null : `${label} 必须是非空字符串`
    case 'string':
      return isString(value) ? null : `${label} 必须是字符串`
    case 'string?':
      return value === undefined || isString(value) ? null : `${label} 必须是字符串或省略`
    case 'string[]':
      return isStringArray(value) ? null : `${label} 必须是字符串数组`
    case 'number':
      return isFiniteNumber(value) ? null : `${label} 必须是有限数字`
    case 'number?':
      return value === undefined || isFiniteNumber(value) ? null : `${label} 必须是数字或省略`
    case 'boolean':
      return typeof value === 'boolean' ? null : `${label} 必须是布尔值`
    case 'boolean?':
      return value === undefined || typeof value === 'boolean'
        ? null
        : `${label} 必须是布尔值或省略`
    case 'object':
      return isPlainObject(value) ? null : `${label} 必须是对象`
    case 'object?':
      return value === undefined || isPlainObject(value)
        ? null
        : `${label} 必须是对象或省略`
    case 'string[]?':
      return value === undefined || isStringArray(value)
        ? null
        : `${label} 必须是字符串数组或省略`
    case 'number[]':
      return isNumberArray(value) ? null : `${label} 必须是数字数组`
    default:
      return null
  }
}

function fromRules(rules: Rule[]): Guard {
  return (args) => {
    for (let i = 0; i < rules.length; i++) {
      const problem = checkRule(args[i], rules[i], `参数 ${i + 1}`)
      if (problem) return problem
    }
    return null
  }
}

/** 只列高危/易错通道；其余通道保持原样（由 handler 自己兜底）。 */
const RULES: Partial<Record<IpcInvokeChannel, Rule[]>> = {
  'session:open': ['object'],
  'session:openLocal': ['object'],
  'session:openShell': ['object'],
  'session:write': ['nonEmptyString', 'string'],
  'session:resize': ['nonEmptyString', 'number', 'number'],
  'session:broadcast': ['string[]', 'string'],
  'session:close': ['nonEmptyString'],
  'session:setBaud': ['nonEmptyString', 'number'],
  'session:break': ['nonEmptyString', 'number?'],

  'sftp:list': ['nonEmptyString', 'nonEmptyString'],
  'sftp:list-many': ['nonEmptyString', 'string[]'],
  'sftp:bootstrap': ['nonEmptyString'],
  'sftp:home': ['nonEmptyString'],
  'sftp:mode': ['nonEmptyString'],
  'editor:search-native': ['nonEmptyString', 'string?', 'string', 'boolean?', 'number'],
  'editor:search-evict': ['nonEmptyString'],
  'sftp:mkdir': ['nonEmptyString', 'nonEmptyString'],
  'sftp:delete': ['nonEmptyString', 'nonEmptyString'],
  'sftp:rename': ['nonEmptyString', 'nonEmptyString', 'nonEmptyString'],
  'sftp:chmod': ['nonEmptyString', 'nonEmptyString', 'number'],
  'sftp:read': ['nonEmptyString', 'nonEmptyString'],
  'sftp:read-begin': ['nonEmptyString', 'nonEmptyString'],
  'sftp:read-next': ['nonEmptyString'],
  'sftp:read-cancel': ['nonEmptyString'],
  'sftp:write': ['nonEmptyString', 'nonEmptyString', 'string', 'string?'],
  'sftp:upload': ['nonEmptyString', 'string[]', 'string', 'object?'],
  'sftp:download': ['nonEmptyString', 'string[]', 'nonEmptyString', 'object?'],
  'sftp:upload-dialog': ['nonEmptyString', 'string', 'boolean?'],
  'sftp:upload-folder-dialog': ['nonEmptyString', 'string', 'boolean?', 'boolean?'],
  'sftp:scan-folders': ['string[]'],
  'sftp:download-dialog': ['nonEmptyString', 'string[]'],
  'sftp:transfer-pause': ['nonEmptyString'],
  'sftp:transfer-resume': ['nonEmptyString'],
  'sftp:transfer-cancel': ['nonEmptyString'],
  'sftp:open-local': ['nonEmptyString', 'nonEmptyString'],
  'sftp:stat': ['nonEmptyString', 'nonEmptyString'],
  'sftp:read-range': ['nonEmptyString', 'nonEmptyString', 'number', 'number'],

  'local:list': ['nonEmptyString'],
  'local:mkdir': ['nonEmptyString', 'nonEmptyString'],
  'local:delete': ['string[]'],
  'local:rename': ['nonEmptyString', 'nonEmptyString'],
  'dialog:pick-dir': ['object?'],

  'zm:confirm': ['nonEmptyString', 'boolean', 'boolean?'],
  'zm:choose-dir': ['nonEmptyString'],
  'zm:abort': ['nonEmptyString'],
  'zm:state': ['nonEmptyString'],
  'trzsz:upload': ['nonEmptyString', 'string[]?'],
  'trzsz:cancel': ['nonEmptyString'],

  'batch:run': ['nonEmptyString', 'string[]', 'nonEmptyString', 'number'],
  'batch:cancel': ['nonEmptyString'],
  'diag:run': ['nonEmptyString', 'nonEmptyString', 'string[]'],
  'diag:cancel': ['nonEmptyString'],
  'diag:section-save': ['object'],
  'diag:section-delete': ['nonEmptyString'],
  'diag:report-read': ['nonEmptyString'],
  'diag:report-delete': ['nonEmptyString'],
  'diag:report-export': ['nonEmptyString', 'string'],
  'diag:report-text': ['nonEmptyString', 'string'],
  'diag:bundle-preview': ['nonEmptyString'],
  'diag:bundle-export': ['nonEmptyString', 'object'],
  'diag:bundle-reveal': ['nonEmptyString'],

  'fw:upload': ['nonEmptyString', 'nonEmptyString', 'nonEmptyString'],
  'fw:verify': ['nonEmptyString', 'nonEmptyString', 'nonEmptyString'],
  'fw:upgrade': ['nonEmptyString', 'nonEmptyString', 'nonEmptyString', 'number'],
  'fw:cancel': ['nonEmptyString'],
  'fw:reboot': ['nonEmptyString', 'nonEmptyString'],

  'conn:save': ['object'],
  'conn:import-preview': ['nonEmptyString', 'string?'],
  'conn:import-apply': ['nonEmptyString', 'string?', 'string'],
  'conn:ext-import-pick': ['nonEmptyString'],
  'conn:ext-import-preview': ['nonEmptyString', 'string[]'],
  'conn:ext-import-apply': ['nonEmptyString', 'string[]', 'string'],
  'conn:delete-many': ['string[]'],
  'conn:update-tags': ['string[]', 'string[]', 'string?'],
  'conn:export': ['object'],

  'transfer:record-upsert': ['object'],
  'transfer:record-retried': ['nonEmptyString', 'nonEmptyString'],
  'transfer:reveal': ['nonEmptyString'],
  'transfer:open-dir': ['nonEmptyString'],

  'backup:create': ['nonEmptyString', 'nonEmptyString', 'string[]'],
  'backup:delete': ['nonEmptyString'],
  'backup:detail': ['nonEmptyString'],
  'backup:diff': ['nonEmptyString', 'nonEmptyString', 'nonEmptyString'],
  'backup:restore': ['nonEmptyString', 'nonEmptyString', 'string[]'],
  'backup:cancel': ['nonEmptyString'],

  'settings:set': ['object'],
  'update:check': ['boolean?'],
  'update:install': ['object?'],

  'log:open-index': ['nonEmptyString'],
  'log:close-index': ['nonEmptyString'],
  'log:read-index': ['object'],

  /* ---- 补全段：以下通道原先零校验（共 93 条）---- */
  /* 连接 */
  'conn:delete': ['nonEmptyString'],
  'conn:test': ['object'],
  'conn:has-secret': ['nonEmptyString'],
  'conn:parse-ssh-cmd': ['string?'],
  'conn:rename-group': ['nonEmptyString', 'nonEmptyString'],
  'conn:delete-group': ['nonEmptyString'],

  /* 会话 */
  'session:export-buffer': ['object'],
  'session:reconnect-cancel': ['nonEmptyString'],

  /* TFTP */
  'tftp:start': ['nonEmptyString', 'number?'],

  /* 命令 / 历史 */
  'cmd:save': ['object'],
  'cmd:delete': ['nonEmptyString'],
  'cmd:reorder': ['string[]'],
  'cmd:renameGroup': ['nonEmptyString', 'nonEmptyString'],
  'cmd:deleteGroup': ['nonEmptyString'],
  'cmd:import': ['string'],
  'cmd:touch': ['nonEmptyString'],
  'hist:list': ['object?'],
  'hist:add': ['object'],
  'hist:clear': ['string?'],

  /* 设置 / 已知主机 / 剪贴板 */
  'known:delete': ['nonEmptyString'],
  'known:probe': ['nonEmptyString', 'number'],
  'known:refresh': ['nonEmptyString', 'number', 'string?', 'boolean?'],
  'clip:write': ['string'],

  /* 日志 */
  'log:read': ['nonEmptyString'],
  'log:delete': ['nonEmptyString'],
  'log:export': ['nonEmptyString'],

  /* 错误日志 */
  'err:delete': ['nonEmptyString'],
  'err:report': ['object'],

  /* 隧道 */
  'tunnel:save': ['object'],
  'tunnel:delete': ['nonEmptyString'],
  'tunnel:start': ['nonEmptyString', 'nonEmptyString'],
  'tunnel:stop': ['nonEmptyString'],
  'tunnel:discover-ports': ['nonEmptyString'],
  'tunnel:quick-start': ['nonEmptyString', 'object'],
  'tunnel:promote': ['nonEmptyString', 'string?'],
  'tunnel:open-local': ['string', 'number'],

  /* 档案 / 指标 / 固件 */
  'profile:save': ['object'],
  'profile:delete': ['nonEmptyString'],
  'metrics:start': ['nonEmptyString', 'number?'],
  'metrics:stop': ['nonEmptyString'],

  /* 网络 / 设备发现 */
  'net:probe': ['nonEmptyString', 'number', 'number?'],
  'ssh:exec': ['nonEmptyString', 'nonEmptyString', 'number?'],
  'discover:scan': ['nonEmptyString', 'nonEmptyString', 'number[]', 'number?'],
  'discover:cancel': ['nonEmptyString'],
  'discover:mdns': ['number?'],

  /* 通知 */
  'notify:show': ['object'],
}

const RULE_GUARDS: Partial<Record<IpcInvokeChannel, Guard>> = {}
for (const [channel, rules] of Object.entries(RULES)) {
  if (rules) RULE_GUARDS[channel as IpcInvokeChannel] = fromRules(rules)
}

/** 需要看字段而不只看「是不是对象」的通道 */
const STRUCTURAL: Partial<Record<IpcInvokeChannel, Guard>> = {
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
    args[2] === 'skip' || args[2] === 'overwrite' ? null : '导入模式必须是 skip 或 overwrite',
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
  /* 标题与起始目录直接进原生对话框：超长字符串没有合法用途，只会拖慢 Windows 对话框 */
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

  /* ---- 补全段：枚举与必填字段 ---- */
  'cmd:import': (args) =>
    args[0] === 'merge' || args[0] === 'replace' ? null : '导入模式必须是 merge 或 replace',
  'tunnel:open-local': (args) =>
    args[0] === 'http' || args[0] === 'https' ? null : '协议必须是 http 或 https',
  /* bindPort 是 number 就算通过类型关，但 0 / 超界 / 小数会让 net.listen 抛错或监听随机端口，这里一并卡住。 */
  'tunnel:save': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.name)) return '隧道名称必须是非空字符串'
    if (!isFiniteNumber(input.bindPort) || input.bindPort < 1 || input.bindPort > 65535) {
      return '本地端口必须是 1…65535'
    }
    if (input.targetPort !== undefined && (!isFiniteNumber(input.targetPort) || input.targetPort < 1 || input.targetPort > 65535)) {
      return '目标端口必须是 1…65535'
    }
    return null
  },
  'cmd:save': (args) => {
    const input = args[0]
    if (!isPlainObject(input)) return '参数 1 必须是对象'
    if (!isNonEmptyString(input.name)) return '命令名称必须是非空字符串'
    if (!isNonEmptyString(input.command)) return '命令内容必须是非空字符串'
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
  /* 端口数组直接喂给扫描线程：允许空数组没意义，数量不设上限会让线程池一次排几万个任务。 */
  'discover:scan': (args) => {
    const ports = args[2]
    if (!isNumberArray(ports)) return 'ports 必须是数字数组'
    if (ports.length === 0) return 'ports 不能为空'
    if (ports.length > 1024) return 'ports 一次最多 1024 个'
    return null
  },
}

export function validateIpcArgs(channel: IpcInvokeChannel, args: unknown[]): string | null {
  // 两层必须都跑：RULE_GUARDS 管类型/非空，STRUCTURAL 管枚举/字段。
  // 之前命中 STRUCTURAL 就 return，导致 conn:import-apply 的 args[0] 等漏检。
  const guard = RULE_GUARDS[channel]
  if (guard) {
    const problem = guard(args)
    if (problem) return problem
  }
  const structural = STRUCTURAL[channel]
  if (structural) {
    const problem = structural(args)
    if (problem) return problem
  }
  return null
}
