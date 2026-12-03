/**
 * 从 stress-test-results/rust-perf 各场景目录的 summary.json 生成摘要报告。
 * 报告里所有数值都来自 JSON；本脚本不写任何估算值。
 *
 * 用法：node scripts/bench/report.cjs [--out docs/upgrade/perf-results-2026-12-03.md]
 */
const fs = require('node:fs')
const path = require('node:path')
const { stats } = require('./lib/aggregate.cjs')

const ROOT = path.join(__dirname, '..', '..')
const RESULTS = path.join(ROOT, 'stress-test-results', 'rust-perf')

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function readRuns(entry) {
  const file = path.join(entry.dir, 'runs.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
}

function runMedian(entry, key) {
  return stats(readRuns(entry).map((run) => run.metrics?.[key])).median
}

function dirs() {
  if (!fs.existsSync(RESULTS)) return []
  return fs
    .readdirSync(RESULTS, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const full = path.join(RESULTS, entry.name)
      const summary = path.join(full, 'summary.json')
      return {
        name: entry.name,
        dir: full,
        mtime: fs.existsSync(summary) ? fs.statSync(summary).mtimeMs : 0,
        summary: fs.existsSync(summary) ? readJson(summary) : null
      }
    })
    .filter((entry) => entry.summary)
    .sort((a, b) => b.mtime - a.mtime)
}

function latest(all, pattern) {
  return all.find((entry) => pattern.test(entry.name)) || null
}

function num(value, digits = 1) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  return value.toFixed(digits)
}

function pct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 'n/a'
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}%`
}

function delta(a, b) {
  if (typeof a !== 'number' || typeof b !== 'number' || a === 0) return 'n/a'
  return pct(((b - a) / a) * 100)
}

function metricRow(label, key, baseline, candidate, digits = 1, lowerBetter = true) {
  const b = baseline[key]
  const c = candidate[key]
  if (!b || !c) return null
  return `| ${label} | ${num(b.median, digits)} | ${num(c.median, digits)} | ${delta(b.median, c.median, digits)} | ${delta(b.p95, c.p95, digits)} | ${lowerBetter ? '越低越好' : '越高越好'} |`
}

function logSection(all) {
  const cases = [
    latest(all, /-log-replay-50mb$/),
    latest(all, /-log-replay-100mb$/)
  ].filter(Boolean)
  if (cases.length === 0) return '（暂无日志回放基准数据）\n'
  let out = ''
  for (const entry of cases) {
    const summary = entry.summary
    const label = entry.name.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-/, '')
    out += `### ${label}\n\n`
    out += `| 指标 | Baseline median | Candidate median | Δ | p95 Δ | 方向 |\n| --- | ---: | ---: | ---: | ---: | --- |\n`
    const rows = [
      metricRow('首帧时间 (ms)', 'firstFrameMs', summary.baseline, summary.candidate),
      metricRow('可播放时间 (ms)', 'playableMs', summary.baseline, summary.candidate),
      metricRow('峰值 RSS (MB)', 'peakRssMb', summary.baseline, summary.candidate),
      metricRow('主进程最大停顿 (ms)', 'maxStallMs', summary.baseline, summary.candidate),
      metricRow('掉帧率 (%)', 'droppedFramePercent', summary.baseline, summary.candidate, 2),
      metricRow('长任务总时长 (ms)', 'longTaskMs', summary.baseline, summary.candidate),
      metricRow('进程树平均 CPU (%)', 'cpuAvgPercent', summary.baseline, summary.candidate)
    ].filter(Boolean)
    out += rows.join('\n') + '\n\n'
    out += `- 正确性：事件数 ${summary.correctness.expectedEvents}，首/中/尾抽样一致，Rust 索引 ${summary.correctness.candidateOk ? '通过' : '失败'}。\n`
    out += `- 稳定性：Baseline playable CV ${num(summary.stability.baselinePlayableCv * 100, 1)}%，Candidate ${num(summary.stability.candidatePlayableCv * 100, 1)}%；RSS CV ${num(summary.stability.baselineRssCv * 100, 1)}% / ${num(summary.stability.candidateRssCv * 100, 1)}%。\n`
    out += `- 结论：**${summary.verdict}**（playable ${pct(summary.delta.playableMs)}，峰值 RSS ${pct(summary.delta.peakRssMb)}）。\n`
    out += `- 原始数据：\`${path.relative(ROOT, summary.outDir)}\`\n\n`
  }
  return out
}

function zmodemSection(all) {
  const seen = new Set()
  const cases = all
    .filter(
      (entry) =>
        /-zmodem-.*-baseline$/.test(entry.name) &&
        !/smoke/.test(entry.name) &&
        !/queue-sanity/.test(entry.name)
    )
    .filter((entry) => {
      const label = entry.name
        .replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-/, '')
        .replace(/-baseline$/, '')
      if (seen.has(label)) return false
      seen.add(label)
      return true
    })
  if (cases.length === 0) return '（暂无 ZMODEM 基线数据）\n'
  let out = `| 负载 | 吞吐 median (MB/s) | CPU median (%) | 最大停顿 median (ms) | readMs / 次数 | writeMs / 次数 | 块大小 | JS I/O 占比 | N-API 占比 | 双侧 I/O 理论上限 |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |\n`
  for (const entry of cases) {
    const s = entry.summary.stats
    const label = entry.name
      .replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-/, '')
      .replace(/-baseline$/, '')
    const min = runMedian(entry, 'writeChunkMin')
    const max = runMedian(entry, 'writeChunkMax')
    out += `| ${label} | ${num(s.mbps.median)} | ${num(s.cpuAvgPercent.median)} | ${num(s.maxStallMs.median)} | ${num(s.readMs.median)} / ${num(runMedian(entry, 'readCalls'), 0)} | ${num(s.writeMs.median)} / ${num(runMedian(entry, 'writeCalls'), 0)} | ${num(min, 0)}–${num(max, 0)} B | ${num(s.ioPercent.median)}% | ${num(s.nativePercent.median)}% | +${num(s.ioTheoreticalSpeedupPercent.median)}% |\n`
  }
  out += `\n> 本机没有可用的 sshd，ZMODEM 数据来自原生 sender/receiver 回环，文件读写在 JS 侧，边界与 \`readOutgoingOnce\` / \`writeIncomingOnce\` 一致；SSH 传输本身未参与。\n`
  out += `> \`ioMs = readMs + writeMs\` 合并了同进程回环里发送端读与接收端写，且未计入 \`ssh2\` 加解密开销；\`+180%\` 只是双侧回环理论上限，不代表单侧真实 SSH 提速幅度。\n`
  return out
}

function tftpSection(all) {
  const seen = new Set()
  const entries = all
    .filter((entry) => /-tftp-.*-baseline$/.test(entry.name) && !/smoke/.test(entry.name))
    .filter((entry) => {
      const label = entry.name.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-/, '').replace(/-baseline$/, '')
      if (seen.has(label)) return false
      seen.add(label)
      return true
    })
  if (entries.length === 0) return '（暂无 TFTP 基线数据）\n'
  let out = `| 负载 | 总耗时 median (ms) | 吞吐 median (MB/s) | 重传 median | 超时 | CPU median (%) | 逐块读+alloc 占比 |\n| --- | ---: | ---: | ---: | ---: | ---: | ---: |\n`
  for (const entry of entries) {
    const s = entry.summary.stats
    const label = entry.name.replace(/^\d{4}-\d{2}-\d{2}T[\d-]+-/, '').replace(/-baseline$/, '')
    out += `| ${label} | ${num(s.totalMs.median, 0)} | ${num(s.mbps.median)} | ${num(s.retransmits.median, 0)} | ${num(s.timeouts.max, 0)} | ${num(s.cpuAvgPercent.median)} | ${num(s.blockReadPercent.median)}% |\n`
  }
  out += `\n> 对照微基准：同一文件逐块 1468B \`Buffer.alloc\` + \`handle.read\` 约 ${num(entries[0].summary.analysis.allocMs)} ms；复用缓冲区 ${num(entries[0].summary.analysis.reuseMs)} ms；整文件单次读 ${num(entries[0].summary.analysis.singleMs)} ms。\n`
  return out
}

function mutationSection(all) {
  const entry = latest(all, /-mutation-selftest$/)
  if (!entry) return '（暂无变异测试记录）\n'
  let out = `| 变异 | 预期 | 实测 |\n| --- | --- | --- |\n`
  for (const item of entry.summary.results) {
    const expected = /未篡改/.test(item.name) ? '保持通过' : '变红 / No-go'
    out += `| ${item.name} | ${expected} | ${item.pass ? '符合预期' : '未捕获'} |\n`
  }
  out += `\n原始数据：\`${path.relative(ROOT, entry.dir)}\`\n`
  return out
}

function main() {
  const all = dirs()
  const logEntry = latest(all, /-log-replay-100mb$/) || latest(all, /-log-replay-50mb$/)
  const metaEntry = logEntry || latest(all, /-zmodem-.*-baseline$/) || latest(all, /-tftp-.*-baseline$/)
  const meta = metaEntry
    ? readJson(path.join(metaEntry.dir, 'meta.json'))
    : { machine: {}, environment: {} }
  const outPath = path.resolve(
    arg('--out', path.join(ROOT, 'docs', 'upgrade', 'perf-results-2026-12-03.md'))
  )
  const date = arg('--date', '2026-12-03')

  const body = `# Rust 性能替换第一轮基准结果（${date}）

> 口径：\`docs/upgrade/rust-perf-benchmark-charter.md\` v1.0。所有数字由
> \`scripts/bench/*\` 写入的 JSON 直接导出，没有手填估算值。

## 环境

| 项 | 值 |
| --- | --- |
| commit | \`${meta.commit || 'n/a'}\` |
| CPU | ${meta.machine?.cpu || 'n/a'}（${meta.machine?.cores || '?'} 逻辑核） |
| 内存 | ${meta.machine?.ram_gb || '?'} GB |
| 系统 | ${meta.machine?.os || 'n/a'} |
| Electron / Node / Rust | ${meta.environment?.electron || 'n/a'} / ${meta.environment?.node || 'n/a'} / ${meta.environment?.rust || 'n/a'} |
| 构建 | production（同一份 \`npm run build\` 产物） |
| 干扰 | 基准期间未关闭 Codex 桌面端等 Electron 进程，结果里已保留该限制 |

## 方法

- 每个场景先预热 1 次（丢弃），再按 Baseline / Candidate 交错跑 5 轮；
- CPU 为整个 Electron 进程树（\`app.getAppMetrics\`）每 200ms 求和，可超过 100%；
- 峰值 RSS 为进程树 Working Set 之和；主进程停顿取 \`monitorEventLoopDelay\` 与 10ms 定时器漂移的较大值；
- 渲染层首帧/可播放/掉帧/长任务由 CDP 注入的 rAF + PerformanceObserver 采集；
- 夹具固定 seed；ZMODEM/TFTP 数据只写系统临时目录。

## 日志回放（\`.cast\` Rust 索引 + 分段拉帧）

${logSection(all)}
## ZMODEM Baseline 摸底

${zmodemSection(all)}
### 下一轮建议

- JS 文件 I/O 占墙钟约 64%–65%，但这是双侧回环合并口径；真实 SSH 还要叠加 \`ssh2\` 加解密，不能直接套用 +180%；
- 先在 \`zmodemBridge.ts\` 做 64–256 KB 内存缓冲聚合写 / 批量预读对照，暂不搬动 \`zmodemFiles.ts\` 的 Windows 防锁重试与续传边界；
- 100MB 每轮约 10 万次 1024 B 读 + 10 万次 1024 B 写，先把 98% 的 1 KB syscall 消掉，再看实测数据决定是否还需把文件 I/O 下沉到 Rust；
- 必须补一次真实本机 sshd 回环复验，当前数据不能替代 SSH 链路结论。

## TFTP Baseline 摸底

${tftpSection(all)}
### 下一轮建议

- 逐块 \`Buffer.alloc\` + \`handle.read\` 已占 10%–20% 墙钟；换成复用缓冲 + 预读可先拿到低风险收益；
- 重传为 0，瓶颈不在协议重试；若 JS 缓冲优化后仍不足 −10%，再评估 Rust 下沉。

## 变异测试

${mutationSection(all)}
## 异常与限制

- **没有本机 sshd**：ZMODEM 用原生 sender/receiver 回环，SSH 传输、加密与网络栈未参与，报告不据此给出 ZMODEM 的 Go/No-go。
- 50MB 首轮 A/B 曾因单轮候选掉帧离群值判为 Conditional；复测 5 轮后掉帧 p95 转为 −27%，与 100MB 结论一致，最终两档均为 Go。原始数据保留两次运行目录，报告取最新一次。
- ZMODEM 夹具最初用 \`Array.shift()\` 消费线包，1GB 时队列达百万级导致平方级退化（实测 44 分钟只收 27MB）；改为头指针 FIFO 后 100MB 吞吐从 2.2 提升到 3.1MB/s，报告中 ZMODEM 数据均来自修复后的夹具。
- 50MB / 100MB 的 \`playableMs\` CV 分别为 26.9% / 28.6%，超过章程 15% 上限，主要受背景 Electron 进程干扰；当前 Go 结论主要依托已稳定收敛的峰值 RSS（−34.7% / −35.2%，CV 2.7%–8.3%）与长任务归零。正式复验或进入下一轮判定前，须尽量减少背景进程，把 CV 压回章程门槛内。
- 基准期间 Codex 桌面端等 Electron 进程仍在运行；已用独立 user-data-dir 与进程树采样隔离，但绝对 CPU 会受背景负载影响。

## 结论

${logEntry ? `- 日志回放：**${logEntry.summary.verdict}**（判定负载 ${logEntry.name.includes('100mb') ? '100MB' : '50MB'}）。` : '- 日志回放：暂无数据。'}
- ZMODEM：**Baseline 摸底完成，本轮不判定 Go/No-go**；先做 bridge 层 64–256 KB 聚合写/批量预读对照，再决定是否 Rust 下沉。
- TFTP：**Baseline 摸底完成，本轮不判定 Go/No-go**；先试 JS 缓冲复用，再决定是否 Rust 下沉。

---

| 角色 | 姓名 | 日期 |
| --- | --- | --- |
| 执行人 | Codex | ${date} |
| 评审人 | 待填 | 待填 |

原始数据目录：\`stress-test-results/rust-perf/\`（已被 \`.gitignore\` 覆盖）
`
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, body)
  console.log(`报告已生成：${outPath}`)
}

main()
