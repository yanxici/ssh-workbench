// 源码文件大小硬门禁：控制单文件体积，防止上下文膨胀与巨型上帝文件。
// 扫描范围：src 下 .ts/.tsx/.css 与 native/crates 下 .rs（跳过 .d.ts、构建产物与依赖目录）
// 默认上限：500 行 且 20,480 字节（约 5,000 token）
// 基线机制：scripts/file-size-baseline.json 登记存量超标文件，只减不增；新文件不得超标。
//
// 用法：
//   node scripts/verify-file-size.cjs                     # 全量校验
//   node scripts/verify-file-size.cjs --staged            # 仅校验暂存区源码文件（pre-commit 用）
//   node scripts/verify-file-size.cjs --update-baseline   # 单调收紧更新基线
//   node scripts/verify-file-size.cjs --update-baseline --allow-grow
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const BASELINE_PATH = path.join(__dirname, 'file-size-baseline.json')
const MAX_LINES = 500
const MAX_BYTES = 20480
const SKIP_DIRS = new Set(['node_modules', 'target', 'out', '.tsc-verify', '.git'])

function toPosix(p) {
  return p.replace(/\\/g, '/').replace(/^\.\//, '')
}

function hasSkippedDir(relPosix) {
  const parts = relPosix.split('/')
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]
    if (SKIP_DIRS.has(seg) || /^dist/.test(seg)) return true
  }
  return false
}

function isTrackedSourceFile(relPath) {
  const rel = toPosix(relPath)
  if (hasSkippedDir(rel)) return false
  if (rel.endsWith('.d.ts')) return false
  return /^src\/.+\.(ts|tsx|css)$/.test(rel) || /^native\/crates\/.+\.rs$/.test(rel)
}

function walkDir(absDir, relPrefix, out) {
  if (!fs.existsSync(absDir)) return
  const entries = fs.readdirSync(absDir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || /^dist/.test(entry.name)) continue
      walkDir(path.join(absDir, entry.name), `${relPrefix}/${entry.name}`, out)
      continue
    }
    if (!entry.isFile()) continue
    const rel = `${relPrefix}/${entry.name}`
    if (isTrackedSourceFile(rel)) out.push(rel)
  }
}

function collectAllSourceFiles() {
  const files = []
  walkDir(path.join(ROOT, 'src'), 'src', files)
  walkDir(path.join(ROOT, 'native', 'crates'), 'native/crates', files)
  return files.sort((a, b) => a.localeCompare(b))
}

function getStagedSourceFiles() {
  const res = spawnSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'],
    { cwd: ROOT, encoding: 'utf8' }
  )
  if (res.status !== 0) {
    throw new Error(`读取暂存区文件失败：${(res.stderr || '').trim()}`)
  }
  return String(res.stdout || '')
    .split('\0')
    .map((s) => toPosix(s.trim()))
    .filter((rel) => rel && isTrackedSourceFile(rel) && fs.existsSync(path.join(ROOT, rel)))
    .sort((a, b) => a.localeCompare(b))
}

function measureFile(relPosix) {
  const fullPath = path.join(ROOT, relPosix)
  const buf = fs.readFileSync(fullPath)
  const bytes = buf.length
  const text = buf.toString('utf8')
  const lines = text.length === 0 ? 0 : text.replace(/\r?\n$/, '').split(/\r?\n/).length
  return { lines, bytes }
}

function loadBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) return null
  const parsed = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
  return parsed && typeof parsed.files === 'object' ? parsed.files : {}
}

function writeBaseline(filesMap) {
  const sorted = {}
  for (const key of Object.keys(filesMap).sort((a, b) => a.localeCompare(b))) {
    sorted[key] = filesMap[key]
  }
  const payload = {
    maxLines: MAX_LINES,
    maxBytes: MAX_BYTES,
    files: sorted
  }
  fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8')
}

function updateBaseline(allowGrow) {
  const oldBaseline = loadBaseline()
  const allFiles = collectAllSourceFiles()
  const nextMap = {}
  const violations = []

  for (const rel of allFiles) {
    const stat = measureFile(rel)
    const over = stat.lines > MAX_LINES || stat.bytes > MAX_BYTES
    if (!over) continue

    if (oldBaseline && !allowGrow) {
      const prev = oldBaseline[rel]
      if (!prev) {
        violations.push(
          `  FAIL  ${rel}  ${stat.lines} 行 / ${stat.bytes} 字节（新增超标文件，默认禁止写入基线）`
        )
      } else if (stat.lines > prev.lines || stat.bytes > prev.bytes) {
        violations.push(
          `  FAIL  ${rel}  ${stat.lines} 行 / ${stat.bytes} 字节（高于旧基线 ${prev.lines} 行 / ${prev.bytes} 字节）`
        )
      }
    }
    nextMap[rel] = stat
  }

  if (violations.length > 0) {
    console.error('\n文件大小基线更新被拒绝（默认强制单调收紧，禁止新增超标或膨胀）：\n')
    for (const v of violations) console.error(v)
    console.error('\n请按职责拆成多个小模块后再更新；若确需放宽，请显式传入 --allow-grow。\n')
    process.exit(1)
  }

  writeBaseline(nextMap)
  const prevCount = oldBaseline ? Object.keys(oldBaseline).length : 0
  const nextCount = Object.keys(nextMap).length
  console.log(
    `已更新 scripts/file-size-baseline.json：扫描 ${allFiles.length} 个源码文件，登记超标文件 ${nextCount} 个` +
      (oldBaseline ? `（原 ${prevCount} 个）` : '（首次初始化）')
  )
  process.exit(0)
}

function runCheck(stagedOnly) {
  const baseline = loadBaseline()
  if (!baseline) {
    console.error(
      'FAIL  缺少 scripts/file-size-baseline.json，请先执行 node scripts/verify-file-size.cjs --update-baseline'
    )
    process.exit(1)
  }

  const targets = stagedOnly ? getStagedSourceFiles() : collectAllSourceFiles()
  if (targets.length === 0) {
    console.log(
      stagedOnly
        ? 'PASS  文件大小门禁（--staged）：暂存区无受检源码文件'
        : 'PASS  文件大小门禁：未发现受检源码文件'
    )
    process.exit(0)
  }

  const failures = []
  const shrinkHints = []

  for (const rel of targets) {
    const stat = measureFile(rel)
    const base = baseline[rel]

    if (base) {
      if (stat.lines > base.lines || stat.bytes > base.bytes) {
        failures.push(
          `  FAIL  ${rel}\n` +
            `        当前 ${stat.lines} 行 / ${stat.bytes} 字节，超出基线 ${base.lines} 行 / ${base.bytes} 字节（默认上限 ${MAX_LINES} 行 / ${MAX_BYTES} 字节）\n` +
            '        历史超标文件只减不增，请按职责拆成多个小模块后再提交。'
        )
      } else if (stat.lines <= MAX_LINES && stat.bytes <= MAX_BYTES) {
        shrinkHints.push(
          `  HINT  ${rel}  已降至 ${stat.lines} 行 / ${stat.bytes} 字节（阈值以内），可运行 node scripts/verify-file-size.cjs --update-baseline 收紧基线`
        )
      }
      continue
    }

    if (stat.lines > MAX_LINES || stat.bytes > MAX_BYTES) {
      failures.push(
        `  FAIL  ${rel}\n` +
          `        当前 ${stat.lines} 行 / ${stat.bytes} 字节，超过上限 ${MAX_LINES} 行 / ${MAX_BYTES} 字节\n` +
          '        请按职责拆成多个小模块后再提交。'
      )
    }
  }

  const modeLabel = stagedOnly ? '--staged' : '全量'
  if (shrinkHints.length > 0) {
    console.log('\n以下历史超标文件已降到阈值以内，可收紧基线：')
    for (const h of shrinkHints) console.log(h)
  }

  if (failures.length > 0) {
    console.error(`\n文件大小门禁失败（${modeLabel}，命中 ${failures.length} 个超标文件）：\n`)
    for (const f of failures) console.error(f)
    console.error('')
    process.exit(1)
  }

  console.log(
    `PASS  文件大小门禁（${modeLabel}）：检查 ${targets.length} 个源码文件，基线登记 ${Object.keys(baseline).length} 个，0 处超标`
  )
  process.exit(0)
}

if (require.main === module) {
  const argv = process.argv.slice(2)
  const staged = argv.includes('--staged')
  const update = argv.includes('--update-baseline')
  const allowGrow = argv.includes('--allow-grow')
  if (update) {
    updateBaseline(allowGrow)
  } else {
    runCheck(staged)
  }
}

module.exports = {
  MAX_LINES,
  MAX_BYTES,
  isTrackedSourceFile,
  measureFile
}
