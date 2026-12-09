# AGENTS.md — ssh-workbench（发布库）

Portix / ssh-workbench 的**发布库**，GitHub: `yanxici/ssh-workbench`，Gitee 镜像: `w3554334905/ssh-workbench`（发版以 `origin` 与 tag 为准）。
当前版本 **v2.7.6**，业务修复与实验库同步，技术栈保持稳定：
**Electron 33.4.11（Node 20 / Chromium 130）/ React 18.3.1 / xterm 5.5 / Tailwind 3.4（`tailwind.config.js`）/ Vite 5 / electron-vite 2 / electron-builder 25**，打包输出目录固定为 **`dist-release`**。

**本目录是发布库，不是技术栈升级实验库（`D:\ssh-workbench-upgrade-x`）。** 两条线版本号相同，不能用目录名、分支名或版本号判断，动手前先跑：

```powershell
npm run assert:line
```

## 发布库身份与双仓边界

| 维度 | 发布库（本目录） | 实验库（`D:\ssh-workbench-upgrade-x`） |
| --- | --- | --- |
| GitHub / 镜像 | `yanxici/ssh-workbench`（Gitee: `w3554334905/ssh-workbench`） | `yanxici/ssh-workbench-upgrade-x` |
| Electron / React | **33.4.11**（Node 20）/ **18.3.1** | 45.3.1（Node 24）/ 19.3.1 |
| xterm / Tailwind | **5.5** / **3.4（`tailwind.config.js`）** | 6.0 / 4.3（`@theme`） |
| 构建 / 打包目录 | **vite 5 / electron-vite 2 / builder 25** / **`dist-release`** | vite 7 / electron-vite 5 / builder 26.8.1 / `dist-upgrade-x` |
| lucide-react / 发版 | **0.469** / tag 或 `workflow_dispatch` | 1.72 / 仅 `workflow_dispatch` |

- **发布库专属主进程文件（3 个）**：`src/main/updaterChannel.ts`、`src/main/ipc/support.ts`、`src/main/store/supportBundle.ts`。
- **双仓对照**：共同祖先 `fe98c3f`（v2.0.0），非领先/落后关系，**严禁 fast-forward 合并**。对照实验库用 `git fetch https://github.com/yanxici/ssh-workbench-upgrade-x.git main && git diff FETCH_HEAD origin/main -- <path>`。
- **发版硬约束**：tag 与 `package.json` 的 `version` 必须一致；打包目录固定 `dist-release`；Release 只上传 Setup / blockmap / `latest.yml`（zip 仅作排障 artifact）。
- **Rust 原生核心**：`native/` 由两库共用，`npm install` 不编译它；打包/发版前必跑 `npm run build:native`，回退对照跑 `npm run test:native`。

## 常用命令与门禁

```powershell
npm run assert:line                           # 线路守卫（origin / 依赖主版本 / TW3 / dist-release）
npm run check                                 # typecheck (node + web) + eslint
npm run lint:scripts                          # 校验 scripts/**/*.cjs
npm run verify:file-size                      # 单文件体积硬门禁（<= 500 行 / 20 KB）
npm run check:diff-budget                     # 变更粒度预算检查
npm run setup:hooks                           # 启用本地 .githooks 预检
node scripts/run-all-verify.cjs --changed     # 增量门禁（按 git diff 跑关联脚本 + 核心守卫）
node scripts/run-all-verify.cjs --fast        # 纯 Node / 静态 / 单测（跳过 Electron/CDP）
npm run build:native && npm run test:native   # 编译并校验 Rust 原生核心
npm run verify:prepackage                     # 打包前完整门禁
```

| 改了什么 | 必跑命令 |
| --- | --- |
| IPC 通道 / preload | `npm run test:ipc` |
| 渲染层 UI 文案 / 主题动效 | `npm run verify:i18n`、`verify-theme / design-tokens / motion.cjs` |
| 跨库同步 / 依赖外联 | `node scripts/verify-cross-stack-compat.cjs`、`npm run verify:privacy` |
| 文件传输 / hostkey / TFTP | `npm run test:features` |
| 版本号 / README / CHANGELOG | `npm run test:docs` |

- 新增回归脚本必做**变异测试**（还原错误写法确认变红）。
- 改动 `src/shared` / `src/preload` / `src/main` 新增或拆分模块时，保持单文件 ≤ 480 行、≤ 19.5 KB、纯 LF 且 0 循环依赖（`node scripts/verify-no-cycles.cjs`）。
- 状态机核心（`src/shared/stateMachines/*.ts`）改动后，同步校验 `verify-sm-*.cjs`（已纳入 `tsconfig.verify.json` 与 `--changed`）。
- 功能/交互/缺陷修复提交前，按 7 维对抗式自检过一遍 `git diff`（异步竞态、多端状态一致、交互焦点、真实边界、失败清理、视觉双栈、防假绿测试）。

## 硬约束（红线）

- **发布线不追新**：不在本目录单独升级 Electron / React / xterm / Tailwind 大版本；`sandbox: false` 保持不变。
- **零遥测**：禁统计/崩溃上报 SDK 与 `crashReporter`；`src` 内外联域名须在 `verify-privacy.cjs` 白名单内。
- **i18n 零硬编码**：`src/renderer` 中文硬编码基线 **0 行**，新文案走 `src/renderer/src/i18n/` 词典键。
- **视觉铁律**：禁 `backdrop-filter`、禁 `transition-all`、过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；`<button>` 内纵向 flex 子项配 `w-full min-w-0`。
- **双栈兼容**：共享业务代码统一用三通道变量 `rgb(var(--c-*))` 与 TW3 类名（禁无兜底 TW4 `@theme` 变量及 `outline-hidden` / `rounded-xs` / `shadow-xs` / `bg-linear-*`）；同步后必跑 `node scripts/verify-cross-stack-compat.cjs`。
- **代码约定**：无分号、单引号、2 空格、LF；注释写「为什么」；IPC 常量只在 `src/shared/ipc.ts`，主进程走 `handle()`，渲染层只经 `window.api`；落盘走 `jsonStore`；路径守卫按语义选 `pathGuard.ts`；丢弃 promise 写 `void call(...)`。
- **更新说明说人话**：`CHANGELOG.md` 的 `<!-- release-notes:start/end -->` 面向普通用户写直白中文，不堆砌文件名或代码术语；工程细节放下方 `### Changed & Fixed`。

## 发布线高频避坑

- **Tailwind 3**：主题色在 `tailwind.config.js` 与 `src/renderer/src/styles/index.css`，无 TW4 `@theme`。
- **剪贴板与对话框**：Electron 33 `clipboard.readText()` 为同步字符串（读统一 `await` 兼容双栈，写走 `window.api.clip.write`）；对话框统一走 `src/main/util/dialogDirs.ts`。
- **测试隔离**：拉 Electron 前清理 `ELECTRON_RUN_AS_NODE`；单跑依赖 `.tsc-verify` 的脚本前先 `npx tsc -p tsconfig.verify.json`；起应用加 `--user-data-dir=<临时目录>`。
- **Windows 完整性**：构建前与打包后跑 `npm run check:integrity`；PowerShell 一律用 `pwsh -NoProfile`，禁用 PowerShell 5.1。
- **严禁提交**：含公司设备/明文密码的本地脚本、`.smoke-*/`、`releases/`、根目录 `CON`。

## 详细专题索引（按需阅读）

原 `AGENTS.md` 的长篇细则已零丢弃拆分至 `docs/agents/`：

- [docs/agents/repo-and-release.md](docs/agents/repo-and-release.md)：双仓完整对照表、跨库 diff 命令、发版 3 条硬约束、Rust 原生核心、文档同步与不入库清单。
- [docs/agents/gates-and-review.md](docs/agents/gates-and-review.md)：完整门禁矩阵、`run-all-verify.cjs` 全量/增量用法、7 维对抗式自检清单与变异测试要求。
- [docs/agents/conventions-and-pitfalls.md](docs/agents/conventions-and-pitfalls.md)：硬约束细则、双栈兼容完整映射、发布线特有的坑、代码约定与 Windows 完整性说明。

## 发版前必查清单

1. `npm run assert:line` 确认为发布库，`npm run check:integrity` 确认目录完整性。
2. `npm run build:native && npm run test:docs && npm run verify:prepackage` 全绿。
3. 核对 `package.json` 版本号、`README.md`、`README.en.md` 与 `CHANGELOG.md` 一致。

## 快速检索

```powershell
git remote get-url origin
git branch --show-current
npm run assert:line
rg -n 'PATTERN' src --glob '*.ts' --glob '*.tsx'
```

`CHANGELOG.md` 很大，按版本段读，别整文件灌进上下文。
