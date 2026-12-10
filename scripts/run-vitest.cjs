#!/usr/bin/env node
/**
 * Windows 盘符大小写归一化包装（scripts/run-vitest.cjs）
 *
 * Windows 终端以小写盘符（如 d:\...）启动时，Node 按 file:///d:/ 加载 vitest.mjs，
 * 而 Vite 内部 realpath 会归一化为 file:///D:/，导致 ESM 缓存加载两份 vitest 实例并报错
 * "Vitest failed to find the current suite"。统一用 fs.realpathSync.native 规范化根目录与入口。
 */

'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = fs.realpathSync.native(path.resolve(__dirname, '..'))
const entry = path.join(root, 'node_modules', 'vitest', 'vitest.mjs')

const res = spawnSync(process.execPath, [entry, ...process.argv.slice(2)], {
  cwd: root,
  env: process.env,
  stdio: 'inherit'
})

process.exit(res.status ?? 1)
