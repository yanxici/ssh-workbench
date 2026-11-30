/**
 * 配置备份取消语义回归：BACKUP_CANCELED 必须穿透到调用方，不能被
 * 「单个文件失败」的 catch 吞掉，也不能把已写回的文件误记成 failed。
 *
 * 用法：node scripts/verify-config-backup-cancel.cjs
 *
 * 做法：用 esbuild 把 configBackup.ts 打成一个 CJS bundle，并用插件把
 * sessionManager / sftpManager / backupStore 换成可控桩，从而直接驱动
 * createBackup / restoreBackup 的真实控制流（不 mock 被测函数本身）。
 */
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const SRC_REL = 'src/main/ssh/configBackup.ts'
const srcPath = path.join(ROOT, SRC_REL)
const outDir = path.join(ROOT, '.tsc-verify')
fs.mkdirSync(outDir, { recursive: true })
const bundle = path.join(outDir, 'config-backup-cancel.cjs')

const STUBS = {
  './sessionManager': `
    const h = () => globalThis.__backupHarness
    export const sessionManager = {
      list: () => h().sessions,
      waitUntilReady: async () => {}
    }
  `,
  './sftpManager': `
    const h = () => globalThis.__backupHarness
    export const sftpManager = {
      readText: (...args) => h().readText(...args),
      list: (...args) => h().list(...args),
      writeText: (...args) => h().writeText(...args)
    }
  `,
  '../store/backups': `
    const h = () => globalThis.__backupHarness
    export const backupStore = {
      newId: (name) => 'b-' + name,
      save: async (detail) => { h().saved.push(detail) },
      detail: async () => h().detail
    }
  `
}

const stubPlugin = {
  name: 'config-backup-stubs',
  setup(build) {
    for (const [specifier, contents] of Object.entries(STUBS)) {
      const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      build.onResolve({ filter: new RegExp(`^${escaped}$`) }, () => ({
        path: specifier,
        namespace: 'backup-stub'
      }))
      build.onLoad({ filter: /.*/, namespace: 'backup-stub' }, (args) => {
        if (args.path !== specifier) return null
        return { contents, loader: 'js' }
      })
    }
  }
}

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) pass++
  else {
    fail++
    console.log(`  \u2717 ${name}${extra ? `\n    ${extra}` : ''}`)
  }
}

const source = fs.readFileSync(srcPath, 'utf8')

function lineOf(needle, fromIndex = 0) {
  const idx = source.indexOf(needle, fromIndex)
  if (idx < 0) return null
  return source.slice(0, idx).split('\n').length
}
function where(line) {
  return line ? `${SRC_REL}:${line}` : `${SRC_REL}（未找到）`
}

async function main() {
  await esbuild.build({
    entryPoints: [srcPath],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: bundle,
    logLevel: 'error',
    alias: { '@shared': path.join(ROOT, 'src/shared') },
    plugins: [stubPlugin]
  })
  const { createBackup, restoreBackup, BACKUP_CANCELED } = require(bundle)

  function install(overrides = {}) {
    const harness = {
      sessions: [{ id: 's1', title: 'lab', host: '10.0.0.1' }],
      readText: async () => ({ content: 'port 22', encoding: 'utf-8' }),
      list: async () => {
        throw new Error('not a directory')
      },
      writes: [],
      writeText: async (_sessionId, p) => {
        harness.writes.push(p)
      },
      saved: [],
      detail: { files: [] },
      ...overrides
    }
    globalThis.__backupHarness = harness
    return harness
  }

  async function capture(promise) {
    try {
      return { value: await promise, error: null }
    } catch (error) {
      return { value: null, error }
    }
  }

  /* ---------- 0. 对照组：不取消时两条路径都能完成 ---------- */
  {
    const h = install()
    const result = await capture(createBackup('s1', 'ok', ['/etc/ssh/sshd_config']))
    ok('对照组：createBackup 正常完成', result.error === null && result.value.fileCount === 1)
    ok('对照组：createBackup 正常落盘', h.saved.length === 1)
  }
  {
    const h = install({
      detail: { files: [{ path: '/etc/a.conf', content: 'x', encoding: 'utf-8' }] }
    })
    const result = await capture(restoreBackup('b-ok', 's1', ['/etc/a.conf']))
    ok(
      '对照组：restoreBackup 正常完成',
      result.error === null && result.value.restored === 1 && result.value.failed.length === 0
    )
    ok('对照组：restoreBackup 真的写了文件', h.writes.length === 1, `writes=${h.writes.length}`)
  }

  /* ---------- 1. addFile：读取抛出的取消不能被 catch 吞成文件错误 ---------- */
  {
    const h = install({
      readText: async () => {
        throw new Error(BACKUP_CANCELED)
      }
    })
    const result = await capture(createBackup('s1', 'cancel-read', ['/etc/a.conf']))
    ok(
      'addFile 读取抛出的取消必须透传',
      result.error?.message === BACKUP_CANCELED,
      `得到 ${result.error ? result.error.message : '正常返回 ' + JSON.stringify(result.value)}`
    )
    ok('addFile 取消失败时不应落盘备份', h.saved.length === 0, `saved=${h.saved.length}`)
  }

  /* ---------- 2. walk：目录遍历收到取消异常时应透传，而不是当文件再试 ---------- */
  {
    const h = install({
      list: async () => {
        throw new Error(BACKUP_CANCELED)
      }
    })
    const result = await capture(createBackup('s1', 'cancel-walk', ['/etc/ssh']))
    ok(
      'walk 收到取消异常必须透传',
      result.error?.message === BACKUP_CANCELED,
      `得到 ${result.error ? result.error.message : '正常返回 ' + JSON.stringify(result.value)}`
    )
    ok('walk 取消时不应把目录当文件采集', h.saved.length === 0, `saved=${h.saved.length}`)
  }

  /* ---------- 3. restoreBackup：写完一个文件后取消，不能记 failed ---------- */
  {
    const token = { cancelled: false }
    let writes = 0
    install({
      writeText: async () => {
        writes += 1
        token.cancelled = true
      },
      detail: { files: [{ path: '/etc/a.conf', content: 'x', encoding: 'utf-8' }] }
    })
    const result = await capture(restoreBackup('b-1', 's1', ['/etc/a.conf'], token))
    ok(
      'restoreBackup 写完后取消必须抛出 BACKUP_CANCELED',
      result.error?.message === BACKUP_CANCELED,
      result.error
        ? ''
        : `得到正常返回 ${JSON.stringify(result.value)}（已写文件被误记 failed？）`
    )
    ok('restoreBackup 在取消前只写入一次', writes === 1, `writes=${writes}`)
  }

  /* ---------- 4. 静态护栏：三处 catch 都要识别取消 ---------- */
  {
    const rethrows = []
    let from = 0
    for (;;) {
      const line = lineOf('if (isCanceledError(err)) throw err', from)
      if (!line) break
      rethrows.push(line)
      const idx = source.indexOf('if (isCanceledError(err)) throw err', from)
      from = idx + 1
    }
    ok(
      'addFile / walk / restore 三处 catch 都透传取消',
      rethrows.length >= 3,
      `${SRC_REL} 只找到 ${rethrows.length} 处：${rethrows.join(', ')}`
    )
  }
  {
    const restoredLine = lineOf('restored += 1')
    const catchLine =
      restoredLine === null
        ? null
        : lineOf('} catch (err) {', source.indexOf('\n', source.indexOf('restored += 1')))
    const ensureLine =
      restoredLine === null
        ? null
        : lineOf('ensureNotCanceled(token)', source.indexOf('restored += 1'))
    ok(
      'restoreBackup 先计数 restored，再在 catch 之后检查取消',
      restoredLine !== null && catchLine !== null && ensureLine !== null && ensureLine > catchLine,
      `restored -> ${where(restoredLine)}, catch -> ${where(catchLine)}, ensure -> ${where(ensureLine)}`
    )
  }
}

main()
  .then(() => {
    console.log(`\n配置备份取消回归：${pass} 通过 / ${fail} 失败`)
    if (fail > 0) process.exit(1)
  })
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
