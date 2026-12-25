'use strict'
const fs = require('node:fs')
const path = require('node:path')

/**
 * 读取样式入口及其直接 `@import './*.css'` 子文件，按声明顺序拼接。
 * 供静态门禁脚本在 CSS 模块化拆分后继续断言完整样式表。
 */
function readAllStyles(root, entryRel = 'src/renderer/src/styles/index.css') {
  const entryPath = path.join(root, entryRel)
  const dir = path.dirname(entryPath)
  const entry = fs.readFileSync(entryPath, 'utf8')
  const parts = [entry]
  for (const m of entry.matchAll(/@import\s+['"](\.\/[^'"]+\.css)['"]/g)) {
    const child = path.join(dir, m[1])
    if (fs.existsSync(child)) parts.push(fs.readFileSync(child, 'utf8'))
  }
  return parts.join('\n')
}

module.exports = { readAllStyles }
