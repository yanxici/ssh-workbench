/**
 * 从 CHANGELOG.md 现抽本版条目，作为 Release 正文。
 *
 * 两种内容，两种读者：
 *   - CHANGELOG 的详细条目 = 工程记录（根因、文件路径、验证项），留在仓库里；
 *   - 标记块 <!-- release-notes:start --> … <!-- release-notes:end --> =
 *     用户看的「更新了什么」，发版时只有这一段进 Release 页面。
 *
 * 没有标记块时退回整段（兼容旧条目）；verify-release-notes 会要求本版必须有
 * 标记块，并且长度不超过 MAX_CHARS —— 用户不该在 Release 页面读实现细节。
 *
 * 硬门禁与以前一致：条目不存在、或正文 < MIN_CHARS（占位符）时 exit 1，
 * 不做「拿别的版本顶上」的回退 —— v1.7 的日志挂到 v1.8 上比空日志更误导。
 *
 * 用法：
 *   node scripts/extract-release-notes.cjs 2.2.1            # 打到 stdout
 *   node scripts/extract-release-notes.cjs 2.2.1 notes.md   # 写到文件
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const MIN_CHARS = 200
/** 用户视角的更新说明上限：超过这个长度就不叫「更新了啥」了 */
const MAX_CHARS = 1600
const START = '<!-- release-notes:start -->'
const END = '<!-- release-notes:end -->'

function sectionLines(ver) {
  const lines = fs.readFileSync(path.join(ROOT, 'CHANGELOG.md'), 'utf8').split(/\r?\n/)
  const esc = String(ver).replace(/^v/, '').replace(/\./g, '\\.')
  const start = lines.findIndex((l) => new RegExp('^##\\s*\\[' + esc + '\\]').test(l))
  if (start < 0) throw new Error('CHANGELOG.md 没有 [' + ver + '] 条目 —— 先补 CHANGELOG 再发版')
  // 段落到下一个 ## 标题或文件末尾的链接定义块为止
  let end = start + 1
  while (end < lines.length && !/^##\s/.test(lines[end]) && !/^\[[^\]]+\]:\s/.test(lines[end])) end++
  return lines.slice(start + 1, end)
}

function markedBlock(ver) {
  const section = sectionLines(ver)
  const s = section.findIndex((l) => l.trim() === START)
  if (s < 0) return null
  const e = section.findIndex((l, i) => i > s && l.trim() === END)
  if (e < 0) throw new Error('CHANGELOG.md [' + ver + '] 的 release-notes:start 没有配对的 end')
  return section.slice(s + 1, e).join('\n').trim()
}

function extract(version) {
  const ver = String(version).replace(/^v/, '')
  const marked = markedBlock(ver)
  const body = marked ?? sectionLines(ver).join('\n').trim()
  if (body.length < MIN_CHARS) {
    throw new Error('CHANGELOG.md 的 [' + ver + '] 正文只有 ' + body.length + ' 字符（下限 ' + MIN_CHARS + '），疑似占位符')
  }
  return body + '\n'
}

if (require.main === module) {
  const [version, out] = process.argv.slice(2)
  try {
    if (!version) throw new Error('用法: node scripts/extract-release-notes.cjs <version> [outFile]')
    const body = extract(version)
    if (out) fs.writeFileSync(out, body, 'utf8')
    else process.stdout.write(body)
    const which = markedBlock(String(version).replace(/^v/, '')) ? '短摘要块' : '整段（本版没有短摘要块）'
    console.error('Release 正文取自 CHANGELOG.md [' + version + ']' + which + '：' + body.trim().length + ' 字符')
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
}

module.exports = { extract, markedBlock, MIN_CHARS, MAX_CHARS, START, END }
