/**
 * 本地终端 cwd 实时跟踪：把 Shell 上报的 OSC 7 / OSC 9;9 落到 record.cwd。
 *
 * 与 oscCwd.ts 分开：那边是纯语法解析（可单测），这边负责跨帧拼接与磁盘校验。
 * 只信「磁盘上确实存在的目录」—— WSL 里的 /home/x 在 Windows 侧不存在，
 * 直接忽略，免得前端拿去打开本机文件管理器时报错。
 */
import { statSync } from 'node:fs'
import { extractOscCwd, oscCwdCarry } from './oscCwd'
import type { SessionRecord } from './types'

/** 被切成两半的序列尾巴；WeakMap 让会话记录回收时自动释放，不必在 cleanup 里另行清理 */
const carries = new WeakMap<SessionRecord, string>()

function isExistingDir(p: string): boolean {
  try {
    return statSync(p, { throwIfNoEntry: false })?.isDirectory() === true
  } catch {
    return false
  }
}

/**
 * 喂一帧本地终端输出；cwd 真的变了才回调 notify。
 * 常态输出（不含 ESC ] 且没有遗留尾巴）只做一次 indexOf 就返回。
 */
export function trackLocalCwd(
  record: SessionRecord,
  text: string,
  notify: (record: SessionRecord) => void
): void {
  if (record.kind !== 'local' || record.closed || !text) return
  const prev = carries.get(record) ?? ''
  if (!prev && text.indexOf('\x1b]') < 0 && !text.endsWith('\x1b')) return
  const data = prev + text
  const carry = oscCwdCarry(data)
  if (carry) carries.set(record, carry)
  else carries.delete(record)
  const next = extractOscCwd(data)
  if (!next || next === record.cwd || !isExistingDir(next)) return
  record.cwd = next
  notify(record)
}
