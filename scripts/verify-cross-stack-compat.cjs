/**
 * 主题令牌一致性静态守卫（单一 Tailwind 4 主线；TW3 已于 v2.8.0 退役）。
 *
 * 保留既有脚本名以兼容历史钩子与门禁调用；聚焦单一 TW4 主线的样式令牌口径：
 *   1. TS/TSX 颜色一律通过三通道变量 rgb(var(--c-*)) 消费，不直接写 var(--color-*)；
 *   2. TS/TSX 引用 var(--font-*) 时提供显式兜底字体链（或改用 font-mono 工具类）；
 *   3. 确认主线样式使用 Tailwind 4（不存在已退役的 tailwind.config.js）。
 *
 * 用法：node scripts/verify-cross-stack-compat.cjs
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const RENDERER_SRC = path.join(ROOT, 'src', 'renderer', 'src')

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const twSpec = pkg.devDependencies?.tailwindcss || pkg.dependencies?.tailwindcss || ''
const isTw4 = /^[^\d]*4\./.test(twSpec)

function walk(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(full, out)
    else if (/\.(ts|tsx|css)$/.test(ent.name)) out.push(full)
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

const files = walk(RENDERER_SRC)
const strippedByFile = new Map()

for (const file of files) {
  const raw = fs.readFileSync(file, 'utf8')
  const stripped = stripCommentsKeepLines(raw)
  strippedByFile.set(file, stripped)
}

const RAW_THEME_VAR_PREFIX = /^--(color|spacing|radius|text|animate)-/
const TW4_FONT_VAR = /^--font-/

const errors = []

if (!isTw4) {
  errors.push(`package.json 的 tailwindcss 应为 4.x 主线版本，当前为：${twSpec || '(缺失)'}`)
}
if (fs.existsSync(path.join(ROOT, 'tailwind.config.js'))) {
  errors.push('主线已切换为 Tailwind 4，不应保留遗留的 tailwind.config.js')
}

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/')
  const isCss = file.endsWith('.css')
  if (isCss) continue
  const lines = strippedByFile.get(file).split('\n')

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
        continue
      }
    }
  }
}

const lineLabel = `Tailwind 4 主线 (${twSpec})`
if (errors.length === 0) {
  console.log(`PASS verify-cross-stack-compat [${lineLabel}] (${files.length} 个文件，0 处令牌不规范)`)
  process.exit(0)
}

console.error(`FAIL verify-cross-stack-compat [${lineLabel}] 发现 ${errors.length} 处问题：`)
for (const err of errors) {
  console.error(`  - ${err}`)
}
process.exit(1)
