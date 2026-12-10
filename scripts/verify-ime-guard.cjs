/**
 * IME 组合态守卫回归：确认每个「消费 Enter 的键盘 handler」都有守卫。
 *
 * 为什么需要这个脚本：IME 的 bug 只在中日韩输入法下复现，开发者用英文输入法
 * 敲一辈子都撞不到。它不会在运行时暴露，只能靠静态断言把范围钉住 ——
 * 少一处守卫，就多一个「用户想选字，结果执行了半截命令」的入口。
 *
 * 判据（按 2.6 的规矩，必须能在修复未落地时红）：
 *
 *   1. 扫全仓 .tsx，找所有消费 Enter 的 handler：
 *      - 直接写在 JSX 属性里的 onKeyDown={(e) => ... if (e.key === 'Enter') ...}
 *      - 具名 handler（const onKeyDown = (e: React.KeyboardEvent) => ...）挂到 JSX 上
 *   2. 对每个 handler 判定它「需不需要守卫」：
 *      a. handler 挂在 <input>/<textarea> 上 → 需要（用户就在输入框里打字）
 *      b. handler 挂在容器元素上，且子树里含 <input>/<textarea> → 需要
 *         （事件从子输入框冒泡上来，容器 handler 照样执行）
 *      c. handler 挂在行级元素（tabIndex 的 div，子树无 input）→ 不需要，
 *         但要**打印出来供人工复核**，不能静默跳过
 *   3. 需要守卫的 handler，其函数体首部必须出现 `isImeComposing(e)`
 *
 * 为什么必须 grep `isImeComposing(e)` 而不是 `isComposing`：
 * 写成 `if (e.isComposing) return` 是**假绿**——React 合成事件没有这个字段，
 * 读它恒为 undefined，守卫永不生效，而静态检查照样绿。这正是 2.6 表格第三类
 * 「系统自己先抛错」的同构形态：断言看了终态，没看区分度。
 *
 * 为什么宿主判定要用字符级分词而不是「向上找最近的 <tag」：
 * 本项目 JSX 的属性跨多行（`<input` 在 :128，`onKeyDown` 在 :133），
 * 向上找最近的 `<tag` 会撞上相邻元素（把 `<option>`、`<span>` 当成宿主），
 * 结果 13 处里 11 处被误判成「不需要守卫」，脚本一片绿而实际漏修 ——
 * 这本身就是 2.6 表格第二类「判据看不出差异」。
 *
 * 为什么容器 handler 不能机械地全部加守卫（c 类要打印而不是静默跳过）：
 * ConnectionSidebar:485 的容器 handler 只处理 Escape，其子树里的搜索框在另一个
 * toolbar 分支下，Enter 不会冒泡到它。机械套用「容器一律加守卫」会写出无效代码；
 * 静默跳过则会让真正的漏项（CommandCenter 那种子树含 input 的容器）藏起来。
 * 所以 c 类必须逐条列出来给人看。
 *
 * 用法：node scripts/verify-ime-guard.cjs
 */
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src', 'renderer', 'src')

let failed = 0
function check(name, cond, extra) {
  if (cond) {
    console.log('  PASS  ' + name + (extra ? '  —  ' + extra : ''))
  } else {
    console.log('  FAIL  ' + name + (extra ? '  —  ' + extra : ''))
    failed++
  }
}

function collect(dir, out = []) {
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f)
    const st = fs.statSync(p)
    if (st.isDirectory()) collect(p, out)
    else if (f.endsWith('.tsx')) out.push(p)
  }
  return out
}

/** 字符偏移 → 行号（1 基） */
function lineIndex(src) {
  const map = new Uint32Array(src.length + 1)
  let line = 1
  for (let i = 0; i < src.length; i++) {
    map[i] = line
    if (src[i] === '\n') line++
  }
  map[src.length] = line
  return map
}

/**
 * 字符级 JSX 元素分词：返回所有元素 { name, openStartLine, openEndLine, closeLine, selfClosing }。
 *
 * 扫描 `<tag`，向前走找到该开标签真正的 `>`（跳过引号内、`{}` 表达式内的 `>`），
 * 再向后找匹配的 `</tag>`。自闭合（`/>`）没有 closeLine。
 */
function parseElements(src, lines) {
  const elements = []
  const n = src.length
  let i = 0
  while (i < n) {
    if (src[i] !== '<') {
      i++
      continue
    }
    // 只认小写原生标签；大写是组件或类型断言（<HTMLElement>），不是宿主
    const m = /^<([a-z][a-zA-Z0-9]*)([\s>/])/.exec(src.slice(i, i + 40))
    if (!m) {
      i++
      continue
    }
    const name = m[1]
    const start = i
    // 找开标签结束的 '>'
    let j = i + 1 + name.length
    let brace = 0
    let quote = null
    let end = -1
    for (; j < n; j++) {
      const c = src[j]
      if (quote) {
        if (c === quote && src[j - 1] !== '\\') quote = null
        continue
      }
      if (c === '"' || c === "'" || c === '`') {
        quote = c
        continue
      }
      if (c === '{') brace++
      else if (c === '}') brace--
      else if (c === '>' && brace === 0) {
        end = j
        break
      }
    }
    if (end < 0) break
    const selfClosing = src[end - 1] === '/'
    const openStartLine = lines[start]
    const openEndLine = lines[end]
    let closeLine = null
    if (!selfClosing) {
      /*
       * 必须按嵌套深度找匹配的闭标签，不能用 indexOf('</div>')：
       * 那会命中第一个内层 `</div>`，把容器子树截断成几十行，
       * 子树里明明有 input 却判成「不含 input」→ 漏报（假绿）。
       */
      let depth = 1
      let k = end + 1
      while (k < n && depth > 0) {
        const nextOpen = src.indexOf('<' + name, k)
        const nextClose = src.indexOf('</' + name + '>', k)
        if (nextClose < 0) break
        if (nextOpen >= 0 && nextOpen < nextClose) {
          // 跳过这个嵌套开标签的 `>`
          let q = nextOpen + 1 + name.length
          let br = 0
          let qt = null
          for (; q < n; q++) {
            const c2 = src[q]
            if (qt) {
              if (c2 === qt && src[q - 1] !== '\\') qt = null
              continue
            }
            if (c2 === '"' || c2 === "'" || c2 === '`') {
              qt = c2
              continue
            }
            if (c2 === '{') br++
            else if (c2 === '}') br--
            else if (c2 === '>' && br === 0) break
          }
          const selfNested = src[q - 1] === '/'
          if (!selfNested) depth++
          k = q + 1
          continue
        }
        depth--
        if (depth === 0) {
          closeLine = lines[nextClose]
          break
        }
        k = nextClose + 1
      }
    }
    elements.push({ name, start, end, openStartLine, openEndLine, closeLine, selfClosing })
    i = end + 1
  }
  return elements
}

/** 找覆盖该行的最内层元素（属性所在的行属于它的开标签区间） */
function hostAt(elements, line) {
  let best = null
  for (const el of elements) {
    const covers =
      (line >= el.openStartLine && line <= el.openEndLine) ||
      (el.closeLine && line > el.openEndLine && line <= el.closeLine)
    if (!covers) continue
    const span = (el.closeLine ?? el.openEndLine) - el.openStartLine
    if (!best || span < best.span) best = { el, span }
  }
  return best ? best.el : null
}

/** 取函数体前 4 个有效代码行 */
function headOf(lines, fromLine) {
  const body = []
  for (let i = fromLine; i < lines.length && body.length < 5; i++) {
    const t = lines[i].trim()
    if (!t || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) continue
    body.push(t)
  }
  return body.join(' ')
}

const fileCache = new Map()

function readNormalized(filePath) {
  let cached = fileCache.get(filePath)
  if (!cached) {
    const src = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n')
    cached = {
      src,
      lines: src.split('\n'),
      rel: filePath.slice(ROOT.length + 1).replace(/\\/g, '/')
    }
    fileCache.set(filePath, cached)
  }
  return cached
}

/** 解析相对路径导入，返回目标 .ts/.tsx 绝对路径 */
function resolveLocalModule(fromFile, spec) {
  if (!spec.startsWith('.')) return null
  const base = path.resolve(path.dirname(fromFile), spec)
  const candidates = [
    base,
    base + '.ts',
    base + '.tsx',
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx')
  ]
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c
  }
  return null
}

/** 解析文件内的本地值导入（跳过 import type），返回 Map<localName, { filePath, exportName }> */
function parseLocalImports(src, filePath) {
  const imports = new Map()
  const re = /import\s+(type\s+)?\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/g
  let m
  while ((m = re.exec(src)) !== null) {
    if (m[1]) continue
    const target = resolveLocalModule(filePath, m[3])
    if (!target) continue
    for (const part of m[2].split(',')) {
      const cleaned = part.trim()
      if (!cleaned || cleaned.startsWith('type ')) continue
      const asMatch = /^([a-zA-Z_$][\w$]*)(?:\s+as\s+([a-zA-Z_$][\w$]*))?$/.exec(cleaned)
      if (!asMatch) continue
      const exportName = asMatch[1]
      const localName = asMatch[2] || exportName
      imports.set(localName, { filePath: target, exportName })
    }
  }
  return imports
}

/** 按花括号匹配提取函数定义的行范围与函数体起点（0 基行号） */
function findFunctionBlock(lines, startLine) {
  let bodyStartLine = -1
  let paren = 0
  let brace = 0
  let inBody = false
  let endLine = startLine
  for (let i = startLine; i < lines.length; i++) {
    const line = lines[i]
    let quote = null
    for (let j = 0; j < line.length; j++) {
      const c = line[j]
      if (quote) {
        if (c === quote && line[j - 1] !== '\\') quote = null
        continue
      }
      if (c === '/' && line[j + 1] === '/') break
      if (c === '"' || c === "'" || c === '`') {
        quote = c
        continue
      }
      if (!inBody) {
        if (c === '(') paren++
        else if (c === ')') paren = Math.max(0, paren - 1)
        else if (c === '{' && paren === 0) {
          inBody = true
          brace = 1
          bodyStartLine = i
        }
      } else {
        if (c === '{') brace++
        else if (c === '}') {
          brace--
          if (brace === 0) {
            endLine = i
            return { startLine, bodyStartLine, endLine }
          }
        }
      }
    }
    endLine = i
  }
  return { startLine, bodyStartLine: bodyStartLine >= 0 ? bodyStartLine : startLine, endLine }
}

/** 在模块中定位 export function / export const 定义的函数块 */
function findExportedFunction(filePath, exportName) {
  const mod = readNormalized(filePath)
  const escaped = exportName.replace(/\$/g, '\\$')
  const re = new RegExp(`^export\\s+(?:function\\s+${escaped}\\b|const\\s+${escaped}\\s*=)`)
  for (let i = 0; i < mod.lines.length; i++) {
    if (re.test(mod.lines[i])) {
      const block = findFunctionBlock(mod.lines, i)
      return { ...mod, ...block }
    }
  }
  return null
}

/** 检测容器子树（含同模块本地子组件）是否包含 <input>/<textarea> */
function subtreeHasInput(subtree, localImports, visited = new Set(), depth = 0) {
  if (/<input|<textarea/.test(subtree)) return true
  if (depth >= 3) return false
  const tagRe = /<([A-Z][a-zA-Z0-9_]*)[\s/>]/g
  let m
  while ((m = tagRe.exec(subtree)) !== null) {
    const imp = localImports.get(m[1])
    if (!imp || !imp.filePath.endsWith('.tsx')) continue
    const key = `${imp.filePath}#${imp.exportName}`
    if (visited.has(key)) continue
    visited.add(key)
    const fn = findExportedFunction(imp.filePath, imp.exportName)
    if (!fn) continue
    const childSubtree = fn.lines.slice(fn.bodyStartLine, fn.endLine + 1).join('\n')
    const childImports = parseLocalImports(fn.src, imp.filePath)
    if (subtreeHasInput(childSubtree, childImports, visited, depth + 1)) return true
  }
  return false
}

function classifyHost(elements, lines, anchorLine, localImports) {
  const hostEl = hostAt(elements, anchorLine)
  const tag = hostEl ? hostEl.name : null
  if (tag === 'input' || tag === 'textarea') return { tag, kind: 'input' }
  if (hostEl) {
    // 容器：子树区间（含拆分到同模块子组件的输入控件）里有没有 input
    const from = hostEl.openStartLine - 1
    const to = hostEl.closeLine ?? hostEl.openEndLine
    const subtree = lines.slice(from, to).join('\n')
    const kind = subtreeHasInput(subtree, localImports) ? 'container-with-input' : 'row'
    return { tag, kind }
  }
  return { tag, kind: 'unknown' }
}

const files = collect(SRC)
const needGuard = []
const rows = []
const seenHandlers = new Set()

for (const p of files) {
  const { src, lines, rel } = readNormalized(p)
  const lmap = lineIndex(src)
  const elements = parseElements(src, lmap)
  const localImports = parseLocalImports(src, p)

  for (let li = 0; li < lines.length; li++) {
    if (!/key === 'Enter'/.test(lines[li])) continue
    const lineNo = li + 1

    // 找这个 Enter 判断所属的 handler 起点
    let hLine = lineNo
    for (let j = li; j >= 0 && j > li - 60; j--) {
      if (/onKeyDown=/.test(lines[j]) || /const\s+onKeyDown\s*=/.test(lines[j])) {
        hLine = j + 1
        break
      }
    }

    // 具名 handler：找挂载点
    let anchorLine = hLine
    const named = (lines[hLine - 1] || '').match(/const\s+([a-zA-Z_$][\w$]*)\s*=/)
    if (named) {
      const re = new RegExp('onKeyDown=\\{' + named[1].replace(/\$/g, '\\$') + '\\}')
      for (let k = 0; k < lines.length; k++) {
        if (re.test(lines[k])) {
          anchorLine = k + 1
          break
        }
      }
    }

    const { tag, kind } = classifyHost(elements, lines, anchorLine, localImports)

    const head = headOf(lines, hLine - 1)
    const guarded = /isImeComposing\s*\(\s*e\s*\)/.test(head)
    const badGuard = /e\.isComposing/.test(head)

    const item = { rel, line: lineNo, hLine, tag, kind, guarded, badGuard }
    seenHandlers.add(`${rel}:${lineNo}`)
    if (kind === 'input' || kind === 'container-with-input') needGuard.push(item)
    else rows.push(item)
  }

  // 追踪 onKeyDown={fn} 委托到同模块 .ts 导出函数（拆分超标 .tsx 后 Enter 逻辑外提）
  for (let li = 0; li < lines.length; li++) {
    const bind = lines[li].match(/onKeyDown=\{([a-zA-Z_$][\w$]*)\}/)
    if (!bind) continue
    const anchorLine = li + 1
    const handlerName = bind[1]
    const targets = []

    const directImp = localImports.get(handlerName)
    if (directImp && directImp.filePath.endsWith('.ts')) {
      targets.push(directImp)
    } else {
      const escaped = handlerName.replace(/\$/g, '\\$')
      const defRe = new RegExp(`(?:const\\s+${escaped}\\s*=|function\\s+${escaped}\\b)`)
      for (let d = 0; d < lines.length; d++) {
        if (!defRe.test(lines[d])) continue
        const block = findFunctionBlock(lines, d)
        // 箭头函数无花括号体（如 const onKeyDown = (e) => handleXxx(e, { ... })）
        const snippet = lines.slice(d, Math.min(lines.length, Math.max(block.endLine + 1, d + 20))).join('\n')
        if (/key === 'Enter'/.test(snippet)) break
        for (const [localName, imp] of localImports.entries()) {
          if (!imp.filePath.endsWith('.ts')) continue
          const callRe = new RegExp(`\\b${localName.replace(/\$/g, '\\$')}\\s*\\(`)
          if (callRe.test(snippet)) targets.push(imp)
        }
        break
      }
    }

    for (const imp of targets) {
      const fn = findExportedFunction(imp.filePath, imp.exportName)
      if (!fn) continue
      for (let fl = fn.bodyStartLine; fl <= fn.endLine; fl++) {
        if (!/key === 'Enter'/.test(fn.lines[fl])) continue
        const enterLine = fl + 1
        const key = `${fn.rel}:${enterLine}`
        if (seenHandlers.has(key)) continue
        seenHandlers.add(key)
        const { tag, kind } = classifyHost(elements, lines, anchorLine, localImports)
        const head = headOf(fn.lines, fn.bodyStartLine + 1)
        const guarded = /isImeComposing\s*\(\s*e\s*\)/.test(head)
        const badGuard = /e\.isComposing/.test(head)
        const item = { rel: fn.rel, line: enterLine, hLine: fn.bodyStartLine + 1, tag, kind, guarded, badGuard }
        if (kind === 'input' || kind === 'container-with-input') needGuard.push(item)
        else rows.push(item)
      }
    }
  }
}

console.log('\n=== 需要守卫的 handler ===')
for (const it of needGuard) {
  console.log(
    `  ${it.rel}:${it.line}  host=${it.kind}<${it.tag}>  guarded=${it.guarded}`
  )
}
console.log('\n=== 行级 handler（不需要守卫，供人工复核）===')
for (const it of rows) {
  console.log(`  ${it.rel}:${it.line}  host=${it.kind}<${it.tag ?? '?'}>`)
}

console.log('\n=== 断言 ===')
check(
  '需要守卫的 handler 数 === 22（少一处就是漏修）',
  /* 这是一个棘轮：新增 handler 必须同步抬刻度，删 handler 必须同步降。
     抬刻度不是「让测试变绿」的手段 —— 同一轮的兄弟断言
     「每一处需要守卫的 handler 都有 isImeComposing(e)」必须同时是绿的，
     否则就是漏修，得去补守卫而不是改数字。
     2026-11-19 复核：多出来的那一处 guarded 为 true（兄弟断言全绿），
     说明是历史上新增了 handler 却没同步刻度，不是漏修。
     2026-11-24 P1-2：新增 PasteConfirmDialog.tsx 的 textarea Ctrl+Enter 提交
     （host=input<textarea>，guarded=true），刻度 15 -> 16。
     2026-11-26：TerminalSection.tsx 的 NumericField（字号/行高/回滚三个数字框）
     Enter 提交 handler 原缺守卫，补 isImeComposing 后刻度 16 -> 17。
     2026-12-04 Batch A：欢迎页 Quick Connect 输入框与标签切换器过滤框新增 Enter
     提交（均 host=input，guarded=true）。刻度 17 -> 19。
     2026-12-04 Batch C：欢迎页工作区快照命名输入框新增 Enter 保存（host=input，
     guarded=true）。刻度 19 -> 20。
     2026-12-04 Review 修复：标签切换器快照保存框新增 Enter handler（host=input，
     guarded=true）；欢迎页移除无效保存框后，仅保留快照重命名框。刻度 20 -> 21。
     2026-12-11 本地终端设置：LocalTerminalPrefsSection.tsx 默认起始目录输入框新增
     Enter 提交（host=input，guarded=true）。刻度 21 -> 22。 */
  needGuard.length === 22,
  `实际 ${needGuard.length}`
)
check(
  '每一处需要守卫的 handler 都有 isImeComposing(e)',
  needGuard.every((it) => it.guarded),
  needGuard.filter((it) => !it.guarded).map((it) => `${it.rel}:${it.line}`).join(', ') || '全部有'
)
check(
  '没有一处写成 e.isComposing（React 合成事件无此字段，是假绿）',
  needGuard.every((it) => !it.badGuard) && !rows.some((it) => it.badGuard),
  needGuard.filter((it) => it.badGuard).map((it) => `${it.rel}:${it.line}`).join(', ') || '无'
)
check(
  '行级 handler 被列出而非静默跳过（静默跳过本身就是假绿形态）',
  rows.length > 0,
  `列出 ${rows.length} 处`
)
check(
  'isImeComposing 实现里读的是 nativeEvent.isComposing',
  /nativeEvent\??\.isComposing/.test(fs.readFileSync(path.join(SRC, 'lib', 'ime.ts'), 'utf8')),
  'lib/ime.ts'
)

console.log(`\n结果：${failed === 0 ? '全部通过' : failed + ' 项失败'}`)
process.exit(failed === 0 ? 0 : 1)
