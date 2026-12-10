@echo off
REM SSH Workbench 构建和发布脚本 (Windows)
setlocal enabledelayedexpansion

REM Output dir: parsed from electron-builder.yml directories.output.
REM Hardcoding this bit us three times (dist-v13 -> v14 -> v15): a stale
REM value either fails to find artifacts or (worse) uploads leftovers
REM from an older release.
set "OUTPUT_DIR="
for /f "tokens=2" %%a in ('findstr /r /c:"^  output:" "%~dp0..\electron-builder.yml"') do (
  if not defined OUTPUT_DIR set "OUTPUT_DIR=%%a"
)
set "OUTPUT_DIR=%OUTPUT_DIR:"=%"
if not defined OUTPUT_DIR (
  echo [ERROR] cannot parse directories.output from electron-builder.yml
  exit /b 1
)

echo =========================================
echo   SSH Workbench 构建脚本
echo =========================================
echo.

REM 检查 Node.js
where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo ❌ 错误: 未找到 Node.js
    echo 请先安装 Node.js (v18 或更高版本^)
    exit /b 1
)

REM 检查 npm
where npm >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
    echo ❌ 错误: 未找到 npm
    exit /b 1
)

echo ✅ Node.js 版本:
node --version
echo ✅ npm 版本:
npm --version
echo.

REM 安装依赖（如果需要）
if not exist "node_modules" (
    echo 📦 安装依赖...
    call npm install
    echo.
)

REM 运行类型检查
echo 🔍 类型检查...
call npm run typecheck
if %ERRORLEVEL% NEQ 0 (
    echo ❌ 类型检查失败
    exit /b 1
)
echo.

REM 运行压力测试
echo ⚡ 运行压力测试...
node scripts\stress-test.js
echo.

REM 构建应用
echo 🔨 构建应用...
call npm run build
if %ERRORLEVEL% NEQ 0 (
    echo ❌ 构建失败
    exit /b 1
)
echo.

REM Windows 打包
echo 📦 打包 Windows 应用...
call npm run build:win
if %ERRORLEVEL% NEQ 0 (
    echo ❌ 打包失败
    exit /b 1
)
echo.

REM 刷新任务栏图标快捷方式：主进程设了 AUMID，任务栏按钮图标会按
REM 「AUMID -> 开始菜单 lnk -> 该 lnk 的图标」解析，而输出目录每版都换
REM （dist-v30 -> v31 ...），旧 lnk 指空就退化成白方块占位图。
echo 🔗 刷新任务栏图标快捷方式...
pwsh -NoProfile -File "%~dp0fix-shortcut.ps1"
if %ERRORLEVEL% NEQ 0 (
    echo ⚠️  快捷方式刷新失败（任务栏图标可能还是白方块），稍后手动跑 scripts\fix-shortcut.ps1
)
echo.

echo =========================================
echo   构建完成！
echo =========================================
echo.
echo 📁 输出目录: %OUTPUT_DIR%\
echo 📊 压力测试结果: stress-test-results\
echo.
echo 包体积统计:
dir "%OUTPUT_DIR%\*.exe" 2>nul
echo.
echo ✅ 所有任务完成
pause
