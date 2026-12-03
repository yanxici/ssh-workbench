/**
 * 日志回放 A/B 基准：同一份 `npm run build` 产物，靠
 * PORTIX_LOG_REPLAY_MODE=legacy|indexed 切换被测路径。
 *
 * 每次运行都是独立 Electron 进程 + 独立 user-data-dir，夹具只复制到
 * 该临时目录的 sessions/ 下；渲染层指标由 CDP 注入采集，进程树 CPU/RSS
 * 由常驻 pwsh 采样，主进程停顿由 PORTIX_BENCH_PROBE 写检查点。
 *
 * 用法：
 *   node scripts/bench/run-log-replay.cjs --fixture <cast> --label log-replay-50mb
 */
const { execFileSync, spawn, spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { BENCH_SCRIPT, connect, getPageTarget, sleep } = require('./lib/cdp.cjs')
const { deltaPercent, summarize } = require('./lib/aggregate.cjs')

const ROOT = path.join(__dirname, '..', '..')
delete process.env.ELECTRON_RUN_AS_NODE

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index >= 0 ? process.argv[index + 1] : fallback
}

function flag(name) {
  return process.argv.includes(name)
}

function electronBinary() {
  const resolved = require('electron')
  return typeof resolved === 'string' ? resolved : resolved.default
}

function gitHead() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function toolVersion(cmd, args) {
  try {
    return execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function diskType() {
  try {
    const raw = execFileSync(
      'pwsh',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-PhysicalDisk | Select-Object -First 1 -ExpandProperty MediaType) -as [string]"
      ],
      { encoding: 'utf8' }
    ).trim()
    return raw.toLowerCase() || 'unknown'
  } catch {
    return 'unknown'
  }
}

function machine() {
  const cpus = os.cpus()
  return {
    cpu: cpus[0]?.model || 'unknown',
    cores: cpus.length,
    ram_gb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    disk: diskType(),
    os: `${os.type()} ${os.release()}`,
    kernel: os.version()
  }
}

function parseArgs() {
  return {
    fixture: path.resolve(arg('--fixture', '')),
    label: arg('--label', 'log-replay'),
    rounds: Number(arg('--rounds', '5')),
    playMs: Number(arg('--play-ms', '15000')),
    warmup: !flag('--skip-warmup'),
    outRoot: path.resolve(arg('--out-root', path.join(ROOT, 'stress-test-results', 'rust-perf')))
  }
}

/** 夹具首/中/尾抽样：只读头尾 64KB，不把 100MB 文件读进 Node 堆。 */
function fixtureSamples(file) {
  const size = fs.statSync(file).size
  const head = Buffer.alloc(Math.min(64 * 1024, size))
  const fd = fs.openSync(file, 'r')
  try {
    fs.readSync(fd, head, 0, head.length, 0)
    const tailStart = Math.max(0, size - 64 * 1024)
    const tail = Buffer.alloc(size - tailStart)
    fs.readSync(fd, tail, 0, tail.length, tailStart)
    const parse = (line) => {
      try {
        const row = JSON.parse(line.toString('utf8').trim())
        if (Array.isArray(row) && typeof row[0] === 'number' && typeof row[2] === 'string') {
          return { t: row[0], data: row[2] }
        }
      } catch {
        /* ignore */
      }
      return null
    }
    const headLines = head.toString('utf8').split('\n')
    const first = parse(headLines[1] || '')
    const tailLines = tail.toString('utf8').split('\n').filter((line) => line.trim())
    let last = null
    for (let i = tailLines.length - 1; i >= 0 && !last; i -= 1) last = parse(tailLines[i])
    return { first, last }
  } finally {
    fs.closeSync(fd)
  }
}

async function runOnce({ fixture, mode, round, playMs, outDir, index }) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), `portix-bench-${mode}-`))
  const sessions = path.join(userData, 'sessions')
  fs.mkdirSync(sessions, { recursive: true })
  const fixtureName = path.basename(fixture)
  const target = path.join(sessions, fixtureName)
  fs.copyFileSync(fixture, target)

  const port = 9400 + Math.floor(Math.random() * 400)
  const probePath = path.join(outDir, `probe-${mode}-${index}.json`)
  const probeStart = path.join(outDir, `probe-start-${mode}-${index}.flag`)
  try {
    fs.rmSync(probeStart, { force: true })
  } catch {
    /* ignore */
  }
  const env = {
    ...process.env,
    PORTIX_LOG_REPLAY_MODE: mode === 'baseline' ? 'legacy' : 'indexed',
    PORTIX_NATIVE: '1',
    PORTIX_BENCH_PROBE: '1',
    PORTIX_BENCH_PROBE_OUT: probePath,
    PORTIX_BENCH_PROBE_START: probeStart
  }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.PORTIX_NATIVE_BIN

  const child = spawn(
    electronBinary(),
    [ROOT, `--remote-debugging-port=${port}`, `--user-data-dir=${userData}`],
    { cwd: ROOT, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
  )
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8')
  })
  child.stdout.on('data', () => {})

  let cdp = null
  const startedAt = Date.now()
  const record = {
    scenario: 'log-replay',
    mode,
    round,
    date: new Date().toISOString(),
    fixture,
    metrics: {},
    correctness: null,
    errors: []
  }

  try {
    const page = await getPageTarget(port, 60000)
    cdp = connect(page.webSocketDebuggerUrl)
    await cdp.ready
    await cdp.send('Runtime.enable', {})
    await cdp.send('Page.bringToFront', {})
    await cdp.waitFor(`Boolean(document.querySelector('button[data-activity="logs"]'))`, 45000)
    await cdp.evaluate(BENCH_SCRIPT)
    await cdp.evaluate(
      `window.__portixBenchMode = ${JSON.stringify(mode === 'baseline' ? 'legacy' : 'indexed')}`
    )

    await cdp.evaluate(`document.querySelector('button[data-activity="logs"]').click()`)
    await cdp.waitFor(
      `Boolean(document.querySelector('.panel-body .group button'))`,
      45000
    )

    fs.writeFileSync(probeStart, 'go')
    // 给探针 50ms 轮询留出重置窗口，避免把点击前的空闲算进停顿
    await sleep(300)
    const clickedTitle = await cdp.evaluate(`(() => {
      const row = document.querySelector('.panel-body .group');
      const btn = row && row.querySelector('button');
      if (!btn) return null;
      window.__portixBench.actionAt = performance.now();
      window.__portixBench.frames = 0;
      window.__portixBench.frameDrops = 0;
      window.__portixBench.longTasks = 0;
      window.__portixBench.longTaskMs = 0;
      window.__portixBench.lastFrame = 0;
      const title = btn.title || '';
      btn.click();
      return title;
    })()`)
    if (clickedTitle === null) throw new Error('找不到回放按钮')

    await cdp.waitFor(
      `window.__portixBench && window.__portixBench.playable != null`,
      240000,
      100
    )
    const playAt = await cdp.evaluate(`(() => {
      const btn = document.querySelector('.modal-overlay .modal-footer button.btn-primary');
      if (!btn) return null;
      btn.click();
      return performance.now();
    })()`)
    if (playAt === null) throw new Error('找不到播放按钮')

    await sleep(playMs)
    const bench = await cdp.evaluate(`JSON.parse(JSON.stringify(window.__portixBench))`)
    record.metrics = {
      totalMs: Date.now() - startedAt,
      firstFrameMs:
        bench.firstFrame != null && bench.actionAt != null
          ? bench.firstFrame - bench.actionAt
          : null,
      playableMs:
        bench.playable != null && bench.actionAt != null
          ? bench.playable - bench.actionAt
          : null,
      frames: bench.frames,
      frameDrops: bench.frameDrops,
      droppedFramePercent: bench.frames > 0 ? (bench.frameDrops / bench.frames) * 100 : null,
      longTasks: bench.longTasks,
      longTaskMs: bench.longTaskMs
    }
    record.correctness = await cdp.evaluate(`(async () => {
      const list = await window.api.logs.list();
      const file = list && list.ok ? list.data.find((item) => item.format === 'cast') : null;
      if (!file) return { error: 'no cast file' };
      if (window.__portixBenchMode !== 'indexed') {
        return { skipped: true, reason: 'legacy mode uses LOG_READ' };
      }
      const opened = await window.api.logs.openIndex(file.path);
      if (!opened || !opened.ok) return { error: opened && opened.error };
      const first = await window.api.logs.readIndex({ handleId: opened.data.handleId, start: 0, limit: 3 });
      const total = opened.data.meta.events;
      const middle = await window.api.logs.readIndex({
        handleId: opened.data.handleId,
        start: Math.floor(total / 2),
        limit: 3
      });
      const tail = await window.api.logs.readIndex({
        handleId: opened.data.handleId,
        start: Math.max(0, total - 3),
        limit: 3
      });
      await window.api.logs.closeIndex(opened.data.handleId);
      return {
        events: opened.data.meta.events,
        duration: opened.data.meta.duration,
        engine: opened.data.meta.engine,
        first: first && first.ok ? first.data.events.map((event) => ({ t: event.t, data: event.data })) : null,
        middle: middle && middle.ok ? middle.data.events.map((event) => ({ t: event.t, data: event.data })) : null,
        last: tail && tail.ok ? tail.data.events.map((event) => ({ t: event.t, data: event.data })) : null
      };
    })()`)
    record.cdpErrors = cdp.errors.slice(-20)
  } catch (err) {
    record.error = err instanceof Error ? err.message : String(err)
  } finally {
    try {
      if (fs.existsSync(probePath)) {
        const probe = JSON.parse(fs.readFileSync(probePath, 'utf8'))
        record.metrics.maxEventLoopDelayMs = probe.maxEventLoopDelayMs
        record.metrics.p99EventLoopDelayMs = probe.p99EventLoopDelayMs
        record.metrics.maxTimerDriftMs = probe.maxTimerDriftMs
        record.metrics.maxStallMs = probe.maxStallMs
        record.metrics.cpuAvgPercent = probe.cpuAvgPercent
        record.metrics.cpuMaxPercent = probe.cpuMaxPercent
        record.metrics.peakRssMb = probe.peakRssMb
        record.metrics.meanRssMb = probe.meanRssMb
        record.metrics.processSamples = probe.processSamples
      }
    } catch {
      /* 探针文件可能还没来得及写 */
    }
    if (cdp) cdp.close()
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore'
    })
    await sleep(300)
    record.stderrTail = stderr.slice(-2000)
    try {
      fs.rmSync(userData, { recursive: true, force: true })
      fs.rmSync(probeStart, { force: true })
    } catch {
      /* ignore */
    }
  }

  return record
}

async function main() {
  const options = parseArgs()
  if (!fs.existsSync(options.fixture)) throw new Error(`夹具不存在：${options.fixture}`)
  const manifestPath = path.join(path.dirname(options.fixture), 'manifest.json')
  const manifest = fs.existsSync(manifestPath)
    ? JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    : null
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const outDir = path.join(options.outRoot, `${stamp}-${options.label}`)
  fs.mkdirSync(outDir, { recursive: true })
  const runsPath = path.join(outDir, 'runs.jsonl')
  const warmupPath = path.join(outDir, 'warmup.jsonl')
  const stderrPath = path.join(outDir, 'stderr.log')
  fs.writeFileSync(stderrPath, '')

  const meta = {
    date: new Date().toISOString(),
    commit: gitHead(),
    mode: 'ab-legacy-indexed',
    build: 'production',
    scenario: 'log-replay',
    machine: machine(),
    workload: {
      fixture: options.fixture,
      bytes: fs.statSync(options.fixture).size,
      manifest: manifest?.files?.[path.basename(options.fixture, '.cast')] || null,
      rounds: options.rounds,
      playMs: options.playMs
    },
    environment: {
      electron: require('electron/package.json').version,
      node: process.version,
      rust: toolVersion('rustc', ['--version']),
      native: '1',
      replayMode: 'legacy | indexed',
      userData: 'isolated temp dir per run',
      background: 'Codex desktop app and other Electron processes were not closed'
    }
  }
  fs.writeFileSync(path.join(outDir, 'meta.json'), JSON.stringify(meta, null, 2))

  const formal = []
  let index = 0
  if (options.warmup) {
    for (const mode of ['baseline', 'candidate']) {
      const run = await runOnce({
        ...options,
        mode,
        round: -1,
        outDir,
        index: index++
      })
      fs.appendFileSync(warmupPath, JSON.stringify(run) + '\n')
      fs.appendFileSync(stderrPath, `[warmup ${mode}] ${run.error || 'ok'}\n${run.stderrTail || ''}\n`)
      console.log(`[warmup ${mode}] ${run.error || 'ok'}`)
    }
  }

  for (let round = 0; round < options.rounds; round += 1) {
    const order = round % 2 === 0 ? ['baseline', 'candidate'] : ['candidate', 'baseline']
    for (const mode of order) {
      const run = await runOnce({ ...options, mode, round, outDir, index: index++ })
      run.index = index - 1
      formal.push(run)
      fs.appendFileSync(runsPath, JSON.stringify(run) + '\n')
      fs.appendFileSync(
        stderrPath,
        `[round ${round} ${mode}] ${run.error || 'ok'}\n${run.stderrTail || ''}\n`
      )
      console.log(
        `[round ${round} ${mode}] first=${fmt(run.metrics.firstFrameMs)}ms playable=${fmt(run.metrics.playableMs)}ms rss=${fmt(run.metrics.peakRssMb)}MB cpu=${fmt(run.metrics.cpuAvgPercent)}% stall=${fmt(run.metrics.maxStallMs)}ms drops=${run.metrics.frameDrops}`
      )
    }
  }

  const metricKeys = [
    'firstFrameMs',
    'playableMs',
    'peakRssMb',
    'meanRssMb',
    'cpuAvgPercent',
    'cpuMaxPercent',
    'maxStallMs',
    'maxEventLoopDelayMs',
    'maxTimerDriftMs',
    'frameDrops',
    'droppedFramePercent',
    'longTasks',
    'longTaskMs',
    'totalMs'
  ]
  const baselineRuns = formal.filter((run) => run.mode === 'baseline' && !run.error)
  const candidateRuns = formal.filter((run) => run.mode === 'candidate' && !run.error)
  const baseline = summarize(baselineRuns, metricKeys)
  const candidate = summarize(candidateRuns, metricKeys)

  const correctnessRuns = candidateRuns.filter((run) => run.correctness && !run.correctness.error)
  const expected = manifest?.files?.[path.basename(options.fixture, '.cast')] || null
  const sampled = fixtureSamples(options.fixture)
  const correctness = {
    expectedEvents: expected?.events ?? null,
    expectedDuration: expected?.duration ?? null,
    expectedSha256: expected?.sha256 ?? null,
    candidateOk:
      correctnessRuns.length === candidateRuns.length &&
      candidateRuns.every(
        (run) =>
          run.correctness &&
          !run.correctness.error &&
          (expected?.events === undefined || run.correctness.events === expected.events) &&
          (expected?.duration === undefined ||
            Math.abs(run.correctness.duration - expected.duration) < 1e-6) &&
          (!sampled.first ||
            (run.correctness.first &&
              run.correctness.first[0] &&
              run.correctness.first[0].t === sampled.first.t &&
              run.correctness.first[0].data === sampled.first.data)) &&
          (!sampled.last ||
            (run.correctness.last &&
              run.correctness.last.length > 0 &&
              run.correctness.last[run.correctness.last.length - 1].t === sampled.last.t &&
              run.correctness.last[run.correctness.last.length - 1].data === sampled.last.data))
      ),
    baselineOk: baselineRuns.length > 0,
    sampled,
    detail: candidateRuns.map((run) => run.correctness)
  }

  const playableDelta = deltaPercent(baseline.playableMs.median, candidate.playableMs.median)
  const rssDelta = deltaPercent(baseline.peakRssMb.median, candidate.peakRssMb.median)
  const primaryHit = playableDelta <= -30 || rssDelta <= -30
  const frameWear = deltaPercent(baseline.droppedFramePercent.p95, candidate.droppedFramePercent.p95)
  const longTaskWear = deltaPercent(baseline.longTaskMs.p95, candidate.longTaskMs.p95)
  const tailRegressed = (frameWear ?? 0) > 10 || (longTaskWear ?? 0) > 10
  const verdict = !correctness.candidateOk
    ? 'No-go'
    : primaryHit && !tailRegressed
      ? 'Go'
      : primaryHit
        ? 'Conditional'
        : 'No-go'

  const summary = {
    scenario: 'log-replay',
    verdict,
    correctness,
    baseline,
    candidate,
    delta: {
      playableMs: playableDelta,
      peakRssMb: rssDelta,
      firstFrameMs: deltaPercent(baseline.firstFrameMs.median, candidate.firstFrameMs.median),
      cpuAvgPercent: deltaPercent(baseline.cpuAvgPercent.median, candidate.cpuAvgPercent.median),
      maxStallMs: deltaPercent(baseline.maxStallMs.median, candidate.maxStallMs.median),
      droppedFramePercent: frameWear,
      longTaskMs: longTaskWear
    },
    stability: {
      baselinePlayableCv: baseline.playableMs.cv,
      candidatePlayableCv: candidate.playableMs.cv,
      baselineRssCv: baseline.peakRssMb.cv,
      candidateRssCv: candidate.peakRssMb.cv
    },
    runs: formal.length,
    outDir
  }
  fs.writeFileSync(path.join(outDir, 'summary.json'), JSON.stringify(summary, null, 2))
  console.log(`\n结论：${verdict}  playable ${fmt(playableDelta)}%  RSS ${fmt(rssDelta)}%`)
  console.log(`原始数据：${outDir}`)
  process.exit(verdict === 'No-go' ? 1 : 0)
}

function fmt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(1) : 'n/a'
}

main().catch((err) => {
  console.error(err)
  process.exit(2)
})
