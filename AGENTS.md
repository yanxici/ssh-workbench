# AGENTS.md — ssh-workbench（发布库）

Portix / ssh-workbench 的**发布库**，GitHub: `yanxici/ssh-workbench`。
发布库当前版本为 **v2.7.2**，业务修复与实验库同步，技术栈保持稳定：
Electron 33 / React 18 / xterm 5 / Tailwind 3 / Vite 5。

**这个 checkout 是发布库，不是技术栈升级实验库。** 两条线版本号相同，目录名
也都可能带 `ssh-workbench`，所以不能用目录名、分支名或版本号判断。动手前先跑：

```powershell
npm run assert:line
```

它同时校验 `origin` 的 GitHub slug、依赖主版本、Tailwind 3 配置和打包目录。
本目录的 `origin` 必须指向 `yanxici/ssh-workbench`。实验库请使用独立目录
`D:\ssh-workbench-upgrade-x`，不在本目录开发升级实验。

本目录额外保留的 `gitee` remote 只作为发布镜像；发版以 `origin` 和 tag 为准。

## 两个仓库

| | 发布库（本目录） | 实验库 |
| --- | --- | --- |
| GitHub | `yanxici/ssh-workbench` | `yanxici/ssh-workbench-upgrade-x` |
| Gitee | `w3554334905/ssh-workbench`（镜像） | — |
| 本地目录 | `D:\ssh-workbench` | `D:\ssh-workbench-upgrade-x` |
| 当前分支 | `main` | `main` |
| 版本 | v2.7.2 | v2.7.1（已同步本次业务修复） |
| Electron | **33.4.11**（Node 20 / Chromium 130 / ABI 130） | 45.3.1（Node 24 / Chromium 156 / ABI 150） |
| React | **18.3.1** | 19.3.1 |
| xterm | **5.5** | 6.0 |
| Tailwind | **3.4**（`tailwind.config.js`） | 4.3（CSS `@theme`，无 config 文件） |
| 构建 | **vite 5 / electron-vite 2 / builder 25** | vite 7 / electron-vite 5 / builder 26.8.1 |
| lucide-react | **0.469** | 1.72 |
| 发版 | tag 或 `workflow_dispatch` 触发 GitHub Release | 仅 `workflow_dispatch` |

两库共同祖先 `fe98c3f`（v2.0.0），此后各自演进。**不是简单的领先/落后关系，
别用 fast-forward 思路合并。** 需要对照时用：

```powershell
git fetch https://github.com/yanxici/ssh-workbench-upgrade-x.git main
git diff FETCH_HEAD origin/main -- <path>
```

发布库比实验库多三个发布侧专属主进程文件：`src/main/updaterChannel.ts`、
`src/main/ipc/support.ts`、`src/main/store/supportBundle.ts`。其余差异大量来自
发布工具链、文档与各线验证脚本，不能按「少了几个文件」判断业务是否同步。

## 发版

`.github/workflows/release.yml` 由 `push tag v*` 或手动 `workflow_dispatch` 触发。
发版链路有三个硬约束：

1. tag 与 `package.json` 的 `version` 必须一致，否则 CI 直接失败。
2. 打包目录固定为 `dist-release`，CI 从 `electron-builder.yml` 解析，
   不要改回 `dist-vNN`，也不要用实验库的 `dist-upgrade-x`。
3. Release 只上传 Setup / blockmap / `latest.yml`；zip 只作为排障 artifact。

发版前至少跑：

```powershell
npm run build:native
npm run test:docs
npm run verify:prepackage
```

## Rust 原生核心

v2.6.0 起两库共用 `native/`（`portix-core` / `portix-napi`，Node-API ABI 对
Electron 33/45 通用）。`npm install` 不编译它，`.node` 缺失或损坏时运行时会
静默回退纯 JS —— 测试全绿不代表原生路径真的跑过。

```powershell
npm run build:native   # 需要 Rust stable；可用 CARGO 指定 cargo
npm run test:native    # 编译 verify 产物并跑原生/回退对照
```

打包/发版前必须先 `npm run build:native`，CI 已按这个顺序执行。

## 门禁

改完至少 `npm run check`（typecheck node+web + eslint）。按改动面追加：

| 改了什么 | 跑什么 |
| --- | --- |
| 不确定 checkout / 线路 | `npm run assert:line` |
| IPC 通道 / preload | `npm run test:ipc` |
| 渲染层 UI 文案 | `npm run verify:i18n` |
| 依赖 / 外联地址 | `npm run verify:privacy` |
| 主题 / 间距 / 动效 | `node scripts/verify-theme.cjs`、`verify-design-tokens.cjs`、`verify-motion.cjs` |
| 跨库同步 / 双栈兼容 | `node scripts/verify-cross-stack-compat.cjs` |
| 剪贴板相关 | `node scripts/verify-clipboard.cjs` |
| 对话框落点 | `node scripts/verify-dialog-dirs.cjs` |
| Rust 原生核心 / `native/` | `npm run test:native` |
| 版本号 / README / CHANGELOG | `npm run test:docs` |
| 文件传输 / hostkey / TFTP | `npm run test:features` |
| 打包前 | `npm run verify:prepackage` |

全量回归（所有 `verify-*.cjs`，包含线路守卫）：

```powershell
$env:CI='true'; node scripts/run-all-verify.cjs; Remove-Item Env:\CI
node scripts/run-all-verify.cjs --changed        # 增量门禁：按 git diff 跑关联脚本 + 核心守卫（日常开发秒级）
node scripts/run-all-verify.cjs --fast           # 纯 Node/静态/单测（跳过 Electron/CDP）
node scripts/run-all-verify.cjs --with-bench     # 含 verify-native-core 完整 1 万文件 A/B 压测
node scripts/run-all-verify.cjs --only=ipc
node scripts/run-all-verify.cjs --list
```

`KNOWN_FAIL` 为空。`CI=true` 只跳过两个依赖真实交互式桌面的脚本
（`verify-tabbar-os` / `verify-tabmenu-os`）。

## 改动后对抗式自检

除跑通门禁外，凡涉及功能优化、交互调整或缺陷修复，提交前必须对 `git diff` 及其直接上下游调用链按以下 7 维过一遍（不泛谈风格，只查会漏进使用现场的真缺陷）：

- **异步竞态与乱序**：盯紧每个 `await`、定时器、`requestAnimationFrame` 与懒加载；排查挂起期间事件先到是否被 `if (!ready) return` / `obj?.fn()` 静默吞掉、旧请求晚返回是否覆盖新状态（缺 `seq`/取消校验）、以及快速连点是否触发重复执行。
- **多端状态与缓存一致**：核对「渲染层 UI / Store ↔ 本地缓存 ↔ 主进程 ↔ 远端设备/磁盘」在首连、切换、后台隐藏（`display: none`）、分屏、断线重连、关闭复用（id 复用）下是否始终收敛；写操作后是否同步失效缓存并清理残留态。
- **交互、焦点与快捷键冲突**：检查键盘（快捷键作用域、有选区 vs 无选区、中文输入法 IME 组合态、弹层打开是否漏透按键到终端、关闭后焦点是否归还）、鼠标（拖拽中途取消/右键/中键/双击/热区遮挡）、剪贴板与系统对话框落点。
- **真实数据、规模与设备环境边界**：刻意过一遍对称与极端边界 —— 同名目录下载再回传（`tmp` → `/tmp`）、空目录/空列表、尾斜杠/空格/特殊字符路径、超长跨行提示符、数千条连接或几十 MB 大文件、高 RTT（150ms+）弱网、无 `sftp-server` 的 BusyBox/OpenWrt、非 UTF-8 串口、Windows 反斜杠与盘符根。
- **失败反馈、数据安全与资源清理**：耗时或可能失败的操作须有即时加载态、防连点与可读报错，杜绝「点了没反应」或「静默假成功」；取消/关闭/异常退出时确认真停掉并释放句柄、连接、定时器与 `.part` 临时文件；保存局部配置时不得误清凭据或旧字段。
- **视觉渲染与双栈兼容**：核对深浅主题、窗口缩放/极窄侧栏/长文本截断溢出、列表密度、滚动与选区层级；确认共享代码在发布库（Electron 33 / TW3 / React 18 / xterm 5）与实验库（Electron 45 / TW4 / React 19 / xterm 6）均无单栈失效。
- **防「假绿测试」**：不只在 0ms 本地快乐路径下验「没报错/能连通」；涉及时序、传输或故障恢复的改动，回归测试须注入可控延迟（如 100–150ms）、覆盖取消/失败分支并直接断言**对端真实状态**，高风险交互改动优先起隔离 `--user-data-dir` 实例实测。

## 硬约束

- **零遥测**：不得引入统计/崩溃上报 SDK，不得出现 `crashReporter`。
  `src` 里每个 http(s) 主机都要在 `verify-privacy.cjs` 的白名单内。
- **i18n 基线只减不增**：`src/renderer` 中文硬编码基线当前 **0 行**，
  新文案走 `src/renderer/src/i18n/` 词典键，不写死在 JSX。
- **视觉铁律**：禁 `backdrop-filter`（Windows 合成器残影发虚）、禁 `transition-all`、
  过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；
  `<button>` 内纵向 flex 子项必须配 `w-full min-w-0`。
  `src/main/smoke.ts` 把 `blurCount` / `longTransitionCount` / `transitionAllCount`
  写进 `smoke-result.json`，但**只上报、不判退出码** —— 违反了不会报错，改完自己看这三个数。
- **文档同步**：改 version 要同步 `README.md` 的 `当前版本：**vX.Y.Z**`、
  `README.en.md` 的 `Current: **vX.Y.Z**`、`CHANGELOG.md` 的
  `## [X.Y.Z] - YYYY-MM-DD`（正文 ≥ 200 字符）。两份 README 的「最近更新」
  第一条必须是新版本，追加到末尾不算数。
- **更新说明说人话**：`CHANGELOG.md` 里 `<!-- release-notes:start -->` 到
  `<!-- release-notes:end -->` 之间的内容会直接展示在 GitHub / Gitee Release 页面和
  应用内更新弹窗里，面向普通用户而不是开发者。禁止堆砌文件名、变量/类型名、编译选项、
  代码术语或 AI 腔（如 `ipcContract.ts`、`noImplicitAny`、`FIFO`、`StrictMode`），
  只用直白中文写清楚「多了什么功能、变快/变稳了什么、修了什么使用痛点」；具体文件和
  工程实现细节全部放到下方的 `### Changed & Fixed` 段落。
- **`sandbox: false` 保持不变**（既定决策）。
- **发布线不追新**：Electron / React / Tailwind 的大版本升级在实验库验证后
  再整体回迁，不在本目录单独跳版本。
- **跨库同步按双栈兼容写法**：发布库（TW3 / Electron 33 / React 18 / xterm 5）与
  实验库（TW4 / Electron 45 / React 19 / xterm 6）共享业务代码，从实验库同步或新增
  共享业务代码时禁止原样带入单栈专有写法：
  - **CSS 变量**：TS/TSX（含内联 `style`、CodeMirror `EditorView.theme` 等）一律使用
    两库共有的三通道变量 `rgb(var(--c-*))` / `rgb(var(--c-*) / <alpha>)` 及共有语义变量
    （`--shadow-*` / `--duration-*` / `--ease-out-expo` / `--size-*`）；禁止写无兜底的
    TW4 `@theme` 独有变量（`var(--color-*)`、`var(--font-*)`、`var(--spacing-*)`、
    `var(--radius-*)`、`var(--text-*)`、`var(--animate-*)`）。等宽字体优先用 `font-mono`
    类，写 CSS `fontFamily` 时必须带显式回退链
    `var(--font-mono, 'JetBrains Mono', 'Fira Code', Consolas, monospace)`。
  - **Tailwind 类名**：从实验库同步到本库（TW3）时必须将 TW4 独有工具类改回 TW3 等价类
    （`outline-hidden` → `outline-none`、`rounded-xs` → `rounded-sm`、`shadow-xs` →
    `shadow-sm`、`bg-linear-*` → `bg-gradient-*` 等），不得直接覆盖。
  - **Electron / 运行时 API**：读剪贴板统一 `await`（兼容 Promise 与同步字符串），写剪贴板
    统一走 `window.api.clip.write`，对话框统一走 `src/main/util/dialogDirs.ts`。
  - **同步后必跑静态守卫**：CSS 变量或工具类失效不会报 tsc 错误，跨库同步后必须在本库
    跑 `node scripts/verify-cross-stack-compat.cjs`（已纳入 `run-all-verify.cjs`）。
- **新增回归脚本要做变异测试**：把修复改回错误写法，确认脚本真的变红并点名行号。

## 发布线特有的坑

- **Tailwind 3 用 `tailwind.config.js`**：主题色在 `tailwind.config.js` 和
  `src/renderer/src/styles/index.css` 的 CSS 变量里，不存在实验库的 `@theme` 块。
  跨库搬样式时别把 `@theme` / `--spacing-*` 断言直接搬过来。
- **Electron 33 的 `clipboard.readText()` 仍是同步字符串**。实验库 Electron 45
  已改成 Promise，跨库搬剪贴板代码时必须重新确认；复制仍统一走 preload 桥
  `window.api.clip.write`。
- **对话框统一走 `src/main/util/dialogDirs.ts`**，不要在调用点各自拼路径。
  该模块按 Electron 43 的行为变更提前兜底，发布线同样复用。
- **`ELECTRON_RUN_AS_NODE=1` 会造成假测试**：`require('electron')` 拿到路径字符串，
  静态断言全绿但运行时那段没跑。拉 Electron 前先清掉。
- **单跑某些脚本要先编译**：`verify-zip / diff / mdns / metrics / net / parse /
  proxy / report / socks5` 依赖 `.tsc-verify`。`run-all-verify --only=` 会自动补编译；
  直接 `node scripts/verify-zip.cjs` 会 `MODULE_NOT_FOUND`，需先
  `npx tsc -p tsconfig.verify.json`。
- **起应用要隔离 userData**：`--user-data-dir=<临时目录>`，避开单实例锁与真实数据。

## 代码约定

- 风格既定：无分号、单引号、2 空格、LF。无 Prettier / EditorConfig，
  `lint:fix` 只修规则问题，别顺手格式化无关文件。
- 注释写「为什么」，记录踩过的坑与取舍，不写复述代码的话。
- **IPC 三层同源**：常量只在 `src/shared/ipc.ts`，主进程用
  `src/main/ipc/handle.ts` 的 `handle<A>(IPC.XXX, fn)` 注册（自动包装
  `{ ok, data | error }` 并记错误日志），渲染层只经 preload 的 `window.api`。
  禁止硬编码通道字符串。新增通道记得在 `handle.ts` 的 `channelTitle` 加中文标题。
- **路径守卫按语义选**（`src/main/store/pathGuard.ts`）：破坏性操作
  `assertSafeLocalPath`，下载落点 `assertSafeWriteDir`，只读来源 `assertSafeReadPath`。
  远端 POSIX 名字用 `src/shared/remotePath.ts`，它刻意允许 `:` `?` `*`（Linux 合法）。
- 落盘走 `jsonStore`（原子写 + 读改写串行化），别绕过它直接 `fs.writeFile`。
- 新样式挂在 `useTokenFlag(panel)` 后面保证可独立回滚；只验「新样式对」
  而不验「开关能切回去」等于没验。
- IPC 调用显式丢弃 promise 写 `void call(...)`。

## Windows 专属

本地沙箱工具可能给目录贴 `Low Mandatory Level`，导致打包后的 exe 双击无反应
（退出码 `-2147483645`）。**构建前与打包后**都跑 `npm run check:integrity`，
命中用管理员跑 `npm run fix:integrity`。`guard:integrity` 的硬锁会切断
workspace-write 型 ACL 沙箱，按需再开。
仓库自带 `scripts/*.ps1` 已用 `pwsh -NoProfile -File` 调用，不要改成 `powershell`（5.1）。

## 不要提交

`.gitignore` 已覆盖构建产物、日志、探针与临时目录。额外注意：
`scripts/set-charger-password.cjs`、`set-xcmd-passwords.cjs`、
`switch-robot-to-password.cjs`、`import-xcmd.cjs`、`verify-xcmd-import.cjs`、
`gen-rtu-commands.cjs` 等含公司设备信息 / 明文密码，只留本地；
`.smoke-*/` 内含整份业务数据副本；`releases/` 是 ~80MB 安装包；
仓库根的 `CON` 是 git 凭据助手留下的账号提示文件。都不入库。

## 检索建议

```powershell
git remote get-url origin
git branch --show-current
npm run assert:line
rg -n 'PATTERN' src --glob '*.ts' --glob '*.tsx'
```

`CHANGELOG.md` 很大，按版本段读，别整文件灌进上下文。
