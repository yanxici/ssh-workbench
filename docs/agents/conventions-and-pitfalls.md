# 编码规范、技术栈写法与主线特有的坑

## 硬约束细节

- **零遥测**：不得引入统计/崩溃上报 SDK，不得出现 `crashReporter`。`src` 里每个 http(s) 主机都要在 `verify-privacy.cjs` 的白名单内。
- **i18n 基线只减不增**：`src/renderer` 中文硬编码基线当前 **0 行**，新文案走 `src/renderer/src/i18n/` 词典键，不写死在 JSX。
- **视觉铁律**：禁 `backdrop-filter`（Windows 合成器残影发虚）、禁 `transition-all`、过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；`<button>` 内纵向 flex 子项必须配 `w-full min-w-0`。`smoke-result.json` 里的 `blurCount` / `longTransitionCount` / `transitionAllCount` **只上报、不判退出码** —— 违反了不会报错，改完自己看这三个数。
- **`sandbox: true` 已启用**（v2.8.0 起）：`src/main/bootstrap/window.ts` 不得改回 `sandbox: false`；preload 只允许依赖 `electron` 的 `contextBridge` / `ipcRenderer` / `webUtils`，禁引 Node 内置或外部模块。`scripts/verify-sandbox.cjs` 会做静态断言 + 真沙箱冒烟。
- **技术栈升级只有一条线**：Electron 45 / React 19 / xterm 6 / Tailwind 4 / Vite 7 / builder 26 就是当前主线。Electron 33 / React 18 / xterm 5 / Tailwind 3 的旧快照冻结在 `archive/electron-33`，不再同步、不再回灌。

## 样式与运行时 API 写法

- **CSS 变量**：TS/TSX（含内联 `style`、CodeMirror `EditorView.theme` 等）一律使用三通道变量 `rgb(var(--c-*))` / `rgb(var(--c-*) / <alpha>)` 及共用语义变量（`--shadow-*` / `--duration-*` / `--ease-out-expo` / `--size-*`）。等宽字体优先用 `font-mono` 类，写 CSS `fontFamily` 时必须带显式回退链 `var(--font-mono, 'JetBrains Mono', 'Fira Code', Consolas, monospace)`。
- **Tailwind 4 用 `@theme`**：主题 token 在 `src/renderer/src/styles/index.css` 的 `@theme static` 块里，仓库里没有 `tailwind.config.js`（v2.8.0 已删除）。新增 token 时同时给暗色版兜底，别只加一半。
- **Electron 45 的剪贴板是异步的**：`clipboard.readText()` / `writeText()` 返回 Promise。读统一 `await`，写统一走 preload 桥 `window.api.clip.write`，渲染层不直接碰原生 API。
- **同步后必跑静态守卫**：CSS 变量或工具类失效不会报 tsc 错误，改完样式必须跑 `node scripts/verify-cross-stack-compat.cjs`（已纳入 `run-all-verify.cjs`）与 `npm run verify:i18n`。

## 主线特有的坑

- **Electron 42+ 不在 postinstall 下载运行时**：`npm ci` 之后要先 `npx install-electron --no`，否则 `node_modules/electron/dist/electron.exe` 不存在。CI 里漏了这一步，表现是 UI e2e 先等一次 150 MB 下载、然后报 `CDP 无可用页面目标`，很容易被误判成 CDP 或服务器的问题。
- **electron-builder 26 的 schema 更严**：根级 `zip:` 段已不被接受（会直接校验失败，安装包都打不出来），zip 产物名走 `win.artifactName`；`artifactName` 里绝不能出现空格，否则 `latest.yml` 的下载地址恒 404。
- **对话框统一走 `src/main/util/dialogDirs.ts`**，不要在调用点各自拼路径。
- **`ELECTRON_RUN_AS_NODE=1` 会造成假测试**：`require('electron')` 拿到路径字符串，静态断言全绿但运行时那段没跑。拉 Electron 前先清掉。
- **单跑某些脚本要先编译**：依赖 `.tsc-verify` 的 `verify-*.cjs`（hostkey、tftp、shellfs、conn-transfer、repository-split 等）直接单跑前需先 `npx tsc -p tsconfig.verify.json`；`run-all-verify --only=` 会自动补编译。
- **起应用要隔离 userData**：`--user-data-dir=<临时目录>`，避开单实例锁与真实数据。

## 代码约定

- 风格既定：无分号、单引号、2 空格、LF。无 Prettier / EditorConfig，`lint:fix` 只修规则问题，别顺手格式化无关文件。
- 注释写「为什么」，记录踩过的坑与取舍，不写复述代码的话。
- **IPC 三层同源**：常量只在 `src/shared/ipc.ts`，主进程用 `src/main/ipc/handle.ts` 的 `handle<A>(IPC.XXX, fn)` 注册（自动包装 `{ ok, data | error }` 并记错误日志），渲染层只经 preload 的 `window.api`。禁止硬编码通道字符串。新增通道记得在 `handle.ts` 的 `channelTitle` 加中文标题。
- **路径守卫按语义选**（`src/main/store/pathGuard.ts`）：破坏性操作 `assertSafeLocalPath`，下载落点 `assertSafeWriteDir`，只读来源 `assertSafeReadPath`。远端 POSIX 名字用 `src/shared/remotePath.ts`，它刻意允许 `:` `?` `*`（Linux 合法）。
- 落盘走 `jsonStore`（原子写 + 读改写串行化），别绕过它直接 `fs.writeFile`。
- 新样式挂在 `useTokenFlag(panel)` 后面保证可独立回滚；只验「新样式对」而不验「开关能切回去」等于没验。
- IPC 调用显式丢弃 promise 写 `void call(...)`。

## Windows 专属

本地沙箱工具可能给目录贴 `Low Mandatory Level`，导致打包后的 exe 双击无反应（退出码 `-2147483645`）。**构建前与打包后**都跑 `npm run check:integrity`，命中用管理员跑 `npm run fix:integrity`。`guard:integrity` 的硬锁会切断 workspace-write 型 ACL 沙箱，按需再开。
仓库自带 `scripts/*.ps1` 已用 `pwsh -NoProfile -File` 调用，不要改成 `powershell`（5.1）。
