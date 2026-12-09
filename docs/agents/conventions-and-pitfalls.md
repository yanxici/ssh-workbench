# 编码规范、双栈兼容与发布线特有的坑

## 硬约束细节

- **零遥测**：不得引入统计/崩溃上报 SDK，不得出现 `crashReporter`。`src` 里每个 http(s) 主机都要在 `verify-privacy.cjs` 的白名单内。
- **i18n 基线只减不增**：`src/renderer` 中文硬编码基线当前 **0 行**，新文案走 `src/renderer/src/i18n/` 词典键，不写死在 JSX。
- **视觉铁律**：禁 `backdrop-filter`（Windows 合成器残影发虚）、禁 `transition-all`、过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；`<button>` 内纵向 flex 子项必须配 `w-full min-w-0`。`src/main/smoke.ts` 把 `blurCount` / `longTransitionCount` / `transitionAllCount` 写进 `smoke-result.json`，但**只上报、不判退出码** —— 违反了不会报错，改完自己看这三个数。
- **`sandbox: false` 保持不变**（既定决策）。
- **发布线不追新**：Electron / React / Tailwind 的大版本升级在实验库验证后再整体回迁，不在本目录单独跳版本。

## 跨库同步按双栈兼容写法

发布库（TW3 / Electron 33 / React 18 / xterm 5）与实验库（TW4 / Electron 45 / React 19 / xterm 6）共享业务代码，从实验库同步或新增共享业务代码时禁止原样带入单栈专有写法：

- **CSS 变量**：TS/TSX（含内联 `style`、CodeMirror `EditorView.theme` 等）一律使用两库共有的三通道变量 `rgb(var(--c-*))` / `rgb(var(--c-*) / <alpha>)` 及共有语义变量（`--shadow-*` / `--duration-*` / `--ease-out-expo` / `--size-*`）；禁止写无兜底的 TW4 `@theme` 独有变量（`var(--color-*)`、`var(--font-*)`、`var(--spacing-*)`、`var(--radius-*)`、`var(--text-*)`、`var(--animate-*)`）。等宽字体优先用 `font-mono` 类，写 CSS `fontFamily` 时必须带显式回退链 `var(--font-mono, 'JetBrains Mono', 'Fira Code', Consolas, monospace)`。
- **Tailwind 类名**：从实验库同步到本库（TW3）时必须将 TW4 独有工具类改回 TW3 等价类（`outline-hidden` → `outline-none`、`rounded-xs` → `rounded-sm`、`shadow-xs` → `shadow-sm`、`bg-linear-*` → `bg-gradient-*` 等），不得直接覆盖。
- **Electron / 运行时 API**：读剪贴板统一 `await`（兼容 Promise 与同步字符串），写剪贴板统一走 `window.api.clip.write`，对话框统一走 `src/main/util/dialogDirs.ts`。
- **同步后必跑静态守卫**：CSS 变量或工具类失效不会报 tsc 错误，跨库同步后必须在本库跑 `node scripts/verify-cross-stack-compat.cjs`（已纳入 `run-all-verify.cjs`）。

## 发布线特有的坑

- **Tailwind 3 用 `tailwind.config.js`**：主题色在 `tailwind.config.js` 和 `src/renderer/src/styles/index.css` 的 CSS 变量里，不存在实验库的 `@theme` 块。跨库搬样式时别把 `@theme` / `--spacing-*` 断言直接搬过来。
- **Electron 33 的 `clipboard.readText()` 仍是同步字符串**。实验库 Electron 45 已改成 Promise，跨库搬剪贴板代码时必须重新确认；复制仍统一走 preload 桥 `window.api.clip.write`。
- **对话框统一走 `src/main/util/dialogDirs.ts`**，不要在调用点各自拼路径。该模块按 Electron 43 的行为变更提前兜底，发布线同样复用。
- **`ELECTRON_RUN_AS_NODE=1` 会造成假测试**：`require('electron')` 拿到路径字符串，静态断言全绿但运行时那段没跑。拉 Electron 前先清掉。
- **单跑某些脚本要先编译**：`verify-zip / diff / mdns / metrics / net / parse / proxy / report / socks5` 及 `verify-sm-*` 依赖 `.tsc-verify`。`run-all-verify --only=` 会自动补编译；直接单跑前需先 `npx tsc -p tsconfig.verify.json`。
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
