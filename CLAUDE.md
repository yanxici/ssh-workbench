@AGENTS.md

## 发布库前端 6 条红线（Electron 33 / React 18 / xterm 5 / Tailwind 3）

1. **零中文硬编码**：`src/renderer` 新增界面文案一律走 `src/renderer/src/i18n/` 词典键，保持基线 0 行。
2. **TW3 与双栈兼容**：样式走 `tailwind.config.js` 与 `rgb(var(--c-*))` 三通道变量，禁写无兜底 TW4 `@theme` 变量（`var(--color-*)` 等）及 TW4 独有工具类（`outline-hidden` / `rounded-xs` / `shadow-xs` / `bg-linear-*`）。
3. **视觉铁律**：禁 `backdrop-filter`、禁 `transition-all`、过渡 ≤ 150ms、禁 transform 缩放动画、禁任意 `text-[Npx]`；`<button>` 内纵向 flex 子项须配 `w-full min-w-0`。
4. **IPC 与剪贴板边界**：渲染层只经 `window.api.*` 与主进程通信；读剪贴板统一 `await`，写剪贴板统一走 `window.api.clip.write`，不直接调 Node/Electron 原生 API。
5. **React 18 与 xterm 5 兼容**：不引入 React 19 / xterm 6 专有 API，保持与发布库依赖主版本一致；新样式挂 `useTokenFlag(panel)` 可回滚。
6. **跨库同步必跑守卫**：改完样式或从实验库同步后，必跑 `npm run check`、`npm run verify:i18n` 与 `node scripts/verify-cross-stack-compat.cjs`。
