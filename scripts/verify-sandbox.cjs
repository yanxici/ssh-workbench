#!/usr/bin/env node
/**
 * 沙箱模式回归与真沙箱冒烟守卫（scripts/verify-sandbox.cjs）
 *
 * 校验内容：
 *   1. 静态断言：src/main/bootstrap/window.ts 显式启用 sandbox: true 且无 sandbox: false（附行号）。
 *   2. 静态断言：若存在 out/preload/index.js，扫描所有 require(...)，除 'electron' / "electron" 外禁止任何依赖。
 *   3. 运行时真沙箱冒烟：清理 ELECTRON_RUN_AS_NODE、使用独立临时 --user-data-dir、
 *      绝不传 --no-sandbox，拉起 electron . --smoke 验证真沙箱下窗口与 window.api 正常初始化、无 preload/crash 报错。
 */

'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn } = require('node:child_process')

const ROOT = path.resolve(__dirname, '..')
const WINDOW_TS = path.join(ROOT, 'src/main/bootstrap/window.ts')
const PRELOAD_OUT = path.join(ROOT, 'out/preload/index.js')

/** 剥离注释（保留换行，确保行号不偏移），避免注释中的 sandbox: false 造成误报 */
function stripCommentsPreserveLines(source) {
  return source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m) => m.replace(/[^\n]/g, ' '))
}

/**
 * 校验 window.ts 中的 sandbox 开关配置。
 * 返回错误数组，空数组表示通过。
 */
function checkWindowSandboxSource(source, fileLabel = 'src/main/bootstrap/window.ts') {
  const errors = []
  const code = stripCommentsPreserveLines(source)
  const lines = code.split(/\r?\n/)
  let trueCount = 0

  lines.forEach((line, idx) => {
    const lineNo = idx + 1
    if (/\bsandbox\s*:\s*false\b/.test(line)) {
      errors.push(`${fileLabel}:${lineNo} 检测到禁止的 sandbox: false`)
    }
    if (/\bsandbox\s*:\s*true\b/.test(line)) {
      trueCount += 1
    }
  })

  if (trueCount === 0) {
    errors.push(`${fileLabel}:1 未检测到显式的 sandbox: true 配置`)
  }

  return errors
}

/**
 * 校验 preload 构建产物中的所有 require(...) 调用。
 * 仅允许 require('electron') / require("electron")。
 */
function checkPreloadBundleRequires(source, fileLabel = 'out/preload/index.js') {
  const errors = []
  const lines = source.split(/\r?\n/)
  const reqRe = /\brequire\s*\(\s*([^)]+?)\s*\)/g

  lines.forEach((line, idx) => {
    const lineNo = idx + 1
    reqRe.lastIndex = 0
    let match = reqRe.exec(line)
    while (match !== null) {
      const arg = match[1].trim()
      if (arg !== "'electron'" && arg !== '"electron"') {
        errors.push(`${fileLabel}:${lineNo} 检测到非 electron 的 require(${arg})`)
      }
      match = reqRe.exec(line)
    }
  })

  return errors
}

/** 启动真沙箱 Electron 冒烟（不传 --no-sandbox，独立 user-data-dir，结束后清理） */
async function runRealSandboxSmoke() {
  if (!fs.existsSync(path.join(ROOT, 'out/main/index.js')) || !fs.existsSync(PRELOAD_OUT)) {
    throw new Error('缺少构建产物 out/main/index.js 或 out/preload/index.js，请先运行 npm run build')
  }

  const electronExe = require('electron')
  if (typeof electronExe !== 'string' || !fs.existsSync(electronExe)) {
    throw new Error(`未找到 Electron 可执行文件: ${String(electronExe)}`)
  }

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portix-sandbox-smoke-'))
  const cwdSmokeFile = path.join(ROOT, 'smoke-result.json')
  const hadCwdSmokeFile = fs.existsSync(cwdSmokeFile)
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  env.SSHW_SMOKE = '1'

  const args = ['.', `--user-data-dir=${userDataDir}`, '--smoke']
  if (args.includes('--no-sandbox')) {
    throw new Error('真沙箱校验严禁传入 --no-sandbox')
  }

  let stdout = ''
  let stderr = ''

  try {
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(electronExe, args, {
        cwd: ROOT,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      })

      const timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // ignore
        }
        reject(new Error('真沙箱冒烟超时（120s）'))
      }, 120000)

      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString('utf8')
      })
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString('utf8')
      })
      child.on('error', (err) => {
        clearTimeout(timer)
        reject(err)
      })
      child.on('exit', (code) => {
        clearTimeout(timer)
        resolve(code ?? 1)
      })
    })

    const combinedLog = `${stdout}\n${stderr}`
    const preloadErrPatterns = [
      /Unable to load preload script/i,
      /render-process-gone/i,
      /window\.api is undefined/i,
      /Cannot find module/i
    ]
    for (const pat of preloadErrPatterns) {
      if (pat.test(combinedLog)) {
        throw new Error(`运行日志命中沙箱/preload 异常 (${pat}):\n${combinedLog.slice(-1500)}`)
      }
    }

    const resultPath = path.join(userDataDir, 'smoke-result.json')
    if (!fs.existsSync(resultPath)) {
      throw new Error(`未生成冒烟结果文件 ${resultPath} (exitCode=${exitCode})\n${combinedLog.slice(-1500)}`)
    }

    const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
    if (exitCode !== 0 || result.status !== 'ok') {
      throw new Error(
        `真沙箱冒烟未通过: exitCode=${exitCode}, status=${String(result.status)}, detail=${JSON.stringify(result).slice(0, 600)}`
      )
    }

    return result
  } finally {
    fs.rmSync(userDataDir, { recursive: true, force: true })
    // runSmoke 会在 cwd 双落盘 smoke-result.json；若原本不存在则一并清理，避免污染工作区
    if (!hadCwdSmokeFile && fs.existsSync(cwdSmokeFile)) {
      try {
        fs.rmSync(cwdSmokeFile, { force: true })
      } catch {
        // ignore
      }
    }
  }
}

async function main() {
  const errors = []

  const windowSource = fs.readFileSync(WINDOW_TS, 'utf8')
  errors.push(...checkWindowSandboxSource(windowSource))

  if (fs.existsSync(PRELOAD_OUT)) {
    const preloadSource = fs.readFileSync(PRELOAD_OUT, 'utf8')
    errors.push(...checkPreloadBundleRequires(preloadSource))
  } else {
    console.log('info out/preload/index.js 尚不存在，跳过构建产物扫描（将由运行时检查兜底）')
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`FAIL ${err}`)
    process.exit(1)
  }
  console.log('ok   静态断言：window.ts 已启用 sandbox: true 且 preload 产物仅 require("electron")')

  if (!process.argv.includes('--static-only')) {
    const smoke = await runRealSandboxSmoke()
    console.log(`ok   真沙箱冒烟通过：status=${smoke.status}（未传 --no-sandbox，临时 userData 已清理）`)
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`FAIL ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}

module.exports = {
  checkWindowSandboxSource,
  checkPreloadBundleRequires
}
