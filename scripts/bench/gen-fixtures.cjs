/**
 * 生成统一基准夹具。
 *
 * 用法：
 *   node scripts/bench/gen-fixtures.cjs --out <dir> [--profile all|log|zmodem|tftp]
 *
 * 输出 manifest.json：seed、文件绝对路径、字节数、SHA-256、事件数/时间轴。
 * 目录必须在仓库外（默认系统临时目录），避免把 ~2GB 测试数据带进工作区。
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  sha256File,
  writeCastFile,
  writeTftpFile,
  writeZmodemFile
} = require('./lib/deterministic.cjs')

const SEED = 0x5eed2026

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true })
}

async function entry(file, extra) {
  const stat = fs.statSync(file)
  return {
    file,
    bytes: stat.size,
    sha256: await sha256File(file),
    ...extra
  }
}

async function main() {
  const profile = arg('--profile', 'all')
  const out = path.resolve(arg('--out', path.join(os.tmpdir(), 'portix-rust-perf-fixtures')))
  ensureDir(out)
  const manifestPath = path.join(out, 'manifest.json')
  let previous = { files: {} }
  try {
    previous = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  } catch {
    /* 首次生成 */
  }
  const manifest = {
    seed: SEED,
    generatedAt: new Date().toISOString(),
    dir: out,
    // 分 profile 生成时保留已有条目，避免后一次把前一次的 manifest 覆盖掉。
    files: { ...(previous.files || {}) }
  }

  if (profile === 'all' || profile === 'log') {
    for (const [name, mb] of [
      ['cast-50mb', 50],
      ['cast-100mb', 100]
    ]) {
      const file = path.join(out, `${name}.cast`)
      const started = Date.now()
      const meta = await writeCastFile(file, mb * 1024 * 1024, 600, SEED + mb)
      manifest.files[name] = await entry(file, {
        ...meta,
        targetBytes: mb * 1024 * 1024,
        generateMs: Date.now() - started
      })
      console.log(`[gen] ${name} ${(manifest.files[name].bytes / 1024 / 1024).toFixed(1)} MB, ${meta.events} events`)
    }
  }

  if (profile === 'all' || profile === 'zmodem') {
    const cases = [
      ['zmodem-100mb-random', 100, 'random'],
      ['zmodem-100mb-text', 100, 'text'],
      ['zmodem-1gb-random', 1024, 'random'],
      ['zmodem-1gb-text', 1024, 'text']
    ]
    for (const [name, mb, kind] of cases) {
      const file = path.join(out, `${name}.bin`)
      const started = Date.now()
      if (!fs.existsSync(file) || fs.statSync(file).size !== mb * 1024 * 1024) {
        await writeZmodemFile(file, mb * 1024 * 1024, kind, SEED + mb + (kind === 'text' ? 7 : 0))
      }
      manifest.files[name] = await entry(file, {
        targetBytes: mb * 1024 * 1024,
        kind,
        generateMs: Date.now() - started
      })
      console.log(`[gen] ${name} ${(manifest.files[name].bytes / 1024 / 1024).toFixed(1)} MB`)
    }
  }

  if (profile === 'all' || profile === 'tftp') {
    const file = path.join(out, 'tftp-8mb.bin')
    if (!fs.existsSync(file) || fs.statSync(file).size !== 8 * 1024 * 1024) {
      await writeTftpFile(file, 8 * 1024 * 1024, SEED + 8)
    }
    manifest.files['tftp-8mb'] = await entry(file, { targetBytes: 8 * 1024 * 1024 })
    console.log(`[gen] tftp-8mb ${(manifest.files['tftp-8mb'].bytes / 1024 / 1024).toFixed(1)} MB`)
  }

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))
  console.log(`[gen] manifest: ${manifestPath}`)
}

main().catch((err) => {
  console.error('[gen] failed:', err)
  process.exit(1)
})
