@AGENTS.md

## 前端 6 条红线（Electron 45 / React 19 / xterm 6 / Tailwind 4）

1. **零中文硬编码**：`src/renderer` 新增界面文案一律走 `src/renderer/src/i18n/` 词典键，保持基线 0 行。
2. **TW4 用 `@theme`**：主题 token 在 `src/renderer/src/styles/index.css` 的 `@theme static` 块（仓库里没有 `tailwind.config.js`）；共享样式仍统一用 `rgb(var(--c-*))` 三通道变量，新增 token 必须同时给暗色兜底。
3. **视觉铁律**：禁 `backdrop-filter`、禁 `transition-all`、过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；`<button>` 内纵向 flex 子项须配 `w-full min-w-0`。
4. **IPC 与剪贴板边界**：渲染层只经 `window.api.*` 与主进程通信；Electron 45 的 `clipboard` 读写都是 Promise，读统一 `await`，写统一走 `window.api.clip.write`，不直接调 Node/Electron 原生 API。
5. **沙箱不可回退**：`src/main/bootstrap/window.ts` 保持 `sandbox: true`，preload 只依赖 `electron` 的 `contextBridge` / `ipcRenderer` / `webUtils`；新样式挂 `useTokenFlag(panel)` 保证可回滚。
6. **改完必跑守卫**：`npm run check`、`npm run verify:i18n`、`node scripts/verify-cross-stack-compat.cjs`、`npm run verify:sandbox`。
