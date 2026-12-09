# 发布库双仓对照、发版链路与原生核心

## 两个仓库对照

| | 发布库（本目录） | 实验库 |
| --- | --- | --- |
| GitHub | `yanxici/ssh-workbench` | `yanxici/ssh-workbench-upgrade-x` |
| Gitee | `w3554334905/ssh-workbench`（镜像） | — |
| 本地目录 | `D:\ssh-workbench` | `D:\ssh-workbench-upgrade-x` |
| 当前分支 | `main` | `main` |
| 版本 | v2.7.6 | v2.7.6（同步跟进） |
| Electron | **33.4.11**（Node 20 / Chromium 130 / ABI 130） | 45.3.1（Node 24 / Chromium 156 / ABI 150） |
| React | **18.3.1** | 19.3.1 |
| xterm | **5.5** | 6.0 |
| Tailwind | **3.4**（`tailwind.config.js`） | 4.3（CSS `@theme`，无 config 文件） |
| 构建 | **vite 5 / electron-vite 2 / builder 25** | vite 7 / electron-vite 5 / builder 26.8.1 |
| lucide-react | **0.469** | 1.72 |
| 发版 | tag 或 `workflow_dispatch` 触发 GitHub Release | 仅 `workflow_dispatch` |

两库共同祖先 `fe98c3f`（v2.0.0），此后各自演进。**不是简单的领先/落后关系，别用 fast-forward 思路合并。** 需要对照时用：

```powershell
git fetch https://github.com/yanxici/ssh-workbench-upgrade-x.git main
git diff FETCH_HEAD origin/main -- <path>
```

发布库比实验库多三个发布侧专属主进程文件：`src/main/updaterChannel.ts`、`src/main/ipc/support.ts`、`src/main/store/supportBundle.ts`。其余差异大量来自发布工具链、文档与各线验证脚本，不能按「少了几个文件」判断业务是否同步。

本目录额外保留的 `gitee` remote 只作为发布镜像；发版以 `origin` 和 tag 为准。

## 发版硬约束

`.github/workflows/release.yml` 由 `push tag v*` 或手动 `workflow_dispatch` 触发。发版链路有三个硬约束：

1. tag 与 `package.json` 的 `version` 必须一致，否则 CI 直接失败。
2. 打包目录固定为 `dist-release`，CI 从 `electron-builder.yml` 解析，不要改回 `dist-vNN`，也不要用实验库的 `dist-upgrade-x`。
3. Release 只上传 Setup / blockmap / `latest.yml`；zip 只作为排障 artifact。

发版前至少跑：

```powershell
npm run build:native
npm run test:docs
npm run verify:prepackage
```

## 文档同步与更新说明

- **文档同步**：改 version 要同步 `README.md` 的 `当前版本：**vX.Y.Z**`、`README.en.md` 的 `Current: **vX.Y.Z**`、`CHANGELOG.md` 的 `## [X.Y.Z] - YYYY-MM-DD`（正文 ≥ 200 字符）。两份 README 的「最近更新」第一条必须是新版本，追加到末尾不算数。
- **更新说明说人话**：`CHANGELOG.md` 里 `<!-- release-notes:start -->` 到 `<!-- release-notes:end -->` 之间的内容会直接展示在 GitHub / Gitee Release 页面和应用内更新弹窗里，面向普通用户而不是开发者。禁止堆砌文件名、变量/类型名、编译选项、代码术语或 AI 腔（如 `ipcContract.ts`、`noImplicitAny`、`FIFO`、`StrictMode`），只用直白中文写清楚「多了什么功能、变快/变稳了什么、修了什么使用痛点」；具体文件和工程实现细节全部放到下方的 `### Changed & Fixed` 段落。
- `CHANGELOG.md` 很大，按版本段读，别整文件灌进上下文。

## Rust 原生核心

v2.6.0 起两库共用 `native/`（`portix-core` / `portix-napi`，Node-API ABI 对 Electron 33/45 通用）。`npm install` 不编译它，`.node` 缺失或损坏时运行时会静默回退纯 JS —— 测试全绿不代表原生路径真的跑过。

```powershell
npm run build:native   # 需要 Rust stable；可用 CARGO 指定 cargo
npm run test:native    # 编译 verify 产物并跑原生/回退对照
```

打包/发版前必须先 `npm run build:native`，CI 已按这个顺序执行。

## 不要提交

`.gitignore` 已覆盖构建产物、日志、探针与临时目录。额外注意：
`scripts/set-charger-password.cjs`、`set-xcmd-passwords.cjs`、`switch-robot-to-password.cjs`、`import-xcmd.cjs`、`verify-xcmd-import.cjs`、`gen-rtu-commands.cjs` 等含公司设备信息 / 明文密码，只留本地；`.smoke-*/` 内含整份业务数据副本；`releases/` 是 ~80MB 安装包；仓库根的 `CON` 是 git 凭据助手留下的账号提示文件。都不入库。
