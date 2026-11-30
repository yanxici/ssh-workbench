import type { CommandVariable } from '@shared/types'

const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g

/** 从命令文本提取变量名（按出现顺序去重） */
export function extractVarNames(text: string): string[] {
  const found: string[] = []
  for (const m of text.matchAll(VAR_RE)) {
    if (!found.includes(m[1])) found.push(m[1])
  }
  return found
}

/**
 * 按命令文本重建变量表：保留同名变量的 defaultValue / required 等配置，
 * 新增的补默认项，删掉的移除。
 *
 * 为什么必须是显式调用而不是 effect：编辑弹窗打开时，hydration effect
 * 会先 setCommand，但同一次 commit 里的同步 effect 仍拿着**上一次渲染的
 * command**。它会先按「空命令」把 variables 冲成 []，下一轮再按新命令
 * 重建 —— 此时 defaultValue / required 已经丢了。
 */
export function syncCommandVariables(
  text: string,
  previous: CommandVariable[]
): CommandVariable[] {
  const byName = new Map(previous.map((v) => [v.name, v]))
  return extractVarNames(text).map(
    (name) => byName.get(name) ?? { name, type: 'text' as const, required: false }
  )
}
