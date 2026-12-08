/** GB18030 页首反向对齐的 JS / Rust 等价性回归。 */
const fs = require('node:fs')
const path = require('node:path')
const esbuild = require('esbuild')
const iconv = require('iconv-lite')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, '.tsc-verify')
const bundle = path.join(OUT, 'text-range-bundle.cjs')
fs.mkdirSync(OUT, { recursive: true })
esbuild.buildSync({
  stdin: {
    contents: `
      export { gbPendingBytes, nextGbState } from './src/main/ssh/textRange'
      export { resetNativeForTests } from './src/main/native'
    `,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  logLevel: 'error',
  alias: { '@shared': path.join(ROOT, 'src/shared') }
})
const M = require(bundle)

let pass = 0
let fail = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) pass++
  else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    fail++
  }
}

function useNative(enabled) {
  process.env.PORTIX_NATIVE = enabled ? '1' : '0'
  M.resetNativeForTests()
}

async function pendingFor(file, start, base, enabled) {
  useNative(enabled)
  const window = file.subarray(base)
  return M.gbPendingBytes(window, start - base, base, async (offset, length) => {
    return file.subarray(offset, offset + length)
  })
}

async function main() {
  const twoByte = iconv.encode('中文页首对齐', 'gb18030')
  const fourByte = iconv.encode('𠀀页首对齐', 'gb18030')
  const ascii = Buffer.from('ASCII mixed 123\n', 'latin1')
  const invalid = Buffer.from([0x41, 0x81, 0x30, 0xff, 0x42, 0x81, 0x30])
  const cases = [
    ['2-byte Chinese at file start', twoByte, 0, 0],
    ['2-byte Chinese page starts at byte 1', twoByte, 1, 0],
    ['2-byte Chinese page starts at byte 2', twoByte, 2, 0],
    ['4-byte Chinese page starts at byte 3', fourByte, 3, 0],
    ['ASCII mixed', ascii, 5, 0],
    ['file end', twoByte, twoByte.length, 0],
    ['invalid bytes', invalid, 3, 0],
    ['multi-block backward scan', Buffer.from([0x81, 0x40]), 1, 1]
  ]

  for (const [name, file, start, base] of cases) {
    let native
    let js
    try {
      native = await pendingFor(file, start, base, true)
    } catch (err) {
      native = `error:${err instanceof Error ? err.message : String(err)}`
    }
    try {
      js = await pendingFor(file, start, base, false)
    } catch (err) {
      js = `error:${err instanceof Error ? err.message : String(err)}`
    }
    check(`${name} JS 与 Rust 输出一致`, native === js, JSON.stringify({ native, js }))
  }

  check('nextGbState ASCII 边界', M.nextGbState(0, 0x41) === 0)
  check('nextGbState GB18030 四字节第二状态', M.nextGbState(1, 0x30) === 2)
  check('nextGbState 非法字节', M.nextGbState(0, 0xff) === -1)

  console.log(`GB18030 页首对齐验证：通过 ${pass}，失败 ${fail}`)
  for (const failure of failures) console.log(`  FAIL ${failure}`)
  process.exitCode = fail ? 1 : 0
}

main().catch((err) => {
  console.error('GB18030 验证异常：', err)
  process.exitCode = 1
})
