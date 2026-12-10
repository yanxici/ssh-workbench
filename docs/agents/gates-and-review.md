# 门禁矩阵与改动后对抗式自检

## 按改动面追加门禁

改完至少 `npm run check`（typecheck node+web + eslint）。按改动面追加：

| 改了什么 | 跑什么 |
| --- | --- |
| 不确定 checkout / 线路 | `npm run assert:line` |
| IPC 通道 / preload | `npm run test:ipc` |
| 渲染层 UI 文案 | `npm run verify:i18n` |
| 依赖 / 外联地址 | `npm run verify:privacy` |
| 主题 / 间距 / 动效 | `node scripts/verify-theme.cjs`、`verify-design-tokens.cjs`、`verify-motion.cjs` |
| 主进程窗口配置 / preload 依赖 | `npm run verify:sandbox` |
| 共享业务逻辑 / hooks / 纯函数 | `npm run test:unit` |
| 剪贴板相关 | `node scripts/verify-clipboard.cjs` |
| 对话框落点 | `node scripts/verify-dialog-dirs.cjs` |
| Rust 原生核心 / `native/` | `npm run test:native` |
| 版本号 / README / CHANGELOG / AGENTS | `npm run test:docs` |
| 文件传输 / hostkey / TFTP | `npm run test:features` |
| 源码文件大小 / 变更预算 | `npm run verify:file-size`、`npm run check:diff-budget` |
| 打包前 | `npm run verify:prepackage` |

全量与增量回归（所有 `verify-*.cjs`，包含线路守卫）：

```powershell
$env:CI='true'; node scripts/run-all-verify.cjs; Remove-Item Env:\CI
node scripts/run-all-verify.cjs --changed        # 增量门禁：按 git diff 跑关联脚本 + 核心守卫（日常开发秒级）
node scripts/run-all-verify.cjs --fast           # 纯 Node/静态/单测（跳过 Electron/CDP）
node scripts/run-all-verify.cjs --with-bench     # 含 verify-native-core 完整 1 万文件 A/B 压测
node scripts/run-all-verify.cjs --only=ipc
node scripts/run-all-verify.cjs --list
```

`KNOWN_FAIL` 为空。`CI=true` 只跳过两个依赖真实交互式桌面的脚本（`verify-tabbar-os` / `verify-tabmenu-os`）。

- **新增回归脚本要做变异测试**：把修复改回错误写法，确认脚本真的变红并点名行号。

## 改动后 7 维对抗式自检

除跑通门禁外，凡涉及功能优化、交互调整或缺陷修复，提交前必须对 `git diff` 及其直接上下游调用链按以下 7 维过一遍（不泛谈风格，只查会漏进使用现场的真缺陷）：

- **异步竞态与乱序**：盯紧每个 `await`、定时器、`requestAnimationFrame` 与懒加载；排查挂起期间事件先到是否被 `if (!ready) return` / `obj?.fn()` 静默吞掉、旧请求晚返回是否覆盖新状态（缺 `seq`/取消校验）、以及快速连点是否触发重复执行。
- **多端状态与缓存一致**：核对「渲染层 UI / Store ↔ 本地缓存 ↔ 主进程 ↔ 远端设备/磁盘」在首连、切换、后台隐藏（`display: none`）、分屏、断线重连、关闭复用（id 复用）下是否始终收敛；写操作后是否同步失效缓存并清理残留态。
- **交互、焦点与快捷键冲突**：检查键盘（快捷键作用域、有选区 vs 无选区、中文输入法 IME 组合态、弹层打开是否漏透按键到终端、关闭后焦点是否归还）、鼠标（拖拽中途取消/右键/中键/双击/热区遮挡）、剪贴板与系统对话框落点。
- **真实数据、规模与设备环境边界**：刻意过一遍对称与极端边界 —— 同名目录下载再回传（`tmp` → `/tmp`）、空目录/空列表、尾斜杠/空格/特殊字符路径、超长跨行提示符、数千条连接或几十 MB 大文件、高 RTT（150ms+）弱网、无 `sftp-server` 的 BusyBox/OpenWrt、非 UTF-8 串口、Windows 反斜杠与盘符根。
- **失败反馈、数据安全与资源清理**：耗时或可能失败的操作须有即时加载态、防连点与可读报错，杜绝「点了没反应」或「静默假成功」；取消/关闭/异常退出时确认真停掉并释放句柄、连接、定时器与 `.part` 临时文件；保存局部配置时不得误清凭据或旧字段。
- **视觉渲染与一致性**：核对深浅主题、窗口缩放/极窄侧栏/长文本截断溢出、列表密度、滚动与选区层级；确认共享代码在 Electron 45 / React 19 / xterm 6 / Tailwind 4 下不出现空白变量或失效工具类（`node scripts/verify-cross-stack-compat.cjs` 只能兜住静态写法，实际渲染还得看）。
- **防「假绿测试」**：不只在 0ms 本地快乐路径下验「没报错/能连通」；涉及时序、传输或故障恢复的改动，回归测试须注入可控延迟（如 100–150ms）、覆盖取消/失败分支并直接断言**对端真实状态**，高风险交互改动优先起隔离 `--user-data-dir` 实例实测。
