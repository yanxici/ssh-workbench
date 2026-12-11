# 动效与样式收敛（v2.9.0 之后的一轮清理）

> 起点：仓库里 77 处 `duration-150` 字面值、11 条手写进度条、8 个各自维护色值的状态点、
> 3 种遮罩写法、12 档裸整数 z-index，以及 4 个在暗色主题下真实看得见的缺陷。
> 这一轮把它们收敛成 token + 单一组件出口，没有引入任何新依赖。

## 1. 做了什么

| 类别 | 内容 |
|---|---|
| 时长 token | `@theme static` 新增 `--transition-duration-fast/base/slow`（指向既有 `--duration-*`），使 `duration-fast` 成为可用工具类；全仓 77 处 `duration-150` 换成 `duration-fast` |
| 颜色 token | 新增 `--c-on-warning` / `--c-on-danger`（亮暗主题各一份）与 `--c-knob`；替换 3 处硬编码 `text-black` / `hover:text-white` / `bg-white` |
| 层级 token | `--z-panel/dock/modal/dialog/menu/peek/prompt/popover/toast/tip` 十档，跨组件层一律 `z-(--z-*)` |
| 遮罩 | 新增 `@utility scrim`（纯黑 55% + `animate-fade-in`），`.modal-overlay` 改为复用；命令面板与日志面板接入 |
| 圆角 | 浮层 `rounded-xl`(12px) 全部收敛到 `rounded-lg`(10px)，样式表里那条过期注释同步改写 |
| 进度条 | 新增 `lib/progress.ts`（`clampPercent` / `percentOf` / `withMinVisible`）与 `ui/ProgressBar.tsx`；11 处手写进度条全部迁移，宽度改用 `transform: scaleX()` |
| 状态点 | 新增 `ui/StatusDot.tsx`（`tone` + `pulse`）；8 处收敛，呼吸统一到 `animate-pulse-soft` |
| 退场动效 | 右键菜单新增 `.menu-exit`，与日志回放器一起接入既有的 `useExitTransition` |
| 回归 | `verify-motion.cjs` 从 60 条扩到 76 条；新增 `tests/renderer/motionStyle.test.ts`（11 条静态护栏）与 `tests/unit/progress.test.ts`（10 条） |

## 2. 修掉的 4 个真实缺陷

### 2.1 命令面板在暗色下整屏发白

`CommandCenter` 的遮罩原本写 `bg-ink/45`。`--c-ink` 在 `.dark` 里是 `255 255 255` ——
于是"蒙一层深色"变成了"蒙一层白色雾"，暗色主题下整个窗口被提亮。
遮罩语义必须与主题解耦：任何主题下遮罩都该是黑的。现在只走 `.scrim`（`bg-black/55`），
CSS 与组件两侧都不再出现 `bg-ink/*` 遮罩。

### 2.2 亮色与暗色下 warning / danger 的按钮文字都读不清

`--c-warning` 亮色是深棕 `180 83 9`、暗色是亮黄 `250 204 21`；`--c-danger` 亮色深红、暗色亮红。
写死 `text-black` 在亮色下是黑字压深棕（对比不足），写死 `text-white` 在暗色下是白字压亮黄。
现在由 `--c-on-warning` / `--c-on-danger` 按主题切换（实测对比 5.02:1 / 13.7:1、4.83:1 / 7.59:1），
`btn-danger` 也从 `text-white` 改成了 `text-on-danger`。

### 2.3 进度条每来一帧就重排整条轨道

11 条进度条原本都写 `transition-[width]`。宽度是布局属性，每次百分比变化都会让浏览器
重新计算该行盒模型 —— 传输大文件时这条动画是白烧的 CPU。现在填充走
`transform: scaleX(p/100)` + `origin-left`，只动合成层，轨道宽度一次都不变。

> 视觉铁律里"禁 transform 缩放动画"针对的是交互动效（按钮按下去缩到 0.97 那种会让人发晕）。
> 进度条是数据驱动的等比拉伸，不产生"被按压"的错觉，属于该条规则的例外，已在
> `docs/agents/conventions-and-pitfalls.md` 注明。

### 2.4 三处悬停放大违反视觉铁律

`hover:scale-110` 三处（颜色选择、分组图标按钮）属于被明令禁止的"悬停缩放"。
改成 `transition-colors duration-fast` + 描边变色，既保留可点击反馈，也不再让元素跳动。

顺带统一了两处不一致：命令面板遮罩顶部内距 9vh → 12vh（与 `.modal-overlay` 对齐），
`rounded-xl` 与 `--radius-lg` 的 2px 差异被消除。

## 3. 四条实测结论（都写进了代码注释）

### 3.1 Tailwind 4 的时长命名空间是 `--transition-duration-*`

`--duration-fast: 120ms` **不会**生成任何 utility。真正生效的是 `--transition-duration-fast`。
为了让 `verify-design-tokens.cjs`（读 `--duration-fast`）与 `@utility` 里的直接引用继续有效，
两者并存：`--transition-duration-fast: var(--duration-fast)`。
`--default-transition-duration` 保持 150ms 不动 —— 那是没写 `duration-*` 时的兜底。

### 3.2 `@utility` 里可以 `@apply` 另一个 `@utility`

`.modal-overlay` 直接 `@apply scrim` 能正确展开（`fixed inset-0 flex animate-fade-in bg-black/55 p-4`）。
这让"遮罩只有一个出口"不必靠复制七行类名来维持。

### 3.3 `bg-black/55` 的计算值是 `oklab(0 0 0 / 0.55)`，不是 `rgba()`

TW4 把它编译成 `color-mix(in srgb, #000 55%, transparent)`，Chromium 求值后
`getComputedStyle` 返回 `oklab(0 0 0 / 0.55)`。CDP 断言必须同时接受两种写法，
否则会在"明明改对了"的情况下假红。

### 3.4 `@theme static` 里的 `--z-*` 会输出到 `:root`

没有任何内置 z 命名空间，但自定义变量照常输出，`z-(--z-dock)` 实测解析成 `z-index: 35`。
所以层级可以完全走变量，不需要 `z-[35]` 这种任意值。

## 4. 为什么不给退出动效加 `motion-reduce:` 变体

`.motion-off` 是"减少动态效果"的唯一通道，由 `settingsStore.applyMotion` 同时折算
系统 `prefers-reduced-motion` 与设置开关，`verify-motion.cjs` 的 D 段断言
`hasOffClass === mediaReduce`。再叠一层 `motion-reduce:` 变体等于两套开关，
必然出现"设置里关了但系统偏好开着"时两处不一致。保持单一通道。

## 5. 门禁

| 命令 | 结果 |
|---|---|
| `npm run check` | 0 错误 |
| `node scripts/verify-motion.cjs` | 76/76（含 6 条 CDP 计算样式断言） |
| `node scripts/verify-theme-tokens.cjs` | 367 个文件，0 处令牌不规范 |
| `node scripts/verify-design-tokens.cjs` | 12/12 |
| `node scripts/verify-theme-tw4.cjs` | 6/6 |
| `npm run verify:i18n` | 0 行硬编码 |
| `node scripts/run-vitest.cjs run tests/renderer/motionStyle.test.ts` | 11/11 |
| `node scripts/run-vitest.cjs run tests/unit/progress.test.ts` | 10/10 |

新增断言都做过变异测试：把 `bg-ink/45` / `z-35` / `pt-[9vh]` / `rounded-xl` 改回去，
`verify-motion.cjs` 与 `motionStyle.test.ts` 分别报红，并直接打印违规行号。

## 6. 新增代码该怎么写

- 过渡时长一律 `duration-fast`（120ms）；确实需要更慢时用 `duration-base`，不要再写字面值。
- 遮罩一律 `.scrim`；不要 `bg-ink/*`，不要 `backdrop-blur`。
- 跨组件层用 `z-(--z-*)`；组件内部的 sticky 表头 / 拖拽手柄继续 `z-10` / `z-20`，它们不参与竞争。
- 进度条用 `<ProgressBar value={percentOf(done, total)} />`，不要再手写轨道与百分比。
- 状态点用 `<StatusDot tone="success" pulse />`，不要自己拼 `h-1.5 w-1.5 rounded-full`。
- 浮层圆角用 `rounded-lg`，不要再写 `rounded-xl`。
- 需要文字压在 `bg-warning` / `bg-danger` 上时用 `text-on-warning` / `text-on-danger`。
