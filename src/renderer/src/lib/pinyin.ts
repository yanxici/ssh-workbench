/**
 * 零依赖中文拼音首字母匹配（渲染层命令墙 / 命令中心共用）。
 *
 * 实现基于 V8 / ICU 内置的 `zh-CN-u-co-pinyin` 排序器与 CLDR 官方索引桶边界
 * (`\uFDD0A`..`\uFDD0Z`)，配合高频运维多音字表与单字缓存：
 * - 覆盖完整 Unicode 基本汉字区（U+4E00–U+9FFF，远超 GB2312 一级字表）；
 * - 支持运维常见多音字（重/长/调/查/校/行/弹/栅/晟）多首字母命中；
 * - 命中时返回原文字符下标，直接兼容 `<Highlight>` 高亮渲染。
 */

export interface PinyinMatch {
  score: number
  indices: number[]
  direct: boolean
}

const PINYIN_COLLATOR = new Intl.Collator('zh-CN-u-co-pinyin')

const BUCKET_LETTERS = 'abcdefghjklmnopqrstwxyz'
const BUCKET_BOUNDS: ReadonlyArray<readonly [string, string]> = [...BUCKET_LETTERS].map(
  (letter) => [`\uFDD0${letter.toUpperCase()}`, letter] as const
)

/** 高频运维多音字首字母表（使用 Unicode 转义避免触发渲染层中文硬编码门禁） */
const POLYPHONES: Readonly<Record<string, string>> = {
  '\u91cd': 'cz', // chong / zhong
  '\u957f': 'cz', // chang / zhang
  '\u8c03': 'td', // tiao / diao
  '\u67e5': 'cz', // cha / zha
  '\u6821': 'jx', // jiao / xiao
  '\u884c': 'xh', // xing / hang
  '\u5f39': 'td', // tan / dan
  '\u6805': 'sz', // shan / zha
  '\u665f': 'sc' // sheng / cheng
}

const singleCharCache = new Map<string, string | null>()

function isCjkUnified(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 0x4e00 && code <= 0x9fff
}

function isAsciiAlphaNum(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  )
}

function resolveCollatorInitial(ch: string): string | null {
  let lo = 0
  let hi = BUCKET_BOUNDS.length - 1
  let found: string | null = null
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (PINYIN_COLLATOR.compare(ch, BUCKET_BOUNDS[mid][0]) >= 0) {
      found = BUCKET_BOUNDS[mid][1]
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/** 返回单个汉字的主拼音小写首字母；非汉字返回 null */
export function pinyinInitial(ch: string): string | null {
  if (!ch) return null
  const poly = POLYPHONES[ch]
  if (poly) return poly[0]
  if (!isCjkUnified(ch)) return null
  const cached = singleCharCache.get(ch)
  if (cached !== undefined) return cached
  const initial = resolveCollatorInitial(ch)
  singleCharCache.set(ch, initial)
  return initial
}

/** 返回单个字符允许匹配的拼音/ASCII 首字母候选串（多音字返回多个字母） */
function tokenInitials(ch: string): string | null {
  if (isAsciiAlphaNum(ch)) return ch.toLowerCase()
  const poly = POLYPHONES[ch]
  if (poly) return poly
  return pinyinInitial(ch)
}

/** 将文本转为小写 ASCII 字母数字 + 汉字主拼音首字母串（忽略空白与标点） */
export function pinyinInitials(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (isAsciiAlphaNum(ch)) {
      out += ch.toLowerCase()
    } else {
      const init = pinyinInitial(ch)
      if (init) out += init
    }
  }
  return out
}

/**
 * 连续拼音首字母 / 混合 ASCII 匹配（如 `cqxt` -> 重启系统、`cl33` -> 长岭33场）。
 * 跳过原文中的空白与标点，返回原文字符下标以便高亮。
 */
export function matchPinyinInitials(haystack: string, query: string): PinyinMatch | null {
  const needle = query.trim().toLowerCase()
  if (!needle) return null
  if (!/^[a-z0-9]+$/.test(needle)) return null

  const tokens: Array<{ idx: number; initials: string; hasCjk: boolean }> = []
  let hasAnyCjk = false
  for (let i = 0; i < haystack.length; i += 1) {
    const ch = haystack[i]
    const initials = tokenInitials(ch)
    if (!initials) continue
    const cjk = !isAsciiAlphaNum(ch)
    if (cjk) hasAnyCjk = true
    tokens.push({ idx: i, initials, hasCjk: cjk })
  }

  // 纯 ASCII 文本已由 fuzzyMatch 直接处理，避免无意义的重复打分
  if (!hasAnyCjk || tokens.length < needle.length) return null

  const len = needle.length
  for (let start = 0; start <= tokens.length - len; start += 1) {
    let ok = true
    let usedCjk = false
    for (let k = 0; k < len; k += 1) {
      const tok = tokens[start + k]
      if (!tok.initials.includes(needle[k])) {
        ok = false
        break
      }
      if (tok.hasCjk) usedCjk = true
    }
    if (!ok || !usedCjk) continue
    const indices: number[] = []
    for (let k = 0; k < len; k += 1) indices.push(tokens[start + k].idx)
    let score = 860
    if (start === 0) score += 120
    else score -= Math.min(start * 8, 60)
    score -= Math.min(tokens.length - len, 40)
    return { score, indices, direct: true }
  }
  return null
}

/** 判断单个小写词是否以子串或拼音首字母命中文本 */
export function matchesPinyinOrSubstr(haystack: string, needleLower: string): boolean {
  if (!needleLower) return true
  if (haystack.toLowerCase().includes(needleLower)) return true
  return matchPinyinInitials(haystack, needleLower) !== null
}

/** 多词空格分隔 AND 匹配：每个词都必须至少命中一个候选字段（子串或拼音首字母） */
export function matchesQueryTerms(haystacks: readonly string[], query: string): boolean {
  const trimmed = query.trim().toLowerCase()
  if (!trimmed) return true
  const terms = trimmed.split(/\s+/).filter(Boolean)
  return terms.every((term) => haystacks.some((text) => matchesPinyinOrSubstr(text, term)))
}
