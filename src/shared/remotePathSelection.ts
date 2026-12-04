/** 选中文本是否像一个可操作的远端绝对路径。 */
export function selectionAsRemotePath(text: string): string | null {
  const value = text.trim()
  if (!value.startsWith('/') || value.length > 4096) return null
  for (const ch of value) {
    const code = ch.charCodeAt(0)
    if (code <= 0x1f || code === 0x7f || /\s/.test(ch)) return null
  }
  return value
}
