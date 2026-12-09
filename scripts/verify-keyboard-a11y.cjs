/**
 * 验证两处键盘可达性修复 —— **静态源码断言，不是行为测试**。
 *
 * 用法：node scripts/verify-keyboard-a11y.cjs
 *
 * 定性（重要，别误读）：本脚本扫 FileExplorer.tsx / ConnectionSidebar.tsx 的源码
 * 文字，断言「同一行元素内既有 tabIndex 又有 onKeyDown」「Delete 前先 setSelected」
 * 这类结构事实。它能防住「改回去」的回归，成本极低；
 * 但它**不验证键盘事件真能触发** —— 断言通过不代表按 Tab 真的落到了那一行。
 * 真正的行为覆盖（CDP Input.dispatchKeyEvent：Tab 聚焦 → Enter 展开 → Delete 弹框）
 * 要等 lab server 那轮和隧道 e2e 一起补。
 * 另外它依赖具体写法：重构一次文件结构就可能误伤，误伤时优先核代码再看脚本。
 *
 * 背景（Prism 报的 P2-7 / P2-8）：
 *   P2-7 文件树行是不可聚焦的 div，Tab 键落不到上面，§5.5 的 focus-visible
 *        约束在文件树上等于摆设；而连接列表的行有 tabIndex + Enter/Delete，
 *        两处手感不一致。
 *   P2-8 连接列表：单击不选中（有意设计，避免高亮干扰视线），
 *        于是 Tab 到某行直接按 Delete 时 selectedIds 是空的，
 *        弹出「删除选中的 0 条连接」——用户以为要删这行，确认后什么都没发生。
 */
const path = require('node:path')
const { readModuleSource } = require('./lib/read-module.cjs')

const ROOT = path.join(__dirname, '..')
let failed = 0
function check(name, ok, extra) {
  if (ok) console.log(`  ok   ${name}`)
  else {
    failed++
    console.log(`  FAIL ${name}${extra !== undefined ? ' -> ' + JSON.stringify(extra) : ''}`)
  }
}

const read = (p) => readModuleSource(ROOT, p)

/*
 * 切出文件树行元素自身的源码片段。
 *
 * 旧写法是「从 data-file-path 锚点往后取 1400/2200 个字符」——窗口宽度得跟着
 * 行内分支数量手动调，多一条 key 分支就得放宽一次，放宽到看不出东西时断言等于没有。
 * 这里改成按标签配对收口：从锚点往前找到行元素的 '<div'，再向后数同名开闭标签，
 * 直到栈空。截断在元素边界上，行内怎么写都不影响判定。
 */
function sliceRowElement(source) {
  const anchor = source.indexOf('data-file-path={file.path}')
  if (anchor < 0) return ''
  const open = source.lastIndexOf('<div', anchor)
  if (open < 0) return ''
  const tag = /^<([a-zA-Z][\w.-]*)/.exec(source.slice(open))
  if (!tag) return ''
  const name = tag[1]
  const re = new RegExp(`<${name}\\b|</${name}>`, 'g')
  re.lastIndex = open
  let depth = 0
  let match
  while ((match = re.exec(source))) {
    if (match[0].startsWith('</')) depth -= 1
    else depth += 1
    if (depth === 0) return stripComments(source.slice(open, match.index + match[0].length))
  }
  return stripComments(source.slice(open))
}

/*
 * 注释里也会出现 `tabIndex={0}` / `onKeyDown` 这些字面量（本文件的行注释就在讲它们），
 * 不剥掉的话断言能被自己写的说明文字喂饱 —— 属性删了照样绿。
 */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
}

function main() {
  /* ---------------- P2-7 文件树行键盘可达 ---------------- */
  const explorer = read('src/renderer/src/components/files/FileExplorer.tsx')

  check('FileExplorer 里有 tabIndex', /tabIndex=\{0\}/.test(explorer))
  check('FileExplorer 行有 focus-visible 样式', /focus-visible:bg-hover/.test(explorer))
  /*
   * 断言行元素本身带 onKeyDown，而不是「"onKeyDown" 这几个字出现在一个 2400 字符的窗口里」。
   * 窗口法在行内新增按键分支时既可能误红、也可能把别处的 handler 认成这一行的；
   * 直接切到行元素（data-file-path 那个 div）内部再断言，改多少分支都只认真身。
   */
  const explorerRow = sliceRowElement(explorer)
  check('FileExplorer 行绑定了 onKeyDown', /onKeyDown=\{/.test(explorerRow))
  check(
    'Enter 在目录上走 toggleDir',
    /if \(isDir\) (?:ctx\.)?toggleDir\(file\.path\)/.test(explorer)
  )
  // ExplorerRow 拆出后行内通过 ctx.openFile 转发，需同时核实 FileExplorer 将其绑定到 openEditor
  check(
    'Enter 在文件上走 openEditor',
    /else void openEditor\(sessionId, file\.path\)/.test(explorer) ||
      (/else ctx\.openFile\(file\.path\)/.test(explorer) &&
        /openFile:\s*\(\s*path\s*\)\s*=>\s*void openEditor\(sessionId,\s*path\)/.test(explorer))
  )
  check('Delete 打开消除确认（不直接删）', /setPendingDelete\(file\)/.test(explorer))

  /*
   * 计数断言：行元素（data-file-path 那个 div）必须同时有 tabIndex 与 onKeyDown。
   * 光在别处出现 tabIndex 不算 —— 侧栏那些按钮本来就有。
   */
  check('同一行元素内既有 tabIndex 又有 onKeyDown',
    explorerRow.includes('tabIndex={0}') && explorerRow.includes('onKeyDown'),
    { hasTabIndex: explorerRow.includes('tabIndex={0}'), hasKeyDown: explorerRow.includes('onKeyDown') })
  // 用全文而非 rowBlock 窗口：Delete 分支距 data-file-path 锚点超过 1400 字符
  check('Delete 前先 setSelected，保证删的是焦点行',
    /e\.key === 'Delete'[\s\S]{0,200}?setSelected\(file\.path\)/.test(explorer))

  /* ---------------- P2-8 Delete 删焦点行而非空集 ---------------- */
  const sidebar = read('src/renderer/src/components/connections/ConnectionSidebar.tsx')

  check('侧栏行有 tabIndex', /tabIndex=\{0\}/.test(sidebar))
  check('Delete 分支内含 selectedIds.has 判断',
    /e\.key === 'Delete'[\s\S]{0,600}?selectedIds\.has\(c\.id\)/.test(sidebar))
  check('不在选中集时把自己塞进集合',
    /if \(!selectedIds\.has\(c\.id\)\) \{[\s\S]{0,160}?setSelectedIds\(new Set\(\[c\.id\]\)\)/.test(sidebar))
  check('确认后遇到空集直接返回（不弹「已删除 0 条」）',
    /if \(ids\.length === 0\) \{[\s\S]{0,200}?return/.test(sidebar))

  console.log(`\n${failed === 0 ? '键盘可达性回归全部通过' : `${failed} 项失败`}`)
  process.exit(failed === 0 ? 0 : 1)
}

main()
