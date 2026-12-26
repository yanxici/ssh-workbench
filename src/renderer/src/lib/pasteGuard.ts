/**
 * 多行粘贴护栏的纯逻辑（渲染层）。
 *
 * 为什么需要：终端里粘一段多行文本，远端 shell 会逐行执行 —— 粘错的代价是
 * 一串没人审过的命令直接在服务器上跑。这里只做「要不要拦一下」的判定，
 * 弹窗与写入口在组件层，纯函数便于 scripts/verify-paste-guard.cjs 直接回归。
 *
 * 判定顺序刻意如此：
 *   1. 单行、无末尾回车、无危险词 → 零弹窗零延迟（最常见的 paste 路径）；
 *   2. 多行 → 弹（用户要确认这不是一整段误粘）；
 *   3. 单行但有末尾回车且命中危险词 → 弹（回车会立刻执行，这是唯一兜底）。
 */

/** analyzePaste 的结果；行数等字段给弹窗直接用，避免组件里再算一遍 */
export interface PasteAnalysis {
  /** 是否要先弹确认框 */
  shouldConfirm: boolean
  /** 归一化 CRLF 之后的行数；末尾回车不额外算一行 */
  lineCount: number
  /** 结尾是不是换行（回车会立刻执行） */
  hasTrailingNewline: boolean
  /** 整体是否被一对 ``` 围栏包住 */
  hasCodeFence: boolean
  /** 命中的危险词，顺序同 dangerPatterns */
  matchedDangers: string[]
}

/** 首行围栏：```bash / ```sh / ``` / ```ps1 都算 */
const OPEN_FENCE = /^```[\w-]*\s*$/
/** 末行围栏：允许尾随空白 */
const CLOSE_FENCE = /^```\s*$/

/** 把 \r\n 与孤立 \r 统一成 \n —— Windows 剪贴板里混进来的 \r 会把行数算成两倍 */
function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * 分析一段待粘贴文本。
 *
 * @param text 原始剪贴板内容（未做任何清洗）
 * @param dangerPatterns 设置里的危险词，按声明顺序回填 matchedDangers
 * @param confirmMultiline 设置开关；关掉后一律不弹
 */
export function analyzePaste(
  text: string,
  dangerPatterns: string[],
  confirmMultiline: boolean
): PasteAnalysis {
  const normalized = normalizeNewlines(text)
  const hasTrailingNewline = normalized.endsWith('\n')

  /*
   * 末尾回车不计入行数：'rm -rf /tmp/x\n' 在用户眼里就是一行。
   * 若算成两行，lineCount >= 2 会先命中，下面「危险词 + 回车」这条分支
   * 就永远跑不到，单行危险命令的兜底等于没有。
   */
  const body = hasTrailingNewline ? normalized.slice(0, -1) : normalized
  const lineCount = body === '' ? 0 : body.split('\n').length

  const lines = body.split('\n')
  const hasCodeFence =
    lines.length >= 2 && OPEN_FENCE.test(lines[0]) && CLOSE_FENCE.test(lines[lines.length - 1])

  const lower = normalized.toLowerCase()
  const matchedDangers = dangerPatterns.filter((p) => p && lower.includes(p.toLowerCase()))

  const shouldConfirm =
    confirmMultiline && (lineCount >= 2 || (hasTrailingNewline && matchedDangers.length > 0))

  return { shouldConfirm, lineCount, hasTrailingNewline, hasCodeFence, matchedDangers }
}

/**
 * 剥掉最外层的 Markdown 代码围栏，并清掉首尾空行。
 *
 * 从文档里粘命令几乎总是带围栏；直接执行会把 ``` 当成命令报错，
 * 所以弹窗给一个「去代码围栏」按钮。非围栏文本原样返回 —— 特别注意
 * 行内反引号（`date`）不是围栏。
 */
export function stripMarkdownFence(text: string): string {
  const normalized = normalizeNewlines(text)
  const lines = normalized.split('\n')
  /*
   * 尾随空行先去掉再找结束围栏。
   * 从文档/网页复制出来的代码块几乎都带一个结尾换行，
   * split 之后最后一段是 '' —— 原来直接拿最后一段比 CLOSE_FENCE，
   * 结果「带结尾换行的围栏」永远剥不掉，按钮点了跟没点一样。
   */
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
  if (lines.length < 2) return text
  const first = lines[0]
  const last = lines[lines.length - 1]
  if (!OPEN_FENCE.test(first) || !CLOSE_FENCE.test(last)) return text
  const inner = lines.slice(1, -1)
  while (inner.length > 0 && inner[0].trim() === '') inner.shift()
  while (inner.length > 0 && inner[inner.length - 1].trim() === '') inner.pop()
  return inner.join('\n')
}

const SECRET_SUBSTRINGS = [
  'password',
  'passphrase',
  'passcode',
  '[sudo]',
  'enter pin',
  'enter secret',
  'verification code',
  'one-time code',
  '2fa code',
  'auth code'
]

const SECRET_COLON_KEYWORDS = ['passwd', 'secret', 'token', 'pin', 'otp', 'totp']

function hasColonSecretKeyword(trimmedLower: string, keyword: string): boolean {
  let head: string
  if (trimmedLower.endsWith(':')) head = trimmedLower.slice(0, -1).trimEnd()
  else if (trimmedLower.endsWith('\uff1a')) head = trimmedLower.slice(0, -1).trimEnd()
  else return false
  if (!head.endsWith(keyword)) return false
  const prevIdx = head.length - keyword.length - 1
  if (prevIdx < 0) return true
  const prev = head[prevIdx]
  return !/[a-z0-9_]/i.test(prev)
}

/**
 * 判断终端当前提示行是否疑似密码/口令/密钥短语/令牌输入提示。
 *
 * 避免误伤普通 shell 提示符（如 `dev@secret-host:/etc/passwd$ `）：
 * 仅对显式密码/口令短语，或以冒号结尾且前接词边界的敏感词返回 true。
 */
export function looksLikeSecretPrompt(line: string): boolean {
  if (!line) return false
  // 匹配远端终端常见的中英文密码/口令提示符（\u5bc6\u7801 = 密码，\u53e3\u4ee4 = 口令）
  if (line.includes('\u5bc6\u7801') || line.includes('\u53e3\u4ee4')) return true
  const lower = line.toLowerCase()
  if (SECRET_SUBSTRINGS.some((kw) => lower.includes(kw))) return true
  const trimmed = lower.trimEnd()
  return SECRET_COLON_KEYWORDS.some((kw) => hasColonSecretKeyword(trimmed, kw))
}

/**
 * 判断当前终端屏幕上下文是否允许记录输入历史/行缓冲。
 * 备用屏（vim / top / less 等全屏程序）或敏感提示行一律禁止记录。
 */
export function shouldRecordTerminalInput(
  altScreen: boolean,
  cursorLine: string | null | undefined
): boolean {
  if (altScreen) return false
  return !looksLikeSecretPrompt(cursorLine ?? '')
}

export interface XtermBufferLike {
  active: {
    type: string
    baseY: number
    cursorY: number
    length: number
    getLine: (
      y: number
    ) => { isWrapped?: boolean; translateToString: (trimRight?: boolean) => string } | undefined
  }
}

/** 直接从 xterm buffer 判断是否处于备用屏或敏感提示行（零 store/组件依赖） */
export function isTerminalBufferSensitive(buffer: XtermBufferLike | undefined): boolean {
  if (!buffer) return false
  const buf = buffer.active
  if (buf.type !== 'normal') return true
  const cursorRow = buf.baseY + buf.cursorY
  if (cursorRow < 0 || cursorRow >= buf.length) return false
  let start = cursorRow
  while (start > 0 && cursorRow - start < 16 && buf.getLine(start)?.isWrapped === true) start--
  let end = cursorRow
  while (end + 1 < buf.length && end - start < 16 && buf.getLine(end + 1)?.isWrapped === true) end++
  let out = ''
  for (let y = start; y <= end; y++) {
    const line = buf.getLine(y)
    if (!line) break
    out += line.translateToString(y === end)
  }
  return !shouldRecordTerminalInput(false, out)
}
