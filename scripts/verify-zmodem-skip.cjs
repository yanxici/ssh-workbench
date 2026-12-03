/**
 * ZMODEM 跳过/续传/落盘细节回归。
 *
 * 协议层验证 skipReceive 与 ZRPOS 偏移；主进程落盘验证 safeFileName、
 * skipExisting、变大覆盖、编号副本、.part 续传和原子收尾。
 *
 * 用法：node scripts/verify-zmodem-skip.cjs
 */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const esbuild = require('esbuild')
const { receiveFromPeer, ROOT } = require('./lib/zmodem-native-harness.cjs')

const OUT = path.join(ROOT, '.tsc-verify')
const BUNDLE = path.join(OUT, 'zmodem-files-test.cjs')
fs.mkdirSync(OUT, { recursive: true })
esbuild.buildSync({
  stdin: {
    contents: `export * from './src/main/ssh/zmodemFiles'`,
    resolveDir: ROOT,
    loader: 'ts'
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: BUNDLE,
  logLevel: 'error'
})
const files = require(BUNDLE)

let pass = 0
let fail = 0
const fails = []
function check(name, ok, detail = '') {
  if (ok) {
    pass += 1
    return
  }
  fail += 1
  const frame = (new Error().stack || '')
    .split('\n')
    .slice(2)
    .find((line) => line.includes('verify-zmodem-skip.cjs'))
  const line = frame?.match(/:(\d+):\d+\)?$/)?.[1]
  fails.push(
    `${name}${detail ? ' -> ' + detail : ''}${line ? ` @ scripts/verify-zmodem-skip.cjs:${line}` : ''}`
  )
}

async function protocolSuite() {
  const skipped = await receiveFromPeer({
    accept: false,
    files: [
      { name: 'skip-a.bin', data: Buffer.from('a'.repeat(300)) },
      { name: 'skip-b.bin', data: Buffer.from('b'.repeat(400)) }
    ]
  })
  check('skip 后仍能继续下一个 offer', skipped.done && skipped.peerEnded, skipped.error ?? '')
  check(
    '两个 offer 都收到并跳过',
    skipped.offers.length === 2 && skipped.skips.length === 2,
    JSON.stringify({ offers: skipped.offers.length, skips: skipped.skips })
  )
  check(
    '跳过文件不落任何数据',
    skipped.received.every((chunk) => chunk.length === 0)
  )

  const data = Buffer.from(Array.from({ length: 2048 }, (_, index) => index & 0xff))
  const resumed = await receiveFromPeer({
    files: [{ name: 'resume.bin', data }],
    onOffer: () => 512
  })
  check('ZRPOS 续传完成', resumed.done && resumed.peerEnded, resumed.error ?? '')
  check('续传只收偏移之后的数据', resumed.received[0].equals(data.subarray(512)))
  check(
    '首块写盘偏移等于 ZRPOS',
    resumed.writeOffsets.length > 0 && resumed.writeOffsets[0] === 512,
    `offsets=${resumed.writeOffsets.slice(0, 4).join(',')}`
  )
}

function pathSuite() {
  const traversal = files.safeFileName('..\\..\\evil.txt')
  check(
    '去目录穿越',
    !traversal.includes('\\') && !traversal.includes('/') && traversal.includes('evil.txt'),
    traversal
  )
  check('保留设备名加前缀', files.safeFileName('CON') === '_CON')
  check('保留设备名带扩展名', files.safeFileName('COM1.txt') === '_COM1.txt')
  check('Windows 非法字符替换', files.safeFileName('a:b*c?.txt') === 'a_b_c_.txt')
  check('尾点与空格清理', files.safeFileName('name. . ') === 'name')
  check('空名回退', files.safeFileName('') === 'download.bin')
  check('过长的名字截断', files.safeFileName('x'.repeat(260) + '.txt').length <= 200)
  check(
    '超长中文名仍保留扩展名',
    files.safeFileName('中'.repeat(300) + '.txt').endsWith('.txt')
  )
}

async function receivePlanSuite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portix-zm-plan-'))
  try {
    fs.writeFileSync(path.join(dir, 'same.bin'), Buffer.alloc(100))
    const same = files.planReceive(dir, 'same.bin', 100, true, new Set())
    check('同名同大小直接跳过', same.skip === true)

    fs.writeFileSync(path.join(dir, 'grow.bin'), Buffer.alloc(100))
    const grow = files.planReceive(dir, 'grow.bin', 200, true, new Set())
    check('远端变大时覆盖原文件', grow.skip === false && grow.overwrite === true)

    fs.writeFileSync(path.join(dir, 'small.bin'), Buffer.alloc(100))
    const small = files.planReceive(dir, 'small.bin', 50, true, new Set())
    check('远端更小时另存编号副本', small.finalPath !== path.join(dir, 'small.bin'))

    fs.writeFileSync(path.join(dir, 'part.bin.part'), Buffer.alloc(40))
    const part = files.planReceive(dir, 'part.bin', 200, false, new Set())
    check('存在 .part 时从其中断点续传', part.offset === 40, `offset=${part.offset}`)

    fs.writeFileSync(path.join(dir, 'bigpart.bin.part'), Buffer.alloc(500))
    const bigpart = files.planReceive(dir, 'bigpart.bin', 200, false, new Set())
    check('.part 超过远端大小时按远端大小截断', bigpart.offset === 200)

    const first = files.planReceive(dir, 'dup.bin', 10, false, new Set())
    const claimed = new Set()
    const one = files.planReceive(dir, 'dup.bin', 10, false, claimed)
    const two = files.planReceive(dir, 'dup.bin', 10, false, claimed)
    check('同批次重名自动编号', one.finalPath !== two.finalPath)
    check('首次落点不被改写', first.finalPath === path.join(dir, 'dup.bin'))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function partWriteSuite() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portix-zm-write-'))
  try {
    fs.writeFileSync(path.join(dir, 'data.bin.part'), Buffer.from('hello '))
    const plan = files.planReceive(dir, 'data.bin', 11, false, new Set())
    check('写入前识别 .part 续传偏移', plan.offset === 6)
    const handle = await files.openReceiveFile(plan)
    await handle.write(Buffer.from('world'), 0, 5, plan.offset)
    await handle.close()
    const finalPath = await files.finishReceiveFile(plan, null, new Set())
    check('收尾后 .part 改名为正式文件', fs.existsSync(finalPath))
    check('.part 不再残留', !fs.existsSync(plan.partPath))
    check('续传内容正确', fs.readFileSync(finalPath, 'utf8') === 'hello world')

    const discardPlan = files.planReceive(dir, 'discard.bin', 10, false, new Set())
    fs.writeFileSync(discardPlan.partPath, Buffer.from('partial'))
    files.discardReceiveFile(discardPlan, new Set())
    check('取消时清理 .part', !fs.existsSync(discardPlan.partPath))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  await protocolSuite()
  pathSuite()
  await receivePlanSuite()
  await partWriteSuite()

  console.log('')
  if (fails.length > 0) {
    console.log('失败项：')
    for (const item of fails) console.log('  FAIL  ' + item)
    console.log('')
  }
  console.log(`结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch((err) => {
  console.error('验证脚本异常：', err)
  process.exit(1)
})
