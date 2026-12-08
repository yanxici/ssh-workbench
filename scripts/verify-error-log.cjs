const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify', 'error-log-size')
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-error-log-'))
fs.mkdirSync(OUT, { recursive: true })
const stub = path.join(OUT, 'electron.cjs')
const bundle = path.join(OUT, 'error-log.cjs')
fs.writeFileSync(stub, `module.exports = { app: {
  getPath: () => process.env.SW_TEST_USERDATA,
  getVersion: () => '0.0.0-test'
} }\n`)
process.env.SW_TEST_USERDATA = userData
esbuild.buildSync({
  stdin: {
    contents: 'export { recordError, listErrors, clearErrors } from "./src/main/store/errorLog"',
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  logLevel: 'error',
  alias: { electron: stub, '@shared': path.join(ROOT, 'src', 'shared') }
})

const M = require(bundle)
async function main() {
  await M.clearErrors()
  const detail = 'password=secret123 ' + 'x'.repeat(100_000)
  const saved = await M.recordError({ source: 'verify', title: 'oversized', detail })
  const list = await M.listErrors()
  const stored = saved?.detail ?? ''
  if (stored.length > 2000 || list[0]?.detail?.length > 2000) {
    throw new Error(`detail length exceeded 2000: ${stored.length}`)
  }
  if (stored.includes('password=secret123')) throw new Error('password was not redacted')
  console.log('错误日志超长详情回归通过')
}

main().catch((err) => {
  console.error('错误日志回归失败：', err.message)
  process.exitCode = 1
}).finally(() => {
  fs.rmSync(userData, { recursive: true, force: true })
})
