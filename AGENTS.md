# AGENTS.md — ssh-workbench（发布主线）

Portix / ssh-workbench 的主线仓库，GitHub: `yanxici/ssh-workbench`，Gitee 镜像: `w3554334905/ssh-workbench`（发版以 `origin` 与 tag 为准）。
当前版本 **v2.8.0**。自 v2.8.0 起，原 Electron 45 技术栈实验线已合回本仓库，**只有一条主线**：
**Electron 45 / React 19 / xterm 6 / Tailwind CSS 4（`@theme`）/ Vite 7 / electron-vite 5 / electron-builder 26**，打包输出目录固定为 **`dist-release`**。

动手前先跑线路守卫（校验 origin 与技术栈主版本；主版本部分已对齐 Electron 45 主线）：

```powershell
npm run assert:line
```

- **`archive/electron-33` 只是冻结归档分支**：v2.8.0 之前的 Electron 33 / React 18 / xterm 5 / Tailwind 3 快照留在那里，供事故对照与「老客户端行为为什么不同」取证。**不要在归档分支上开发、不要往里回灌功能**，它不再接收任何修复。
- 原实验库仓库 `yanxici/ssh-workbench-upgrade-x` 已不再是开发目标，只是历史存档；文档里提到的双仓对照表、跨库 `git diff` 命令都已失效，别再按两条线同步代码。

## 发布身份与硬约束

| 维度 | 现状 |
| --- | --- |
| GitHub / 镜像 | `yanxici/ssh-workbench`（Gitee: `w3554334905/ssh-workbench`） |
| 运行时 | Electron 45.3.1（Node 24 / Chromium 156 / ABI 150） |
| 渲染层 | React 19.3.1 / xterm 6.0 / Tailwind CSS 4.3 |
| 构建 | vite 7 / electron-vite 5 / electron-builder 26.8.1 |
| 打包目录 | **`dist-release`**（CI 从 `electron-builder.yml` 解析，别硬编码） |
| 发版 | `push.tags: ['v*']` 或 `workflow_dispatch` |

- **发版硬约束**：tag 与 `package.json` 的 `version` 必须一致；打包目录固定 `dist-release`；Release 只上传 Setup / blockmap / `latest.yml`（zip 仅作排障 artifact）。
- **升级不破坏原地升级**：`appId` / `productName` / `publish.repo` / NSIS 与 portable 的 `artifactName` 是自动更新和老客户端覆盖升级的契约，改任一项都会让用户装出第二份程序或更新链路静默失效。
- **Rust 原生核心**：`native/` 随包分发，`npm install` 不编译它；打包/发版前必跑 `npm run build:native`，回退对照跑 `npm run test:native`。

## 常用命令与门禁

```powershell
npm run assert:line                           # 线路守卫（依赖主版本；org 断言待主线化，见下方待办）
npm run check                                 # typecheck (node + web) + eslint
npm run lint:scripts                          # 校验 scripts/**/*.cjs
npm run test:unit                             # Vitest 单测入口（tests/**，经 scripts/run-vitest.cjs）
npm run verify:file-size                      # 单文件体积硬门禁（<= 500 行 / 20 KB）
npm run check:diff-budget                     # 变更粒度预算检查
npm run verify:sandbox                        # sandbox:true 静态断言 + 真沙箱冒烟
npm run setup:hooks                           # 启用本地 .githooks 预检
node scripts/run-all-verify.cjs --changed     # 增量门禁（按 git diff 跑关联脚本 + 核心守卫）
node scripts/run-all-verify.cjs --fast        # 纯 Node / 静态 / 单测（跳过 Electron/CDP）
npm run build:native && npm run test:native   # 编译并校验 Rust 原生核心
npm run verify:prepackage                     # 打包前完整门禁
```

| 改了什么 | 必跑命令 |
| --- | --- |
| IPC 通道 / preload | `npm run test:ipc` |
| 渲染层 UI 文案 / 主题动效 | `npm run verify:i18n`、`verify-design-tokens / verify-motion.cjs` |
| 依赖外联 / 隐私 | `npm run verify:privacy` |
| 文件传输 / hostkey / TFTP | `npm run test:features` |
| 共享业务逻辑 / hooks / 纯函数 | `npm run test:unit` |
| 版本号 / README / CHANGELOG | `npm run test:docs` |
| 主进程窗口配置 | `npm run verify:sandbox` |

- 新增回归脚本必做**变异测试**（还原错误写法确认变红）。
- 改动 `src/shared` / `src/preload` / `src/main` 新增或拆分模块时，保持单文件 ≤ 480 行、≤ 19.5 KB、纯 LF 且 0 循环依赖（`node scripts/verify-no-cycles.cjs`）。
- 功能/交互/缺陷修复提交前，按 7 维对抗式自检过一遍 `git diff`（异步竞态、多端状态一致、交互焦点、真实边界、失败清理、视觉一致性、防假绿测试）。

## 硬约束（红线）

- **`sandbox: true` 已启用**：`src/main/bootstrap/window.ts` 不得改回 `sandbox: false`；preload 只允许依赖 `electron`（`contextBridge` / `ipcRenderer` / `webUtils`），禁引 Node 内置或外部模块，由 `scripts/verify-sandbox.cjs` 守卫。
- **零遥测**：禁统计/崩溃上报 SDK 与 `crashReporter`；`src` 内外联域名须在 `verify-privacy.cjs` 白名单内。
- **i18n 零硬编码**：`src/renderer` 中文硬编码基线 **0 行**，新文案走 `src/renderer/src/i18n/` 词典键。
- **视觉铁律**：禁 `backdrop-filter`、禁 `transition-all`、过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；`<button>` 内纵向 flex 子项配 `w-full min-w-0`。
- **Tailwind 4**：主题 token 在 `src/renderer/src/styles/index.css` 的 `@theme static` 块，仓库里**没有** `tailwind.config.js`；共享样式仍统一用三通道变量 `rgb(var(--c-*))`，新增 token 要同时给暗色兜底。
- **代码约定**：无分号、单引号、2 空格、LF；注释写「为什么」；IPC 常量只在 `src/shared/ipc.ts`，主进程走 `handle()`，渲染层只经 `window.api`；落盘走 `jsonStore`；路径守卫按语义选 `pathGuard.ts`；丢弃 promise 写 `void call(...)`。
- **更新说明说人话**：`CHANGELOG.md` 的 `<!-- release-notes:start/end -->` 面向普通用户写直白中文，不堆砌文件名或代码术语；工程细节放下方 `### Changed & Fixed`。

## 主线高频避坑

- **Electron 42+ 不在 postinstall 下载运行时**：本地或 CI 拉 Electron 前要先 `npx install-electron --no`，否则 `node_modules/electron/dist/electron.exe` 不存在，e2e 表现为「CDP 无可用页面目标」。
- **Electron 45 的剪贴板是异步的**：`clipboard.readText()` / `writeText()` 返回 Promise；读统一 `await`，写统一走 `window.api.clip.write`；对话框统一走 `src/main/util/dialogDirs.ts`。
- **electron-builder 26 的 schema 更严**：根级 `zip:` 段已不支持（会直接校验失败打不出包），zip 产物名走 `win.artifactName`。
- **测试隔离**：拉 Electron 前清理 `ELECTRON_RUN_AS_NODE`；单跑依赖 `.tsc-verify` 的脚本前先 `npx tsc -p tsconfig.verify.json`；起应用加 `--user-data-dir=<临时目录>`。
- **Windows 完整性**：构建前与打包后跑 `npm run check:integrity`；PowerShell 一律用 `pwsh -NoProfile`，禁用 PowerShell 5.1。
- **严禁提交**：含公司设备/明文密码的本地脚本、`.smoke-*/`、`releases/`、根目录 `CON`。

## 详细专题索引（按需阅读）

原 `AGENTS.md` 的长篇细则已零丢弃拆分至 `docs/agents/`：

- [docs/agents/repo-and-release.md](docs/agents/repo-and-release.md)：主线身份、发版 3 条硬约束与完整发布链路、Rust 原生核心、文档同步与不入库清单。
- [docs/agents/gates-and-review.md](docs/agents/gates-and-review.md)：完整门禁矩阵、`run-all-verify.cjs` 全量/增量用法、7 维对抗式自检清单与变异测试要求。
- [docs/agents/conventions-and-pitfalls.md](docs/agents/conventions-and-pitfalls.md)：硬约束细则、Tailwind 4 与 Electron 45 的写法、主线特有的坑、代码约定与 Windows 完整性说明。

## 发版前必查清单

1. `git remote get-url origin` 确认是 `yanxici/ssh-workbench`，`npm run check:integrity` 确认目录完整性（线路守卫见上方待办）。
2. `npm run build:native && npm run test:docs && npm run test:unit && npm run verify:prepackage` 全绿。
3. 核对 `package.json` 版本号、`README.md`、`README.en.md`、`AGENTS.md` 与 `CHANGELOG.md` 一致。
4. 打 tag 后确认 Release 正文来自 `scripts/extract-release-notes.cjs`，不是占位符。

## 快速检索

```powershell
git remote get-url origin
git branch --show-current
npm run assert:line
rg -n 'PATTERN' src --glob '*.ts' --glob '*.tsx'
```

`CHANGELOG.md` 很大，按版本段读，别整文件灌进上下文。
