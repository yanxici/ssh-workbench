# 修复任务栏白图标：把带 AUMID 的快捷方式重新指到当前存在的 exe。
#
# 背景（2026-11-19 实测，见 scripts/probe-aumid.cjs 的注释）：
#   主进程调了 app.setAppUserModelId('com.sshworkbench.app')，窗口一旦带显式 AUMID，
#   Win10/11 任务栏按钮的图标就不再走 WM_GETICON / exe 资源，而是按
#   「AUMID -> 开始菜单快捷方式 -> 该快捷方式的图标」解析。
#   这条链断在哪一环，按钮就退化成 Windows 的空白文档占位图（白方块，右上角有个折角）。
#   实测断点：SSH Workbench.lnk 的 TargetPath 还是上一版目录（dist-v30），
#   electron-builder 每版换输出目录后旧目录被删 -> 图标源不存在 -> 白图标。
#   而窗口自身的 HICON 一直是绿的（probe-taskbar 采样 green=86.8%），所以从窗口侧永远查不出来。
#
# 用法：
#   pwsh -File scripts/fix-shortcut.ps1              # 自动取最新一版 dist-v*/win-unpacked/*.exe
#   pwsh -File scripts/fix-shortcut.ps1 -Exe <path>  # 指定 exe
param(
  [string]$Exe = '',
  [string]$Aumid = 'com.sshworkbench.app'
)

$ErrorActionPreference = 'Stop'

# ---- 解析目标 exe：优先 -Exe，其次正在运行的进程，最后取最新 dist-v*/win-unpacked ----
if (-not $Exe) {
  $running = Get-Process -Name 'SSH Workbench' -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($running -and $running.Path -and (Test-Path -LiteralPath $running.Path)) {
    $Exe = $running.Path
  }
}
if (-not $Exe) {
  $root = Split-Path -Parent $PSScriptRoot
  $cand = Get-ChildItem -Path $root -Directory -Filter 'dist-v*' -ErrorAction SilentlyContinue |
    Sort-Object { [int]($_.Name -replace '\D', '') } -Descending |
    ForEach-Object { Join-Path $_.FullName 'win-unpacked\SSH Workbench.exe' } |
    Where-Object { Test-Path -LiteralPath $_ } |
    Select-Object -First 1
  $Exe = $cand
}
if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) {
  Write-Output '未找到可用的 SSH Workbench.exe：先打包，或用 -Exe 指定'
  exit 1
}
Write-Output ("目标 exe: " + $Exe)
Write-Output ("AUMID   : " + $Aumid)

# ---- IPropertyStore：WScript.Shell 改不了 System.AppUserModel.ID ----
$sig = @'
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IPropertyStore {
  uint GetCount(out uint cProps);
  uint GetAt(uint iProp, out PROPERTYKEY pkey);
  uint GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
  uint SetValue(ref PROPERTYKEY key, ref PROPVARIANT pv);
  uint Commit();
}

[StructLayout(LayoutKind.Sequential)]
public struct PROPERTYKEY { public Guid fmtid; public uint pid; }

[StructLayout(LayoutKind.Sequential)]
public struct PROPVARIANT {
  public ushort vt;
  public ushort r1, r2, r3;
  public IntPtr p;
  public IntPtr p2;
}

public static class AumidWriter {
  static Guid FMTID_AppUserModel = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
  const uint PID_AppUserModel_ID = 5;

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHGetPropertyStoreFromParsingName(
    string pszPath, IntPtr zero, int flags, ref Guid riid, out IPropertyStore ppv);

  public static string Write(string lnkPath, string aumid) {
    Guid iid = typeof(IPropertyStore).GUID;
    IPropertyStore store;
    int hr = SHGetPropertyStoreFromParsingName(lnkPath, IntPtr.Zero, 2, ref iid, out store);
    if (hr != 0) return "SHGetPropertyStoreFromParsingName hr=0x" + hr.ToString("X8");

    PROPERTYKEY key = new PROPERTYKEY();
    key.fmtid = FMTID_AppUserModel;
    key.pid = PID_AppUserModel_ID;

    PROPVARIANT pv = new PROPVARIANT();
    pv.vt = 31; // VT_LPWSTR
    pv.p = Marshal.StringToCoTaskMemUni(aumid);
    try {
      hr = (int)store.SetValue(ref key, ref pv);
      if (hr != 0) return "SetValue hr=0x" + hr.ToString("X8");
      hr = (int)store.Commit();
      if (hr != 0) return "Commit hr=0x" + hr.ToString("X8");
      return "ok";
    } finally {
      Marshal.FreeCoTaskMem(pv.p);
    }
  }
}
'@
Add-Type -TypeDefinition $sig -Language CSharp

$shellApp = New-Object -ComObject Shell.Application
$wsh = New-Object -ComObject WScript.Shell

$roots = @(
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
  (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
  $env:USERPROFILE,
  $env:PUBLIC
)

# 先收集所有声称这个 AUMID 的 .lnk；没有的话至少把开始菜单同名项修好
$targets = @()
foreach ($root in $roots) {
  if (-not (Test-Path -LiteralPath $root)) { continue }
  foreach ($f in Get-ChildItem -LiteralPath $root -Filter *.lnk -Recurse -ErrorAction SilentlyContinue) {
    $ns = $shellApp.Namespace($f.DirectoryName)
    $it = if ($ns) { $ns.ParseName($f.Name) } else { $null }
    if (-not $it) { continue }
    $id = $it.ExtendedProperty('System.AppUserModel.ID')
    if ($id -eq $Aumid -or $f.Name -like 'SSH Workbench*.lnk') { $targets += $f.FullName }
  }
}
$targets = $targets | Sort-Object -Unique

$startMenuLnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\SSH Workbench.lnk'
if ($targets.Count -eq 0 -and (Test-Path -LiteralPath $startMenuLnk)) { $targets = @($startMenuLnk) }
if ($targets.Count -eq 0) { $targets = @($startMenuLnk) }

foreach ($lnkPath in $targets) {
  $lnk = $wsh.CreateShortcut($lnkPath)
  $old = $lnk.TargetPath
  $lnk.TargetPath = $Exe
  $lnk.WorkingDirectory = Split-Path -Parent $Exe
  $lnk.IconLocation = "$Exe,0"
  $lnk.Description = 'SSH Workbench'
  $lnk.Save()

  $res = [AumidWriter]::Write($lnkPath, $Aumid)
  Write-Output ''
  Write-Output ("lnk      = " + $lnkPath)
  Write-Output ("  was    : " + $old)
  Write-Output ("  wrote  : " + $Exe + " (aumid " + $res + ")")
}

# 回读必须另起进程：刚 Save() 过的 lnk，同进程内新建的 WScript.Shell / Shell.Application
# 读到的是空 TargetPath 和空 AUMID（实测），看起来像"没改成功"，其实已经写进去了。
# 所以这里落一个临时脚本交给子进程去验，输出才可信。
if ($targets.Count -gt 0) {
  $tmpList = Join-Path $env:TEMP 'sshw-lnk-list.txt'
  $tmpPs1 = Join-Path $env:TEMP 'sshw-verify-lnk.ps1'
  $targets | Set-Content -LiteralPath $tmpList -Encoding UTF8
  @'
param([string]$ListPath)
$w = New-Object -ComObject WScript.Shell
$sh = New-Object -ComObject Shell.Application
foreach ($p in Get-Content -LiteralPath $ListPath) {
  if (-not $p) { continue }
  $l = $w.CreateShortcut($p)
  $ns = $sh.Namespace((Split-Path -Parent $p))
  $it = $ns.ParseName((Split-Path -Leaf $p))
  $a = if ($it) { $it.ExtendedProperty('System.AppUserModel.ID') } else { '<null>' }
  Write-Output ('lnk    = ' + $p)
  Write-Output ('  target= ' + $l.TargetPath + '  exists=' + (Test-Path -LiteralPath $l.TargetPath))
  Write-Output ('  icon  = ' + $l.IconLocation)
  Write-Output ('  aumid = ' + $a)
}
'@ | Set-Content -LiteralPath $tmpPs1 -Encoding UTF8
  Start-Sleep -Seconds 1
  Write-Output ''
  Write-Output '--- 子进程回读 ---'
  & (Get-Command pwsh).Source -NoProfile -File $tmpPs1 -ListPath $tmpList
  Remove-Item -LiteralPath $tmpList, $tmpPs1 -Force -ErrorAction SilentlyContinue
}
