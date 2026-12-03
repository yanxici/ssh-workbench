param(
  [Parameter(Mandatory = $true)][int]$RootPid,
  [int]$IntervalMs = 200,
  [int]$DurationSec = 0
)

# 200ms 采样整个进程树（含 renderer/GPU/utility）。
# CPU% 用 Win32_Process 的 UserModeTime + KernelModeTime 差值计算：
# 单位是 100ns，多核可以超过 100%。WorkingSetSize 求和得到进程树 RSS。
$ErrorActionPreference = 'SilentlyContinue'
$started = Get-Date
$prevAt = $started
$prevCpu = $null

while ($true) {
  $now = Get-Date
  if ($DurationSec -gt 0 -and ($now - $started).TotalSeconds -ge $DurationSec) { break }

  $all = Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId, UserModeTime, KernelModeTime, WorkingSetSize
  $children = @{}
  foreach ($p in $all) {
    $parent = [int]$p.ParentProcessId
    if (-not $children.ContainsKey($parent)) { $children[$parent] = New-Object System.Collections.Generic.List[int] }
    $children[$parent].Add([int]$p.ProcessId)
  }

  $ids = New-Object System.Collections.Generic.HashSet[int]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($RootPid)
  [void]$ids.Add($RootPid)
  while ($queue.Count -gt 0) {
    $current = $queue.Dequeue()
    if ($children.ContainsKey($current)) {
      foreach ($child in $children[$current]) {
        if ($ids.Add($child)) { $queue.Enqueue($child) }
      }
    }
  }

  $cpuTicks = 0.0
  $ws = 0.0
  $count = 0
  foreach ($p in $all) {
    if (-not $ids.Contains([int]$p.ProcessId)) { continue }
    $cpuTicks += [double]$p.UserModeTime + [double]$p.KernelModeTime
    $ws += [double]$p.WorkingSetSize
    $count += 1
  }

  if ($count -eq 0) { break }
  $wall = ($now - $prevAt).TotalSeconds
  $cpuPercent = $null
  if ($null -ne $prevCpu -and $wall -gt 0) {
    $cpuPercent = [math]::Round((($cpuTicks - $prevCpu) / 10000000.0) / $wall * 100.0, 2)
  }
  $prevCpu = $cpuTicks
  $prevAt = $now

  $payload = [ordered]@{
    ts = [int64]([DateTimeOffset]::Now.ToUnixTimeMilliseconds())
    cpuPercent = $cpuPercent
    workingSetBytes = [int64]$ws
    processes = $count
  }
  [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  Start-Sleep -Milliseconds $IntervalMs
}
