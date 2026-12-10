/**
 * 线路守卫：确认当前 checkout 是 ssh-workbench 发布主线（单一 Electron 45 栈）。
 *
 * 同时核对远端仓库 slug、技术栈主版本、TW4 配置形态和打包输出目录，
 * 防止误在旧归档分支或历史实验库 checkout 上开发或打出错误的包。
 *
 * 用法：node scripts/verify-repo-line.cjs
 */
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const EXPECTED_SLUG = 'yanxici/ssh-workbench'
const EXPECTED_OUTPUT = 'dist-release'
const EXPECTED_DEPS = [
  ['electron', 45],
  ['react', 19],
  ['@xterm/xterm', 6],
  ['tailwindcss', 4],
  ['electron-vite', 5],
  ['vite', 7],
  ['electron-builder', 26]
]

let failed = 0

function check(name, ok, detail) {
  if (ok) {
    console.log(`  ok   ${name}`)
    return
  }
  failed++
  console.log(`  FAIL ${name}${detail === undefined ? '' : ' -> ' + JSON.stringify(detail)}`)
}

function git(args) {
  const result = spawnSync('git', args, {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true
  })
  if (result.error) return { ok: false, error: result.error.message }
  if (result.status !== 0) return { ok: false, error: result.stderr.trim() }
  return { ok: true, value: result.stdout.trim() }
}

function repoSlug(url) {
  const normalized = String(url)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
  const match = normalized.match(/github\.com(?::\d+)?[/:]([^/\s]+\/[^/\s]+)$/i)
  return match ? match[1].toLowerCase() : ''
}

function dependencyVersion(pkg, name) {
  return pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? ''
}

function majorOf(version) {
  const match = String(version).match(/\d+/)
  return match ? Number(match[0]) : NaN
}

function buildOutputDir() {
  const file = path.join(ROOT, 'electron-builder.yml')
  if (!fs.existsSync(file)) return ''
  const text = fs.readFileSync(file, 'utf8')
  const match = text.match(/^\s*output:\s*([^\s#]+)\s*$/m)
  return match ? match[1].replace(/^['"]|['"]$/g, '') : ''
}

console.log('线路校验：ssh-workbench 发布主线 (Electron 45)\n')

const origin = git(['remote', 'get-url', 'origin'])
const originSlug = origin.ok ? repoSlug(origin.value) : ''
check('origin 指向发布主线', originSlug === EXPECTED_SLUG, {
  expected: EXPECTED_SLUG,
  actual: origin.ok ? origin.value : origin.error
})

const branch = git(['branch', '--show-current'])
if (branch.ok) console.log(`  info 当前分支: ${branch.value || '(detached HEAD)'}`)

const mirror = git(['remote', 'get-url', 'gitee'])
if (mirror.ok) {
  console.log('  info 检测到 gitee remote：发布镜像，源头以 origin 为准')
}

let pkg
try {
  pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
} catch (error) {
  console.log(`  FAIL package.json 可读取并解析 -> ${error.message}`)
  process.exit(1)
}

check('package.json repository 指向发布主线', repoSlug(pkg.repository?.url || '') === EXPECTED_SLUG, {
  expected: EXPECTED_SLUG,
  actual: pkg.repository?.url || ''
})

for (const [name, expectedMajor] of EXPECTED_DEPS) {
  const version = dependencyVersion(pkg, name)
  check(`${name} 主版本为 ${expectedMajor}`, majorOf(version) === expectedMajor, version || '(未安装)')
}

check('Tailwind 3 遗留配置文件已移除', !fs.existsSync(path.join(ROOT, 'tailwind.config.js')))
check(`打包输出目录固定为 ${EXPECTED_OUTPUT}`, buildOutputDir() === EXPECTED_OUTPUT, buildOutputDir())

if (failed > 0) {
  console.log(`\n线路校验失败：${failed} 项。立即停止，先确认 remote、依赖栈和打包目录。\n`)
  process.exit(1)
}

console.log('\n线路校验通过：当前 checkout 是 ssh-workbench 发布主线 (Electron 45)，可以继续开发或打包。\n')
