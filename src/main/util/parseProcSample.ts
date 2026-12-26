/**
 * 设备资源采样解析（纯函数，可独立测试）。
 *
 * 采样命令一次取回六段原始数据（用 @@@ 分隔）：
 *   /proc/stat(cpu 行) @@@ /proc/loadavg @@@ /proc/meminfo @@@ /proc/net/dev @@@ df -k / @@@ thermal
 *
 * 帧间求差在本地完成：CPU 使用率 = 1 - Δidle/Δtotal；网络速率 = Δbytes/Δt。
 * 首次采样没有基准，对应字段留空（渲染层显示「--」）。
 */

/** 采样命令（BusyBox 兼容；各段失败不影响其他段） */
export const METRICS_SAMPLE_COMMAND =
  "cat /proc/stat 2>/dev/null | head -1; echo '@@@'; " +
  "cat /proc/loadavg 2>/dev/null; echo '@@@'; " +
  "head -8 /proc/meminfo 2>/dev/null; echo '@@@'; " +
  "cat /proc/net/dev 2>/dev/null; echo '@@@'; " +
  "(df -P -k / 2>/dev/null || df -k / 2>/dev/null) | tail -n 1; echo '@@@'; " +
  "cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null"

const FRAME_END = '===FRAME==='
const MAX_FRAME_SIZE = 64 * 1024

// 常驻循环用 shell 内置命令读取 proc，避免每一段都启动 cat/head。
export function METRICS_STREAM_COMMAND(intervalSec: number): string {
  const delay = Number.isFinite(intervalSec)
    ? Math.round(Math.min(60, Math.max(1, intervalSec)))
    : 3
  return `first_line() {
  IFS= read -r line 2>/dev/null < "$1" && printf '%s\\n' "$line"
}
while :; do
  first_line /proc/stat
  echo '@@@'
  first_line /proc/loadavg
  echo '@@@'
  while IFS= read -r line; do
    case "$line" in
      MemTotal:*|MemFree:*|MemAvailable:*|Buffers:*|Cached:*) echo "$line" ;;
    esac
  done 2>/dev/null < /proc/meminfo
  echo '@@@'
  while IFS= read -r line; do echo "$line"; done 2>/dev/null < /proc/net/dev
  echo '@@@'
  df -P -k / 2>/dev/null || df -k / 2>/dev/null
  echo '@@@'
  first_line /sys/class/thermal/thermal_zone0/temp
  echo '@@@'
  first_line /proc/uptime
  echo '${FRAME_END}' || exit 0
  sleep ${delay} || exit 1
done`
}

export function splitMetricsFrames(buffer: string, chunk: string) {
  const frames = (buffer + chunk).split(FRAME_END)
  if (frames.some((part) => part.length > MAX_FRAME_SIZE)) {
    return { frames: [], buffer: '', overflow: true }
  }
  const remainder = frames.pop() ?? ''
  return { frames, buffer: remainder, overflow: false }
}

export interface ProcSnapshot {
  ts: number
  cpuSeen?: boolean
  cpuTotal: number
  cpuIdle: number
  uptime?: number
  netSeen?: boolean
  netRx: number
  netTx: number
}

/** 单帧解析出的指标（不含差分字段） */
export interface SampleMetrics {
  cpuPercent?: number
  memPercent?: number
  memTotalMb?: number
  memUsedMb?: number
  diskPercent?: number
  diskUsedGb?: number
  diskTotalGb?: number
  netRxBps?: number
  netTxBps?: number
  netRxKbps?: number
  netTxKbps?: number
  tempC?: number
  load1?: number
}

function toNum(v: string | undefined): number | undefined {
  if (v === undefined) return undefined
  const t = v.trim()
  // 注意：Number('') === 0 —— 空段（如设备无温度传感器）必须视为「无数据」而不是 0
  if (t === '') return undefined
  const n = Number(t)
  return Number.isFinite(n) ? n : undefined
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

export function parseSample(
  raw: string,
  prev: ProcSnapshot | null,
  now = Date.now()
): { snapshot: ProcSnapshot | null; metrics: SampleMetrics } {
  const parts = raw.split('@@@').map((p) => p.trim())
  const [statPart = '', loadPart = '', memPart = '', netPart = '', dfPart = '', tempPart = ''] =
    parts

  const metrics: SampleMetrics = {}

  /*
   * 网络累计量独立解析。
   *
   * 旧实现把这段嵌在 `if (cpuLine)` 里，于是容器/精简系统读不到 /proc/stat 时
   * 网络吞吐也一起静默消失 —— 与文件头「各段失败不影响其他段」的约定相反。
   * 现在只有「累加值算出来」这一件事挂在 CPU 分支上，见下面的 snapshot 组装。
   */
  let rx = 0
  let tx = 0
  let netSeen = false
  for (const line of netPart.split('\n')) {
    const idx = line.indexOf(':')
    if (idx < 0) continue
    const name = line.slice(0, idx).trim()
    if (!name || name === 'lo') continue
    const f = line.slice(idx + 1).trim().split(/\s+/).map(Number)
    if (f.length >= 9 && Number.isFinite(f[0]) && Number.isFinite(f[8])) {
      netSeen = true
      rx += f[0]
      tx += f[8]
    }
  }

  /* ---------- CPU（jiffies 差分） ---------- */
  let snapshot: ProcSnapshot | null = null
  let cpuTotal = 0
  let cpuIdle = 0
  let cpuSeen = false
  const cpuLine = statPart.split('\n').find((l) => l.trim().startsWith('cpu '))
  if (cpuLine) {
    const fields = cpuLine.trim().split(/\s+/).slice(1).map(Number)
    if (fields.length >= 5 && fields.every((n) => Number.isFinite(n))) {
      cpuTotal = fields.reduce((a, b) => a + b, 0)
      cpuIdle = (fields[3] ?? 0) + (fields[4] ?? 0) // idle + iowait
      cpuSeen = true
    }
  }

  /* ---------- 负载 ---------- */
  const load1 = toNum(loadPart.split(/\s+/)[0])
  if (load1 !== undefined) metrics.load1 = round1(load1)

  /* ---------- 内存 ---------- */
  const memKeys = new Map<string, number>()
  for (const line of memPart.split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)/)
    if (m) memKeys.set(m[1], Number(m[2]))
  }
  const memTotal = memKeys.get('MemTotal')
  if (memTotal && memTotal > 0) {
    const available =
      memKeys.get('MemAvailable') ??
      (memKeys.get('MemFree') ?? 0) + (memKeys.get('Buffers') ?? 0) + (memKeys.get('Cached') ?? 0)
    const used = Math.max(0, memTotal - available)
    metrics.memTotalMb = Math.round(memTotal / 1024)
    metrics.memUsedMb = Math.round(used / 1024)
    metrics.memPercent = round1((used / memTotal) * 100)
  }

  /*
   * 没有 cpu 行时沿用上一帧的 jiffies 基准（前提是上一帧确实采样过 CPU）。
   * 这样下一帧 cpu 行回来时 Δ 覆盖的是整段窗口（平均值仍然正确），
   * 同时在缺少 /proc/stat 的容器/精简系统上，首帧有网络/负载/内存即可建基线，不再丢弃整帧。
   */
  const hasPrevCpu = prev?.cpuSeen === true
  if (!cpuSeen && hasPrevCpu && prev) {
    cpuTotal = prev.cpuTotal
    cpuIdle = prev.cpuIdle
  }
  if (cpuSeen || prev || netSeen || load1 !== undefined || (memTotal !== undefined && memTotal > 0)) {
    const uptime = toNum(parts[6]?.split(/\s+/)[0])
    snapshot = {
      ts: now,
      uptime,
      cpuSeen: cpuSeen || hasPrevCpu,
      cpuTotal,
      cpuIdle,
      netSeen,
      netRx: rx,
      netTx: tx
    }
  }

  if (snapshot && prev) {
    if (cpuSeen && prev.cpuSeen) {
      const dTotal = cpuTotal - prev.cpuTotal
      const dIdle = cpuIdle - prev.cpuIdle
      if (dTotal > 0) {
        metrics.cpuPercent = round1(Math.min(100, Math.max(0, (1 - dIdle / dTotal) * 100)))
      }
    }
    // SSH 可能把多帧合并交付，优先用设备单调时间，单次探测使用本地时间。
    const dtSec = snapshot.uptime !== undefined && prev.uptime !== undefined
      ? snapshot.uptime - prev.uptime
      : (now - prev.ts) / 1000
    if (netSeen && prev.netSeen !== false && dtSec > 0) {
      metrics.netRxBps = Math.max(0, rx - prev.netRx) / dtSec
      metrics.netTxBps = Math.max(0, tx - prev.netTx) / dtSec
      metrics.netRxKbps = round1(metrics.netRxBps / 1024)
      metrics.netTxKbps = round1(metrics.netTxBps / 1024)
    }
  }

  /* ---------- 磁盘（df -P -k /） ---------- */
  /*
   * -P 保证一行一条、不折行（POSIX 格式）。没有 -P 时 LVM/长设备名
   * （/dev/mapper/vg-root）会把文件系统列挤到下一行，字段位置整体错位：
   * fields[1] 变成 Used、fields[2] 变成 Available，于是「已用/总量」
   * 算出 >100% 的占比。
   * 取最后一行再兜一层：万一设备不支持 -P，折行时真正的数据行在尾部。
   */
  const dfLine =
    dfPart
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .pop() ?? ''
  const dfFields = dfLine.split(/\s+/).filter(Boolean)
  /*
   * 列偏移不是固定的：POSIX 的 df -P -k 输出
   *   Filesystem 1024-blocks Used Available Capacity Mounted on
   * 首列是设备名；但 BusyBox / 部分嵌入式 df 省掉设备列，直接
   *   1024-blocks Used Available Capacity Mounted on
   * 此时按 [1]/[2] 取会把 Used 当总量、Available 当已用，算出离谱的占比。
   * 用「首列是不是数字」来判定有没有设备列，比认命令更靠谱。
   */
  const hasFsColumn = toNum(dfFields[0]) === undefined
  const totalIdx = hasFsColumn ? 1 : 0
  if (dfFields.length >= totalIdx + 2) {
    const totalKb = toNum(dfFields[totalIdx])
    const usedKb = toNum(dfFields[totalIdx + 1])
    if (totalKb && totalKb > 0 && usedKb !== undefined) {
      metrics.diskTotalGb = round1(totalKb / 1024 / 1024)
      metrics.diskUsedGb = round1(usedKb / 1024 / 1024)
      metrics.diskPercent = round1((usedKb / totalKb) * 100)
    }
  }

  /* ---------- 温度（毫摄氏度） ---------- */
  const milli = toNum(tempPart.split('\n')[0])
  if (milli !== undefined && milli > -100000 && milli < 200000) {
    metrics.tempC = round1(milli / 1000)
  }

  if (!cpuSeen && !netSeen && load1 === undefined && !memTotal) snapshot = null
  return { snapshot, metrics }
}
