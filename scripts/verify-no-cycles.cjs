/**
 * 模块循环依赖门禁。
 *
 * 为什么不用正则扫 import：本项目同时存在相对路径、`@/`（renderer/src）
 * 与 `@shared/`（shared）三种写法，正则很容易漏掉别名或把注释里的
 * import 当真。这里用 TypeScript 的 AST 取真实 import/export 声明。
 *
 * 规则：
 *  - 解析相对路径 + `@/` + `@shared/`；
 *  - `import type` / `export type` / 全部具名 specifier 都是 type 的导入
 *    不计边（编译后不存在，不会参与运行时初始化）；
 *  - `src/shared`、`src/preload`、`src/main`、`src/renderer/src/stores`
 *    强断言 0 环；
 *  - 整个 `src/renderer/src` 也扫描：0 环则一并强断言，否则列出历史环。
 *
 * 用法：node scripts/verify-no-cycles.cjs
 */
const fs = require('fs')
const path = require('path')
const ts = require('typescript')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'src')
const RENDERER = path.join(SRC, 'renderer', 'src')

const STRONG_ROOTS = [
  path.join(SRC, 'shared'),
  path.join(SRC, 'preload'),
  path.join(SRC, 'main'),
  path.join(RENDERER, 'stores')
]

const SKIP_DIRS = new Set(['node_modules', 'dist', 'out', '.tsc-verify'])

function walk(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walk(path.join(dir, entry.name), acc)
      continue
    }
    if (!/\.(ts|tsx)$/.test(entry.name)) continue
    if (entry.name.endsWith('.d.ts')) continue
    acc.push(path.join(dir, entry.name))
  }
  return acc
}

function resolveSpecifier(fromFile, spec) {
  let base
  if (spec.startsWith('@/')) {
    base = path.join(RENDERER, spec.slice(2))
  } else if (spec.startsWith('@shared/')) {
    base = path.join(SRC, 'shared', spec.slice(8))
  } else if (spec.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), spec)
  } else {
    return null
  }
  const candidates = [
    base,
    base + '.ts',
    base + '.tsx',
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx')
  ]
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return path.resolve(candidate)
    } catch {
      /* 不存在，继续试下一个 */
    }
  }
  return null
}

function isTypeOnlyImport(node) {
  if (node.importClause?.isTypeOnly) return true
  const bindings = node.importClause?.namedBindings
  if (!bindings || !ts.isNamedImports(bindings)) return false
  if (bindings.elements.length === 0) return false
  return bindings.elements.every((el) => el.isTypeOnly)
}

function importsOf(file) {
  const text = fs.readFileSync(file, 'utf8')
  const sf = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const specs = []
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      // import 'x' 是副作用导入，必须算边；带 clause 的才判断 type-only
      if (!node.importClause || !isTypeOnlyImport(node)) specs.push(node.moduleSpecifier.text)
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      !node.isTypeOnly
    ) {
      specs.push(node.moduleSpecifier.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return specs
}

const files = [...walk(SRC)]
const fileSet = new Set(files.map((f) => path.resolve(f)))
const graph = new Map()
for (const file of files) {
  const resolved = new Set()
  for (const spec of importsOf(file)) {
    const target = resolveSpecifier(file, spec)
    if (target && fileSet.has(target)) resolved.add(target)
  }
  graph.set(path.resolve(file), [...resolved])
}

/** Tarjan 强连通分量 */
function stronglyConnected(graphMap) {
  let index = 0
  const stack = []
  const onStack = new Set()
  const indices = new Map()
  const low = new Map()
  const result = []

  const strong = (v) => {
    indices.set(v, index)
    low.set(v, index)
    index++
    stack.push(v)
    onStack.add(v)
    for (const w of graphMap.get(v) ?? []) {
      if (!indices.has(w)) {
        strong(w)
        low.set(v, Math.min(low.get(v), low.get(w)))
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), indices.get(w)))
      }
    }
    if (low.get(v) === indices.get(v)) {
      const component = []
      let w
      do {
        w = stack.pop()
        onStack.delete(w)
        component.push(w)
      } while (w !== v)
      result.push(component)
    }
  }

  for (const v of graphMap.keys()) {
    if (!indices.has(v)) strong(v)
  }
  return result
}

const components = stronglyConnected(graph).filter((component) => {
  if (component.length > 1) return true
  const only = component[0]
  return (graph.get(only) ?? []).includes(only)
})

const rel = (file) => path.relative(ROOT, file).replace(/\\/g, '/')
const under = (file, root) => {
  const r = path.relative(root, file)
  return r !== '' && !r.startsWith('..') && !path.isAbsolute(r)
}

let fail = 0
let pass = 0
function check(name, ok, detail = '') {
  if (ok) {
    pass++
    console.log(`  ok   ${name}`)
  } else {
    fail++
    console.log(`  FAIL ${name}${detail ? ' -> ' + detail : ''}`)
  }
}

console.log(`扫描 ${graph.size} 个模块，发现 ${components.length} 组循环`)
console.log('')

for (const root of STRONG_ROOTS) {
  const bad = components.filter((component) => component.some((file) => under(file, root)))
  check(
    `${rel(root)} 0 环`,
    bad.length === 0,
    bad.map((c) => c.map(rel).join(' <-> ')).join(' | ')
  )
}

const rendererCycles = components.filter((component) =>
  component.every((file) => under(file, RENDERER))
)
if (rendererCycles.length === 0) {
  check('src/renderer/src 0 环', true)
} else {
  console.log(`  info src/renderer/src 有 ${rendererCycles.length} 组非 store 历史循环（不判退出码）`)
  for (const cycle of rendererCycles) {
    console.log('       ' + cycle.map(rel).join(' <-> '))
  }
}

console.log('')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
