// 变更粒度预算检查：防止单次提交塞入过多源码改动，促使重构与功能修改分步提交。
// 统计范围：src 下 .ts/.tsx 与 native/crates 下 .rs（排除 .d.ts、测试脚本、文档、构建产物）
// 默认预算：源码新增行（insertions）≤ 500 且 改动源码文件数 ≤ 10（纯删除重构不罚分）
//
// 用法：
//   node scripts/check-diff-budget.cjs                       # 对比 HEAD（工作区 + 暂存区）
//   node scripts/check-diff-budget.cjs --staged              # 仅统计暂存区（pre-commit 用）
//   node scripts/check-diff-budget.cjs --base=HEAD~1         # 对比指定 ref
//   node scripts/check-diff-budget.cjs --max-lines=800 --max-files=15
//   node scripts/check-diff-budget.cjs --refactor            # 纯文件拆分/移动放宽上限
//   node scripts/check-diff-budget.cjs --warn-only           # 超标仅输出 WARNING，返回 0
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const DEFAULT_MAX_LINES = 500
const DEFAULT_MAX_FILES = 10
const REFACTOR_MAX_LINES = 1000
const REFACTOR_MAX_FILES = 20
const SKIP_DIRS = new Set(['node_modules', 'target', 'out', '.tsc-verify', '.git'])

function toPosix(p) {
  return String(p || '').replace(/\\/g, '/').replace(/^\.\//, '')
}

/** 解析 git --numstat 中的重命名路径（如 `src/{a => b}/c.ts` 或 `old.ts => new.ts`） */
function normalizeDiffPath(rawPath) {
  const trimmed = rawPath.trim()
  if (!trimmed.includes(' => ')) return toPosix(trimmed)
  const braceRe = /\{[^{}]* => ([^{}]*)\}/g
  if (braceRe.test(trimmed)) {
    return toPosix(trimmed.replace(braceRe, '$1').replace(/\/+/g, '/'))
  }
  const parts = trimmed.split(' => ')
  return toPosix(parts[parts.length - 1])
}

function isSourceFile(relPath) {
  const rel = toPosix(relPath)
  const parts = rel.split('/')
  for (let i = 0; i < parts.length - 1; i++) {
    if (SKIP_DIRS.has(parts[i]) || /^dist/.test(parts[i])) return false
  }
  if (rel.endsWith('.d.ts')) return false
  return /^src\/.+\.(ts|tsx)$/.test(rel) || /^native\/crates\/.+\.rs$/.test(rel)
}

function parseNumstat(stdout) {
  const files = []
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    if (!raw.trim()) continue
    const cols = raw.split('\t')
    if (cols.length < 3) continue
    const ins = cols[0] === '-' ? 0 : Number(cols[0]) || 0
    const del = cols[1] === '-' ? 0 : Number(cols[1]) || 0
    const filePath = normalizeDiffPath(cols.slice(2).join('\t'))
    files.push({ path: filePath, insertions: ins, deletions: del })
  }
  return files
}

/**
 * 纯函数评估变更预算，供单元测试直接调用。
 *
 * @param {{ files: Array<{ path: string, insertions: number, deletions?: number }> }} stats
 * @param {{ maxLines?: number, maxFiles?: number, warnOnly?: boolean }} [limits]
 */
function evaluateDiffBudget(stats, limits = {}) {
  const maxLines = Number.isFinite(limits.maxLines) ? limits.maxLines : DEFAULT_MAX_LINES
  const maxFiles = Number.isFinite(limits.maxFiles) ? limits.maxFiles : DEFAULT_MAX_FILES
  const warnOnly = Boolean(limits.warnOnly)

  const allFiles = Array.isArray(stats && stats.files) ? stats.files : []
  const sourceFiles = allFiles.filter((f) => isSourceFile(f.path))
  const ignoredCount = allFiles.length - sourceFiles.length
  const filesChanged = sourceFiles.length
  const insertions = sourceFiles.reduce((sum, f) => sum + (Number(f.insertions) || 0), 0)
  const deletions = sourceFiles.reduce((sum, f) => sum + (Number(f.deletions) || 0), 0)

  const violations = []
  if (insertions > maxLines) {
    violations.push(`源码新增行数 ${insertions} 超过上限 ${maxLines}`)
  }
  if (filesChanged > maxFiles) {
    violations.push(`改动源码文件数 ${filesChanged} 超过上限 ${maxFiles}`)
  }

  const ok = violations.length === 0
  const warned = !ok && warnOnly
  const exitCode = ok || warnOnly ? 0 : 1

  return {
    ok,
    warned,
    exitCode,
    filesChanged,
    insertions,
    deletions,
    ignoredCount,
    sourceFiles,
    limits: { maxLines, maxFiles, warnOnly },
    violations
  }
}

function parseIntFlag(argv, prefix, fallback) {
  const hit = argv.find((a) => a.startsWith(prefix))
  if (!hit) return fallback
  const n = Number(hit.slice(prefix.length))
  return Number.isInteger(n) && n >= 0 ? n : fallback
}

function readUntrackedSourceFiles() {
  const res = spawnSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: ROOT,
    encoding: 'utf8'
  })
  if (res.status !== 0) return []
  const out = []
  for (const raw of String(res.stdout || '').split('\0')) {
    const rel = toPosix(raw.trim())
    if (!rel || !isSourceFile(rel)) continue
    const full = path.join(ROOT, rel)
    if (!fs.existsSync(full)) continue
    const text = fs.readFileSync(full, 'utf8')
    const lines = text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length
    out.push({ path: rel, insertions: lines, deletions: 0 })
  }
  return out
}

function readGitNumstat(staged, baseRef) {
  const args = ['diff', '--numstat']
  if (staged) {
    args.push('--cached')
  } else if (baseRef) {
    args.push(baseRef)
  } else {
    args.push('HEAD')
  }
  const res = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} 执行失败：${(res.stderr || '').trim()}`)
  }
  const files = parseNumstat(res.stdout)
  if (!staged && !baseRef) {
    const seen = new Set(files.map((f) => f.path))
    for (const u of readUntrackedSourceFiles()) {
      if (!seen.has(u.path)) files.push(u)
    }
  }
  return files
}

function main() {
  const argv = process.argv.slice(2)
  const staged = argv.includes('--staged')
  const warnOnly = argv.includes('--warn-only')
  const refactor = argv.includes('--refactor')
  const baseArg = argv.find((a) => a.startsWith('--base='))
  const baseRef = baseArg ? baseArg.slice('--base='.length) : null

  const defaultLines = refactor ? REFACTOR_MAX_LINES : DEFAULT_MAX_LINES
  const defaultFiles = refactor ? REFACTOR_MAX_FILES : DEFAULT_MAX_FILES
  const maxLines = parseIntFlag(argv, '--max-lines=', defaultLines)
  const maxFiles = parseIntFlag(argv, '--max-files=', defaultFiles)

  const files = readGitNumstat(staged, baseRef)
  const result = evaluateDiffBudget({ files }, { maxLines, maxFiles, warnOnly })
  const scope = staged ? '--staged' : baseRef ? `--base=${baseRef}` : 'HEAD'

  if (result.ok) {
    console.log(
      `PASS  变更粒度预算（${scope}）：${result.filesChanged}/${result.limits.maxFiles} 个源码文件，` +
        `+${result.insertions}/${result.limits.maxLines} 新增行（-${result.deletions} 删除行，忽略非源码 ${result.ignoredCount} 个）`
    )
    process.exit(0)
  }

  const tag = result.warned ? 'WARNING' : 'FAIL'
  const log = result.warned ? console.warn : console.error
  log(`\n${tag}  变更粒度预算超标（${scope}）：`)
  for (const v of result.violations) log(`  - ${v}`)
  log(
    `  统计：改动源码文件 ${result.filesChanged} 个，+${result.insertions} / -${result.deletions} 行（忽略非源码 ${result.ignoredCount} 个）`
  )
  log('  建议：重构与功能修改分步提交；若为纯文件拆分/移动重构，可用 --refactor 放宽上限。\n')
  process.exit(result.exitCode)
}

if (require.main === module) {
  main()
}

module.exports = {
  DEFAULT_MAX_LINES,
  DEFAULT_MAX_FILES,
  REFACTOR_MAX_LINES,
  REFACTOR_MAX_FILES,
  isSourceFile,
  parseNumstat,
  evaluateDiffBudget
}
