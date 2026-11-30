/**
 * 命令变量表回归：编辑弹窗回填时必须保留 defaultValue / required。
 * 用法：node scripts/verify-command-vars.cjs
 *
 * 背景（v2.5.4 线上 bug）：变量同步原本放在 useEffect 里，依赖 detectedKey。
 * 弹窗打开时 hydration effect 先 setCommand(initial.command)，同一 commit 里
 * 同步 effect 的闭包仍拿着上一次渲染的空 command —— 它先把 variables 冲成 []
 * 并丢掉 defaultValue / required，下一轮再按变量名重建。表现为「默认值和必填
 * 看起来没保存」，聚焦或重开后依旧为空。
 *
 * 因此这里断言两层：
 *   1. 纯函数：按文本重建变量表时保留同名配置（修复的核心）。
 *   2. 调用点：hydration 必须把 initial.variables 传进去；文本改动必须把
 *      prev 传进去。改回旧写法时本脚本会点名 CommandEditor.tsx 行号变红。
 */
const path = require('path')
const fs = require('fs')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const out = path.join(ROOT, '.tsc-verify', 'command-vars.cjs')
fs.mkdirSync(path.dirname(out), { recursive: true })
esbuild.buildSync({
  entryPoints: [path.join(ROOT, 'src/renderer/src/lib/commandVariables.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: out,
  alias: { '@shared': path.join(ROOT, 'src/shared') },
  logLevel: 'error'
})
const { extractVarNames, syncCommandVariables } = require(out)

let pass = 0
let fail = 0
function ok(name, cond, extra) {
  if (cond) pass++
  else {
    fail++
    console.log(`  \u2717 ${name}${extra ? `\n    ${extra}` : ''}`)
  }
}
function eq(name, got, want) {
  const g = JSON.stringify(got)
  const w = JSON.stringify(want)
  ok(name, g === w, `得到 ${g}\n    期望 ${w}`)
}

const time = {
  name: 'time',
  type: 'text',
  defaultValue: '2026-11-30 08:00',
  required: true
}

/* ---------------------------------------------------------------- *
 *  纯函数：保留同名配置
 * ---------------------------------------------------------------- */
eq('回填保留 defaultValue', syncCommandVariables('echo {{time}}', [time])[0].defaultValue, time.defaultValue)
eq('回填保留 required', syncCommandVariables('echo {{time}}', [time])[0].required, true)
eq('回填结果完整等于原变量', syncCommandVariables('echo {{time}}', [time]), [time])

const added = syncCommandVariables('a {{a}} b {{b}}', [
  { name: 'a', type: 'text', defaultValue: 'A', required: true }
])
eq('新增变量补默认项', added[1], { name: 'b', type: 'text', required: false })
eq('新增时已有变量仍保留配置', added[0], {
  name: 'a',
  type: 'text',
  defaultValue: 'A',
  required: true
})

eq(
  '文本删掉的变量从表中移除',
  syncCommandVariables('only {{a}}', [
    { name: 'a', type: 'text' },
    { name: 'b', type: 'text', defaultValue: 'B', required: true }
  ]).map((v) => v.name),
  ['a']
)

eq(
  '变量顺序跟随文本出现顺序',
  syncCommandVariables('{{b}} {{a}}', [
    { name: 'a', type: 'text', defaultValue: 'A' },
    { name: 'b', type: 'text', defaultValue: 'B' }
  ]).map((v) => v.name),
  ['b', 'a']
)

eq('重复变量名只保留一个', extractVarNames('{{x}} {{x}}'), ['x'])
eq('空命令得到空变量表', syncCommandVariables('', [time]), [])
eq('清空命令后变量表清空', syncCommandVariables('run', [time]), [])
eq('允许 {{ name }} 带空格', extractVarNames('{{ time }}'), ['time'])
eq(
  '带空格写法也保留同名配置',
  syncCommandVariables('echo {{ time }}', [time])[0],
  time
)
eq('非法变量名忽略', extractVarNames('{{1bad}} {{good}}'), ['good'])

const previous = [{ name: 'a', type: 'text', defaultValue: 'A', required: true }]
const snapshot = JSON.stringify(previous)
syncCommandVariables('{{a}} {{b}}', previous)
eq('不修改传入的 previous 数组', JSON.stringify(previous), snapshot)

/* ---------------------------------------------------------------- *
 *  调用点：旧写法（effect 同步）会让上面全部失效
 * ---------------------------------------------------------------- */
const editorPath = path.join(ROOT, 'src/renderer/src/components/commands/CommandEditor.tsx')
const editor = fs.readFileSync(editorPath, 'utf8')
const lines = editor.split(/\r?\n/)

function lineOf(needle) {
  const i = lines.findIndex((l) => l.includes(needle))
  return i < 0 ? null : i + 1
}
function where(line) {
  return line ? `CommandEditor.tsx:${line}` : 'CommandEditor.tsx（未找到）'
}

const hydrateLine = lineOf('setVariables(syncCommandVariables(')
ok(
  'hydration 用 syncCommandVariables 重建变量表',
  hydrateLine !== null,
  where(hydrateLine)
)
ok(
  'hydration 必须传入 initial.variables（否则默认值/必填被冲掉）',
  hydrateLine !== null && lines[hydrateLine - 1].includes('initial?.variables'),
  `${where(hydrateLine)}\n    ${hydrateLine ? lines[hydrateLine - 1].trim() : ''}`
)

const changeLine = lineOf('syncCommandVariables(next, prev)')
ok(
  '文本改动时把 prev 传给 syncCommandVariables',
  changeLine !== null,
  where(changeLine)
)

ok('不再用 detectedKey effect 同步变量', !editor.includes('detectedKey'), 'CommandEditor.tsx')
ok(
  '不再从 command 的 useMemo 派生变量名',
  !/useMemo\(/.test(editor) || !editor.includes('detectedNames'),
  'CommandEditor.tsx'
)

/* ---------------------------------------------------------------- *
 *  汇总
 * ---------------------------------------------------------------- */
console.log(`\n命令变量回归：${pass} 通过 / ${fail} 失败`)
if (fail > 0) process.exit(1)
