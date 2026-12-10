/**
 * 主题令牌一致性静态守卫（Tailwind 4 主线）。
 *
 * 聚焦 TS/TSX 中的样式令牌写法：
 *   1. 颜色一律通过三通道变量 rgb(var(--c-*)) 消费，不直接写 @theme 变量（如 var(--color-*)）；
 *   2. 引用 var(--font-*) 时必须提供显式兜底字体链（或改用 font-mono 工具类）。
 *
 * 用法：node scripts/verify-theme-tokens.cjs
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const RENDERER_SRC = path.join(ROOT, 'src', 'renderer', 'src')

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(ent.name)) out.push(full)
  }
  return out
}

/** 保留换行数的注释剥离，确保报错行号与源文件逐行对齐 */
function stripCommentsKeepLines(src) {
  let out = ''
  let i = 0
  const n = src.length
  let quote = ''
  while (i < n) {
    const ch = src[i]
    const next = src[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < n) {
        out += src[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = ''
      i++
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < n && src[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n'
        i++
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

const RAW_THEME_VAR_PREFIX = /^--(color|spacing|radius|text|animate)-/
const TW4_FONT_VAR = /^--font-/

const files = walk(RENDERER_SRC)
const errors = []

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/')
  const lines = stripCommentsKeepLines(fs.readFileSync(file, 'utf8')).split('\n')

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    const lineNo = idx + 1

    for (const m of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(,)?/g)) {
      const varName = m[1]
      const hasFallback = Boolean(m[2])

      if (RAW_THEME_VAR_PREFIX.test(varName)) {
        errors.push(
          `${rel}:${lineNo} 禁止在 TS/TSX 中直接消费 @theme 变量 var(${varName})，请改用 rgb(var(--c-*)) 令牌`
        )
        continue
      }
      if (TW4_FONT_VAR.test(varName) && !hasFallback) {
        errors.push(
          `${rel}:${lineNo} var(${varName}) 缺少字体兜底链，请使用 font-mono 类或补全显式兜底`
        )
      }
    }
  }
}

if (errors.length === 0) {
  console.log(`PASS verify-theme-tokens (${files.length} 个文件，0 处令牌不规范)`)
  process.exit(0)
}

console.error(`FAIL verify-theme-tokens 发现 ${errors.length} 处问题：`)
for (const err of errors) {
  console.error(`  - ${err}`)
}
process.exit(1)
