# 主线身份、发版链路与原生核心

## 单一主线

v2.8.0 起，Electron 45 技术栈实验线已合回本仓库，只保留一条主线：

| 项 | 现状 |
| --- | --- |
| GitHub | `yanxici/ssh-workbench` |
| Gitee | `w3554334905/ssh-workbench`（镜像，发版以 `origin` 与 tag 为准） |
| 本地目录 | `D:\ssh-workbench` |
| 当前分支 | `merge/electron-45-mainline`（合入后为 `main`） |
| 版本 | v2.8.0 |
| Electron | 45.3.1（Node 24 / Chromium 156 / ABI 150） |
| React / xterm | 19.3.1 / 6.0 |
| Tailwind | 4.3（CSS `@theme static`，仓库里没有 `tailwind.config.js`） |
| 构建 | vite 7 / electron-vite 5 / builder 26.8.1 |
| 打包目录 | `dist-release` |
| 发版 | tag `v*` 或 `workflow_dispatch` |

`gitee` remote 只作为发布镜像。`archive/electron-33` 是 v2.8.0 之前的冻结归档分支，只用于事故对照与老客户端行为取证，不在上面开发，也不往里回灌功能。

原实验库 `yanxici/ssh-workbench-upgrade-x` 已停止作为开发目标。历史上那套「两条线同名版本、靠目录名/远端 slug 分辨、跨库 `git diff` 对照」的做法已不适用，`npm run assert:line` 现在只校验本主线的 origin 与依赖主版本。

## 发版硬约束

`.github/workflows/release.yml` 由 `push tag v*` 或手动 `workflow_dispatch` 触发。发版链路有四个硬约束：

1. tag 与 `package.json` 的 `version` 必须一致，否则 CI 直接失败。
2. 打包目录固定为 `dist-release`，CI 从 `electron-builder.yml` 解析，不要改回 `dist-vNN`。
3. Release 只上传 Setup / blockmap / `latest.yml`；zip 只作为排障 artifact。
4. Release 正文必须来自 `scripts/extract-release-notes.cjs`（取自 CHANGELOG 的 `release-notes:start/end` 短摘要块）。旧 `scripts/release-notes.cjs` 已删除，别再调回去。

Gitee 同步不在 GitHub Runner 上跑（海外 Runner 传 80 MB+ 到 Gitee 极慢且常超时，还会留下无附件的空壳发行版），改为本机执行：

```powershell
pwsh -NoProfile -File scripts/sync-gitee-release.ps1 -Version <ver>
```

## 打包配置契约（改错就会重复安装或更新失效）

- `appId: com.sshworkbench.app`、`productName: Portix`、`publish.repo: ssh-workbench`、`copyright` 与 `directories.output: dist-release` 是自动更新与老客户端覆盖升级的契约，改任一项都会让用户装出第二份程序，或让 `latest.yml` 的下载地址恒 404。
- NSIS 用 `${name}-Setup-${version}.${ext}`、portable 用 `${name}-${version}-portable.${ext}`，`win.artifactName` 兜底 zip 的 `${name}-${version}-win.${ext}`。文件名里不能有空格：electron-builder 写 `latest.yml` 时把空格换成 `-`，GitHub 上传时换成 `.`，两边规则不同就必然 404。
- electron-builder 26 不再接受根级 `zip:` 段（schema 校验会直接失败，连安装包都打不出来），zip 命名一律走 `win.artifactName`。
- `build/app-update.yml` 是只打 dir/zip 时的更新元数据兜底，内容必须与 `publish` 段一致（`owner` / `repo: ssh-workbench` / `provider` / `releaseType`）。

发版前至少跑：

```powershell
npm run build:native
npm run test:docs
npm run test:unit
npm run verify:prepackage
```

## 文档同步与更新说明

- **文档同步**：改 version 要同步 `README.md` 的 `当前版本：**vX.Y.Z**`、`README.en.md` 的 `Current: **vX.Y.Z**`、`AGENTS.md` 的 `当前版本 **vX.Y.Z**`、`CHANGELOG.md` 的 `## [X.Y.Z] - YYYY-MM-DD`（正文 ≥ 200 字符）。两份 README 的「最近更新」第一条必须是新版本，追加到末尾不算数；顶部技术栈徽章的主版本也要和 `package.json` 对上（`npm run test:docs` 会一并判）。
- **更新说明说人话**：`CHANGELOG.md` 里 `<!-- release-notes:start -->` 到 `<!-- release-notes:end -->` 之间的内容会直接展示在 GitHub / Gitee Release 页面和应用内更新弹窗里，面向普通用户而不是开发者。禁止堆砌文件名、变量/类型名、编译选项、代码术语或 AI 腔（如 `ipcContract.ts`、`noImplicitAny`、`FIFO`、`StrictMode`），只用直白中文写清楚「多了什么功能、变快/变稳了什么、修了什么使用痛点」；具体文件和工程实现细节全部放到下方的 `### Changed & Fixed` 段落。短摘要还有 1600 字符上限，超了说明把实现细节搬上来了。
- `CHANGELOG.md` 很大，按版本段读，别整文件灌进上下文。

## Rust 原生核心

`native/`（`portix-core` / `portix-napi`）随包分发，Node-API 产物对当前 Electron 45 与 Node 24 都通用。`npm install` 不编译它，`.node` 缺失或损坏时运行时会静默回退纯 JS —— 测试全绿不代表原生路径真的跑过。

```powershell
npm run build:native   # 需要 Rust stable；可用 CARGO 指定 cargo
npm run test:native    # 编译 verify 产物并跑原生/回退对照
```

打包/发版前必须先 `npm run build:native`，CI 已按这个顺序执行。

## 不要提交

`.gitignore` 已覆盖构建产物、日志、探针与临时目录。额外注意：
`scripts/set-charger-password.cjs`、`set-xcmd-passwords.cjs`、`switch-robot-to-password.cjs`、`import-xcmd.cjs`、`verify-xcmd-import.cjs`、`gen-rtu-commands.cjs` 等含公司设备信息 / 明文密码，只留本地；`.smoke-*/` 内含整份业务数据副本；`releases/` 是 ~80MB 安装包；仓库根的 `CON` 是 git 凭据助手留下的账号提示文件。都不入库。
