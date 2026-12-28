/**
 * 统一敏感信息脱敏（错误日志、有界运行日志与诊断包共用）。
 *
 * 覆盖：
 * - KV 与 JSON 密码/口令/密钥/令牌字段（含引号多行值、截断未闭合引号值、非引号内嵌引号值，线性正则无 ReDoS）
 * - Authorization / Bearer / Basic 凭据头
 * - URL 内嵌账号密码（停在 ? / # 之前，不误伤 query 里的邮箱参数）
 * - PEM / OpenSSH 私钥块（含被截断缺少 END 尾行的半截私钥）
 */

const SECRET_KEY =
  'password|passwd|pwd|passphrase|proxyPassword|proxy_passwd|proxy_password|secret|token|apikey|api_key'

const QUOTED_VALUE_RE = new RegExp(
  `((?:${SECRET_KEY})\\s*[=:]\\s*)(['"\x60])(?:\\\\[\\s\\S]|(?!\\2)[^\\\\])*\\2`,
  'gi'
)
const UNTERMINATED_QUOTED_VALUE_RE = new RegExp(
  `((?:${SECRET_KEY})\\s*[=:]\\s*)(['"\x60])(?:\\\\.|(?!\\2)[^\\\\\\r\\n])*(?=\\r?\\n|$)`,
  'gi'
)
const PLAIN_VALUE_RE = new RegExp(`((?:${SECRET_KEY})\\s*[=:]\\s*)(?!['"\x60])([^\\s,;\\]}]+)`, 'gi')
const JSON_VALUE_RE = new RegExp(
  `("(?:${SECRET_KEY})"\\s*:\\s*")((?:\\\\[\\s\\S]|[^"\\\\])*)(")`,
  'gi'
)
const UNTERMINATED_JSON_VALUE_RE = new RegExp(
  `("(?:${SECRET_KEY})"\\s*:\\s*")((?:\\\\.|[^"\\\\\\r\\n])*)(?=\\r?\\n|$)`,
  'gi'
)
const BEARER_RE = /(\b(?:Bearer|Basic)\s+)([^\s,;'"`\]}]+)/gi

export function redactSecrets(text: string): string {
  return text
    .replace(QUOTED_VALUE_RE, '$1$2***$2')
    .replace(UNTERMINATED_QUOTED_VALUE_RE, '$1$2***')
    .replace(PLAIN_VALUE_RE, '$1***')
    .replace(JSON_VALUE_RE, '$1***$3')
    .replace(UNTERMINATED_JSON_VALUE_RE, '$1***')
    .replace(BEARER_RE, '$1***')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, '$1***@')
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      '[PRIVATE KEY REDACTED]'
    )
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/g, '[PRIVATE KEY REDACTED]')
}
