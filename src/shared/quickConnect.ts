/** 把 user@host / host:port / [IPv6]:port 补成 parseSshCommand 能识别的 ssh 命令。 */
export function normalizeQuickConnect(raw: string): string {
  const text = raw.trim()
  if (/^ssh(\s|$)/.test(text)) return text
  const match = /^(?:([^@\s]+)@)?(\[[^\]]+\]|[^:\s]+)(?::(\d+))?$/.exec(text)
  if (!match) return `ssh ${text}`
  const [, user, host, port] = match
  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
  return `ssh ${port ? `-p ${port} ` : ''}${user ? `${user}@` : ''}${bareHost}`
}
