import type { CommandVariable } from '@shared/types'

/** 支持 {{var}} 与 {{var:default}} 两种模板写法 */
const VAR_RE = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*:\s*([^}]*))?\s*\}\}/g

export interface ExtractedVarSpec {
  name: string
  inlineDefault?: string
}

/** 从命令文本提取变量规格（按出现顺序去重，保留首次出现的行内默认值） */
export function extractVarSpecs(text: string): ExtractedVarSpec[] {
  const found: ExtractedVarSpec[] = []
  const byName = new Map<string, ExtractedVarSpec>()
  for (const m of text.matchAll(VAR_RE)) {
    const name = m[1]
    const inlineDefault = m[2] !== undefined ? m[2].trim() : undefined
    const existing = byName.get(name)
    if (!existing) {
      const spec: ExtractedVarSpec =
        inlineDefault !== undefined ? { name, inlineDefault } : { name }
      byName.set(name, spec)
      found.push(spec)
    } else if (existing.inlineDefault === undefined && inlineDefault !== undefined) {
      existing.inlineDefault = inlineDefault
    }
  }
  return found
}

/** 从命令文本提取变量名（按出现顺序去重） */
export function extractVarNames(text: string): string[] {
  return extractVarSpecs(text).map((v) => v.name)
}

/**
 * 按命令文本重建变量表：保留同名变量的 defaultValue / required 等配置，
 * 新增的补默认项（带 {{var:default}} 时自动填入默认值），删掉的移除。
 */
export function syncCommandVariables(
  text: string,
  previous: CommandVariable[]
): CommandVariable[] {
  const byName = new Map(previous.map((v) => [v.name, v]))
  return extractVarSpecs(text).map(({ name, inlineDefault }) => {
    const existing = byName.get(name)
    if (existing) return existing
    const next: CommandVariable = { name, type: 'text', required: false }
    if (inlineDefault !== undefined) next.defaultValue = inlineDefault
    return next
  })
}

/** 渲染模板中的 {{var}} 与 {{var:default}} 占位符 */
export function renderCommandTemplate(
  template: string,
  values: Record<string, string>,
  variables: readonly CommandVariable[] = []
): string {
  const defaults = new Map<string, string>()
  for (const v of variables) {
    if (v.defaultValue !== undefined) defaults.set(v.name, v.defaultValue)
  }
  return template.replace(VAR_RE, (_, name: string, inlineDefault?: string) => {
    if (Object.prototype.hasOwnProperty.call(values, name) && values[name] !== undefined) {
      return values[name]
    }
    const declaredDefault = defaults.get(name)
    if (declaredDefault !== undefined) return declaredDefault
    if (inlineDefault !== undefined) return inlineDefault.trim()
    return ''
  })
}
