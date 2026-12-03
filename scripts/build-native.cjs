/**
 * 编译 portix-napi 并复制成 Electron/Node 能直接 require 的 .node。
 *
 * 不做 npm rebuild，也不依赖 @napi-rs/cli：Node-API 是稳定 ABI，
 * Electron 33（发布库）与 45（实验库）可以共用同一份产物。
 */
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const NATIVE = path.join(ROOT, 'native')
const OUT = path.join(NATIVE, 'bin')
const TARGET = path.join(NATIVE, 'target', 'release')

function cargoCommand() {
  if (process.env.CARGO) return process.env.CARGO
  const local = path.join(os.homedir(), '.cargo', 'bin', process.platform === 'win32' ? 'cargo.exe' : 'cargo')
  return fs.existsSync(local) ? local : 'cargo'
}

function artifactName() {
  if (process.platform === 'win32') return 'portix_napi.dll'
  if (process.platform === 'darwin') return 'libportix_napi.dylib'
  return 'libportix_napi.so'
}

function main() {
  execFileSync(
    cargoCommand(),
    ['build', '--release', '--manifest-path', path.join(NATIVE, 'Cargo.toml'), '-p', 'portix-napi'],
    { stdio: 'inherit', cwd: ROOT }
  )
  const source = path.join(TARGET, artifactName())
  if (!fs.existsSync(source)) throw new Error(`未找到编译产物：${source}`)
  fs.mkdirSync(OUT, { recursive: true })
  const name = `portix-native.${process.platform}-${process.arch}.node`
  const dest = path.join(OUT, name)
  fs.copyFileSync(source, dest)
  console.log(`[native] ${path.relative(ROOT, dest)} (${(fs.statSync(dest).size / 1024 / 1024).toFixed(2)} MB)`)
}

try {
  main()
} catch (err) {
  console.error(`[native] 编译失败：${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}

