/**
 * 双栈兼容静态守卫（Tailwind 3 发布线 / Tailwind 4 实验线同源保护）。
 *
 * 历史教训：RemoteEditor.tsx 在实验库（TW4）直接写了 var(--color-panel) / var(--font-mono)，
 * 原样同步到发布库（TW3）后 tsc 与单测全绿，但运行时因为 TW3 没有 @theme 生成的 --color-*
 * 和 --font-mono，CodeMirror 行号栏背景退化为 transparent，横向滚动时正文穿透与行号重叠。
 *
 * 本脚本在两条线共用同一份逻辑：
 *   1. 双线通用：禁止在 src/renderer/src 的 TS/TSX 中引用 TW4 @theme 独有变量
 *      （--color-* / --spacing-* / --radius-* / --text-* / --animate-*），
 *      以及无回退链的 var(--font-*)；颜色一律用双库共有的 rgb(var(--c-*))。
 *   2. TW3 发布线追加：
 *      - 禁止出现 TW4 独有工具类（outline-hidden / rounded-xs / shadow-xs / bg-linear-* /
 *        inset-ring* / field-sizing-*）；
 *      - 校验 src/renderer/src 中所有无兜底的 var(--xxx) 都已在样式或脚本里定义。
 *
 * 用法：node scripts/verify-cross-stack-compat.cjs
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const RENDERER_SRC = path.join(ROOT, 'src', 'renderer', 'src')

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const twSpec = pkg.devDependencies?.tailwindcss || pkg.dependencies?.tailwindcss || ''
const isTw3 = /^[^\d]*3\./.test(twSpec)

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
const definedVars = new Set()

for (const file of files) {
  const raw = fs.readFileSync(file, 'utf8')
  const stripped = stripCommentsKeepLines(raw)
  strippedByFile.set(file, stripped)

  for (const m of stripped.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedVars.add(m[1])
  }
  for (const m of stripped.matchAll(/['"](--[a-zA-Z0-9_-]+)['"]/g)) {
    definedVars.add(m[1])
  }
}

const TW4_ONLY_VAR_PREFIX = /^--(color|spacing|radius|text|animate)-/
const TW4_FONT_VAR = /^--font-/
const TW4_ONLY_CLASS =
  /\b(outline-hidden|rounded-xs|shadow-xs|bg-linear-(?:to-[trbl]{1,2}|[0-9]+)|inset-ring(?:-[a-zA-Z0-9_/[\]-]+)?|field-sizing-(?:content|fixed))\b/g

const errors = []

for (const file of files) {
  const rel = path.relative(ROOT, file).replace(/\\/g, '/')
  const isCss = file.endsWith('.css')
  const lines = strippedByFile.get(file).split('\n')

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]
    const lineNo = idx + 1

    for (const m of line.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)\s*(,)?/g)) {
      const varName = m[1]
      const hasFallback = Boolean(m[2])

      if (!isCss && TW4_ONLY_VAR_PREFIX.test(varName)) {
        errors.push(
          `${rel}:${lineNo} 禁止在 TS/TSX 中使用 TW4 @theme 变量 var(${varName})，请改用 rgb(var(--c-*)) 或双库共有变量`
        )
        continue
      }
      if (!isCss && TW4_FONT_VAR.test(varName) && !hasFallback) {
        errors.push(
          `${rel}:${lineNo} var(${varName}) 在 TW3 发布库中未定义，请使用 font-mono 类或补全显式字体兜底链`
        )
        continue
      }
      if (isTw3 && !hasFallback && !varName.startsWith('--tw-') && !definedVars.has(varName)) {
        errors.push(
          `${rel}:${lineNo} TW3 发布库未定义 CSS 变量 var(${varName}) 且无兜底值`
        )
      }
    }

    if (isTw3) {
      for (const m of line.matchAll(TW4_ONLY_CLASS)) {
        errors.push(
          `${rel}:${lineNo} TW3 发布库禁止使用 TW4 独有工具类 "${m[1]}"`
        )
      }
    }
  }
}

const lineLabel = isTw3 ? `Tailwind 3 发布线 (${twSpec})` : `Tailwind 4 实验线 (${twSpec})`
if (errors.length === 0) {
  console.log(`PASS verify-cross-stack-compat [${lineLabel}] (${files.length} 个文件，0 处不兼容)`)
  process.exit(0)
}

console.error(`FAIL verify-cross-stack-compat [${lineLabel}] 发现 ${errors.length} 处跨栈不兼容：`)
for (const err of errors) {
  console.error(`  - ${err}`)
}
process.exit(1)
