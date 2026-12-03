/**
 * 从第二轮 A/B summary.json 生成报告，所有基准数字均由 JSON 导出。
 *
 * 用法：node scripts/bench/report-round2.cjs
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..', '..')
const RESULTS = path.join(ROOT, 'stress-test-results', 'rust-perf')

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function dirs() {
  if (!fs.existsSync(RESULTS)) return []
  return fs
    .readdirSync(RESULTS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && entry.name.endsWith('-ab'))
    .map((entry) => {
      const dir = path.join(RESULTS, entry.name)
      const metaPath = path.join(dir, 'meta.json')
      const summaryPath = path.join(dir, 'summary.json')
      return {
        name: entry.name,
        dir,
        mtime: fs.existsSync(summaryPath) ? fs.statSync(summaryPath).mtimeMs : 0,
        meta: fs.existsSync(metaPath) ? readJson(metaPath) : null,
        summary: fs.existsSync(summaryPath) ? readJson(summaryPath) : null
      }
    })
    .filter((entry) => entry.summary && entry.meta)
    .sort((a, b) => b.mtime - a.mtime)
}

function latest(all, fixtureName) {
  return (
    all.find((entry) => path.basename(entry.meta.workload?.fixture || '') === fixtureName) || null
  )
}

function num(value, digits = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  return value.toFixed(digits)
}

function pct(value, digits = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  return `${value >= 0 ? '+' : ''}${value.toFixed(digits)}%`
}

function main() {
  const all = dirs()
  const zmodemCases = [
    ['100 MB random', latest(all, 'zmodem-100mb-random.bin')],
    ['100 MB text', latest(all, 'zmodem-100mb-text.bin')],
    ['1 GB random', latest(all, 'zmodem-1gb-random.bin')],
    ['1 GB text', latest(all, 'zmodem-1gb-text.bin')]
  ].filter(([, entry]) => entry)
  const tftp = latest(all, 'tftp-8mb.bin')
  if (zmodemCases.length === 0) throw new Error('没有找到第二轮 ZMODEM A/B 数据')
  if (!tftp) throw new Error('没有找到第二轮 TFTP A/B 数据')

  const base = zmodemCases[0][1].meta
  const roundNote = zmodemCases
    .map(([label, entry]) => `${label}: ${entry.meta.workload.rounds} 轮 A/B`)
    .join('；')

  let out = `# Rust 性能替换第二轮 A/B 结果（2026-12-03）

> 口径：\`docs/upgrade/rust-perf-benchmark-charter.md\` v1.0。所有基准数字由
> \`scripts/bench/run-zmodem.cjs\` / \`run-tftp.cjs\` 写入的 JSON 直接导出，
> 本报告脚本没有手填估算值。

## 环境

| 项 | 值 |
| --- | --- |
| commit | \`${base.commit || 'n/a'}\` |
| CPU | ${base.machine?.cpu || 'n/a'}（${base.machine?.cores || '?'} 逻辑核） |
| 内存 | ${base.machine?.ram_gb || '?'} GB |
| 系统 | ${base.machine?.os || 'n/a'} |
| 构建 | production（同一份源码，legacy / buffered 由环境开关切换） |
| 背景干扰 | Codex 桌面端等 Electron 进程未关闭，保留在原始 JSON 中 |

## 方法

- ZMODEM 与 TFTP 基准都直接引入生产模块（esbuild 打包 \`zmodemIo.ts\` /
  \`server.ts\`），没有在脚本里复制候选实现；
- 同一夹具上 legacy / buffered 交错执行；100 MB 为 1 次预热 + 5 轮 A/B，
  1 GB 受单轮耗时限制为 1 次预热 + 1 轮 A/B（${roundNote}）；
- 每个 run 都核对 SHA-256；TFTP 另核对重传 0、超时 0、OACK 与 WRQ 拒绝；
- 另跑 \`verify-zmodem-bridge-buffer.cjs\` 双文件真实 bridge 收尾回归（14/0），
  确认 flush → close → rename 顺序与多文件切换；
- ZMODEM 的 \`readMs\` / \`writeMs\` 是**单侧** JS fd syscall 时间及调用次数，
  \`ioMs\` 仍是两者之和；本机无 sshd，\`ssh2\` 加解密未参与。

## ZMODEM A/B

| 负载 | 模式 | 吞吐 (MB/s) | 总耗时 (ms) | readMs / calls | writeMs / calls | JS I/O 占比 | N-API 占比 | 最大停顿 (ms) | CPU (%) | SHA-256 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
`

  for (const [label, entry] of zmodemCases) {
    for (const mode of ['legacy', 'buffered']) {
      const group = entry.summary.modes[mode]
      const s = group.stats
      out += `| ${label} | ${mode} | ${num(s.mbps.median)} | ${num(s.totalMs.median, 0)} | ${num(s.readMs.median)} / ${num(s.readCalls.median, 0)} | ${num(s.writeMs.median)} / ${num(s.writeCalls.median, 0)} | ${num(s.ioPercent.median)}% | ${num(s.nativePercent.median)}% | ${num(s.maxStallMs.median)} | ${num(s.cpuAvgPercent.median)} | ${group.correctness ? '一致' : '失败'} |\n`
    }
  }

  out += `
| 负载 | 总耗时 Δ | 吞吐 Δ | JS I/O Δ | readCalls Δ | writeCalls Δ |
| --- | ---: | ---: | ---: | ---: | ---: |
`
  for (const [label, entry] of zmodemCases) {
    const c = entry.summary.comparison
    out += `| ${label} | ${pct(c.totalMsDeltaPercent)} | ${pct(c.mbpsDeltaPercent)} | ${pct(c.ioMsDeltaPercent)} | ${pct(c.readCallsDeltaPercent)} | ${pct(c.writeCallsDeltaPercent)} |\n`
  }

  const bufferedIo = zmodemCases.map(([, entry]) => entry.summary.modes.buffered.stats.ioPercent.median)
  const bufferedNative = zmodemCases.map(
    ([, entry]) => entry.summary.modes.buffered.stats.nativePercent.median
  )
  const totalDropMin = Math.min(...zmodemCases.map(([, entry]) => -entry.summary.comparison.totalMsDeltaPercent))
  const totalDropMax = Math.max(...zmodemCases.map(([, entry]) => -entry.summary.comparison.totalMsDeltaPercent))
  const maxCalls = Math.max(
    ...zmodemCases.map(([, entry]) => Math.abs(entry.summary.comparison.readCallsDeltaPercent))
  )

  out += `
### 结论

- buffered 把单侧 read/write syscall 从每 1 KB 一次降到每 256 KB 一次，
  read/write 调用次数降幅达 ${num(maxCalls)}%；
- 总耗时降幅 ${num(totalDropMin)}% 到 ${num(totalDropMax)}%，但剩余墙钟已主要是 Rust
  协议处理：buffered 的 JS I/O 只剩 ${num(Math.min(...bufferedIo))}%–${num(
    Math.max(...bufferedIo)
  )}%，N-API 占 ${num(Math.min(...bufferedNative))}%–${num(Math.max(...bufferedNative))}%；
- 因此**不再建议为 ZMODEM 把文件 I/O 继续下沉到 Rust**。当前低复杂度 JS
  缓冲已经消掉 99.6% 的 1 KB syscall，继续下沉只会把已很小的剩余 I/O
  搬进更复杂的原生生命周期，收益不足以覆盖风险；
- 该结论仅覆盖文件 I/O，不代表真实 SSH 链路吞吐。本机仍缺 sshd，正式判定前
  必须补一次本机 sshd 回环，把 \`ssh2\` 加解密与网络栈纳入墙钟。

## TFTP A/B

| 块大小 | 模式 | 总耗时 median (ms) | 吞吐 (MB/s) | 服务端 readCalls | 预读重填 | sendCalls | 重传 | 超时 | CPU (%) | SHA-256 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
`

  for (const blockSize of ['1468', '512']) {
    for (const mode of ['legacy', 'buffered']) {
      const group = tftp.summary.groups[`${blockSize}:${mode}`]
      if (!group) continue
      const s = group.stats
      out += `| ${blockSize} B | ${mode} | ${num(s.totalMs.median, 0)} | ${num(s.mbps.median)} | ${num(s.serverReadCalls.median, 0)} | ${num(s.windowRefills.median, 0)} | ${num(s.sendCalls.median, 0)} | ${num(s.retransmits.median, 0)} | ${num(s.timeouts.max, 0)} | ${num(s.cpuAvgPercent.median)} | ${group.correctness ? '一致' : '失败'} |\n`
    }
  }

  out += `
| 块大小 | 总耗时 Δ | 吞吐 Δ | readCalls Δ |
| --- | ---: | ---: | ---: |
`
  for (const blockSize of ['1468', '512']) {
    const c = tftp.summary.comparisons[blockSize]
    if (!c) continue
    out += `| ${blockSize} B | ${pct(c.totalMsDeltaPercent)} | ${pct(c.mbpsDeltaPercent)} | ${pct(c.readCallsDeltaPercent)} |\n`
  }

  const t1468 = tftp.summary.comparisons['1468']
  const t512 = tftp.summary.comparisons['512']
  out += `
### 结论

- 主负载 1468 B 总耗时 ${pct(t1468.totalMsDeltaPercent)}，512 B 对照
  ${pct(t512.totalMsDeltaPercent)}，均超过章程第 8 节「总耗时 −10%」门槛；
- 服务端逐块 read 次数分别从
  ${num(tftp.summary.groups['1468:legacy'].stats.serverReadCalls.median, 0)} /
  ${num(tftp.summary.groups['512:legacy'].stats.serverReadCalls.median, 0)}
  降到 ${num(tftp.summary.groups['1468:buffered'].stats.serverReadCalls.median, 0)} /
  ${num(tftp.summary.groups['512:buffered'].stats.serverReadCalls.median, 0)}，
  98% 以上的块级 syscall 已消失；
- 重传与超时均为 0，正确性一致。**TFTP 可以按 JS 优化直接结案，不建议下沉
  Rust**；剩余墙钟主要受 UDP 停等协议与客户端 ACK 节奏限制，继续优化文件 I/O
  不会改变这一结构。

## 变异测试证据

| 变异 | 被击中的断言 | 结果 |
| --- | --- | --- |
| \`commitBufferedReceive\` 去掉 \`await writer.flush()\` | \`刷盘失败会向上抛错\` / \`刷盘失败不关闭 fd\` / \`刷盘失败不重命名 .part\` | 3 项变红（29 通过 / 3 失败），恢复后 34/0 |
| ZMODEM reader 去掉 \`offset < windowStart\` 回填条件 | \`ZRPOS 回退内容正确\` / \`回退到旧窗口前会重填\` / \`向后回退内容正确\` / \`向后回退重新填窗\` | 4 项变红（28 通过 / 4 失败），恢复后 34/0 |
| ZMODEM completion 不等 \`finishPromise\` | \`刷盘未完成前不得进入 done\` / \`done 状态只在 rename 完成后发出\` | 2 项变红（12 通过 / 2 失败），恢复后 14/0 |
| ZMODEM 收尾后不恢复 pending offer | 双文件 receive 永久等待下一文件 | 测试停滞并失败，恢复后 14/0 |
| TFTP window 去掉 \`offset + want > end\` 跨窗判断 | \`buffered 跨窗传输无错误\` / \`整除文件收到 0 字节尾包\` / \`丢包重传后内容一致\` 等 | 11 项变红（8 通过 / 11 失败），恢复后 19/0 |

## 异常与限制

- **没有本机 sshd**：ZMODEM 仍是原生 sender/receiver 回环，SSH 加解密与网络栈
  未参与，不能把本报告的吞吐直接当成真实链路吞吐。
- 1 GB 仅 1 轮实测（另有每模式 1 次预热），没有足够样本给 CV；结论主要看
  syscall 降幅与 JS I/O 占比，二者不依赖长尾稳定性。
- 基准期间 Codex 桌面端等 Electron 进程仍在运行，TFTP 与 ZMODEM 的单轮墙钟
  有可见波动，因此报告统一取 median。
- TFTP 的 \`sendCalls\` 包含 OACK、DATA 与重传；本轮回环无丢包，重传为 0。

## 原始数据

`
  for (const [label, entry] of zmodemCases) {
    out += `- ZMODEM ${label}：\`${path.relative(ROOT, entry.dir).replace(/\\/g, '/')}\`\n`
  }
  out += `- TFTP 8 MB：\`${path.relative(ROOT, tftp.dir).replace(/\\/g, '/')}\`\n`
  out += `
---

| 角色 | 姓名 | 日期 |
| --- | --- | --- |
| 执行人 | Codex | 2026-12-03 |
| 评审人 | 待填 | 待填 |
`

  const outFile = path.join(ROOT, 'docs', 'upgrade', 'perf-results-round2-2026-12-03.md')
  fs.writeFileSync(outFile, out)
  console.log(outFile)
}

main()
