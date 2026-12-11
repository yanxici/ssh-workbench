/**
 * 从本地终端输出里提取 Shell 上报的当前目录（OSC 7 / OSC 9;9）。
 *
 * 为什么放成纯函数：这是每帧输出都可能经过的热路径，又牵涉 URI 解码、
 * Windows 盘符、引号这些容易写错的边界 —— 不依赖 Electron / fs，单测才能直接 import。
 *
 * 只认两种序列：
 *   - OSC 7：`ESC ] 7 ; file://<host>/<path> (BEL | ESC \)`（bash/zsh/fish、WSL、Windows Terminal 约定）
 *   - OSC 9;9：`ESC ] 9 ; 9 ; <path> (BEL | ESC \)`（ConEmu / Windows Terminal 约定，PowerShell 常用）
 * 磁盘上是否真实存在由调用方判断，这里只做语法与安全过滤。
 */
import { posix, win32 } from 'node:path'

const OSC7_MARK = '\x1b]7;'
const OSC99_MARK = '\x1b]9;9;'
const MARKS = [OSC7_MARK, OSC99_MARK]
/** 单条序列的上限：真实路径远小于此，超长的多半是乱码，不值得继续拼接 */
export const OSC_CWD_MAX_LEN = 4096

// 负载里不允许出现 BEL / ESC：一旦出现就说明序列被截断或被别的控制序列打断
// eslint-disable-next-line no-control-regex
const OSC_RE = /\x1b\](7|9;9);([^\x07\x1b]{0,4096})(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\x00-\x1f\x7f]/
const DRIVE_RE = /^[A-Za-z]:[\\/]/
const SLASH_DRIVE_RE = /^\/[A-Za-z]:(?:[\\/]|$)/

/** 快速短路：不含任何目录序列前缀就直接放过，常态输出零正则开销 */
export function hasOscCwdMarker(chunk: string): boolean {
  return chunk.includes(OSC7_MARK) || chunk.includes(OSC99_MARK)
}

function trimTrailingSep(p: string, root: RegExp): string {
  if (root.test(p)) return p
  return p.replace(/[\\/]+$/, '')
}

function normalizeWin(p: string): string {
  return trimTrailingSep(win32.normalize(p), /^[A-Za-z]:\\$/)
}

function normalizePosix(p: string): string {
  return trimTrailingSep(posix.normalize(p), /^\/$/)
}

/** 解码后的路径统一做安全过滤：空、控制字符、相对路径一律拒绝 */
function safeAbsolute(p: string): string | null {
  if (!p || CONTROL_RE.test(p)) return null
  if (DRIVE_RE.test(p)) return normalizeWin(p)
  // UNC：\\server\share
  if (/^\\\\[^\\/]+[\\/][^\\/]+/.test(p)) return normalizeWin(p)
  if (p.startsWith('/')) return normalizePosix(p)
  return null
}

function parseOsc7(payload: string): string | null {
  if (!/^file:\/\//i.test(payload)) return null
  const rest = payload.slice('file://'.length)
  // 少数实现漏写 host 与前导斜杠：file://C:/Users/foo
  if (DRIVE_RE.test(rest)) return decodeAndCheck(rest)
  const slash = rest.indexOf('/')
  if (slash < 0) return null
  // host 部分（本机名 / localhost / 空）只用于跨机识别，本地终端直接忽略
  return decodeAndCheck(rest.slice(slash))
}

function decodeAndCheck(encoded: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(encoded)
  } catch {
    return null
  }
  // /C:/Users/foo → C:/Users/foo，再交给 Windows 规范化
  if (SLASH_DRIVE_RE.test(decoded)) decoded = decoded.slice(1)
  if (/^[A-Za-z]:$/.test(decoded)) decoded += '\\'
  return safeAbsolute(decoded)
}

function parseOsc99(payload: string): string | null {
  let p = payload.trim()
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1)
  return safeAbsolute(p)
}

/**
 * 提取 chunk 中最后一条合法的目录序列；没有返回 null。
 * 同一帧里可能连发多条（快速 cd 或提示符重绘），以最后一条为准。
 */
export function extractOscCwd(chunk: string): string | null {
  if (!chunk || !hasOscCwdMarker(chunk)) return null
  let last: string | null = null
  for (const match of chunk.matchAll(OSC_RE)) {
    const next = match[1] === '7' ? parseOsc7(match[2]) : parseOsc99(match[2])
    if (next) last = next
  }
  return last
}

/**
 * 计算需要带到下一帧的尾巴：序列被 PTY 读缓冲切成两半时，
 * 只保留「看起来是目录序列开头且尚未结束」的那一段，其余一律丢弃。
 */
export function oscCwdCarry(chunk: string): string {
  const start = chunk.lastIndexOf('\x1b]')
  if (start >= 0 && chunk.length - start <= OSC_CWD_MAX_LEN) {
    const frag = chunk.slice(start)
    const body = frag.slice(2)
    const closed = body.includes('\x07') || body.includes('\x1b\\')
    if (!closed && MARKS.some((m) => frag.startsWith(m) || m.startsWith(frag))) return frag
  }
  return chunk.endsWith('\x1b') ? '\x1b' : ''
}
