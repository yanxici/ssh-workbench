<div align="center">
  <img src="build/icon.png" width="88" height="88" alt="Portix 图标">
  <h1>Portix</h1>
  <p><strong>现代、克制、零遥测的 SSH 与串口终端工作台</strong></p>
  <p><code>Electron 33</code> · <code>React 18</code> · <code>xterm.js 5</code> · <code>Tailwind CSS 3</code> · <code>Vite 5</code></p>
  <p><strong>简体中文</strong> · <a href="README.en.md">English</a></p>
  <p>
    <a href="https://github.com/yanxici/ssh-workbench/releases/latest"><img alt="Release" src="https://img.shields.io/github/v/release/yanxici/ssh-workbench?style=flat-square&color=34d399&label=release"></a>
    <img alt="平台" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D4?style=flat-square">
    <img alt="Electron 33" src="https://img.shields.io/badge/Electron-33-47848F?style=flat-square&logo=electron&logoColor=white">
    <img alt="许可证" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square">
  </p>
</div>

<p align="center">
  <img src="docs/ui/overview.png" alt="Portix 主界面：连接、终端与常用命令栏" width="960">
</p>

Portix 是一个面向嵌入式研发、现场运维与 SRE 的 Windows 桌面 SSH / 串口工作台。它把交互式终端、SFTP / ShellFS 文件树、串口刷机、内置 TFTP、端口转发和一键巡检收进同一个会话里，不依赖外部工具，也不发送遥测。

Portix v2.7.5 提供 NSIS 安装包、单文件便携版和解压即用 zip。密码与私钥口令由系统密钥加密；只有 NSIS 安装版支持应用内自动更新。

当前版本：**v2.7.6** · [更新日志](./CHANGELOG.md)

> [!NOTE]
> **品牌与仓库命名。** 自 v2.5.1 起，产品名统一为 **Portix**（窗口标题、图标与 `Portix.exe`）。为保证自动更新链路和历史数据兼容，安装包文件名、仓库标识与本地数据目录仍沿用 `ssh-workbench`。

<p align="center">
  <a href="#为什么是-portix">为什么是 Portix</a> ·
  <a href="#功能">功能</a> ·
  <a href="#场景演示">场景演示</a> ·
  <a href="#下载">下载</a> ·
  <a href="#最近更新">最近更新</a> ·
  <a href="#快捷键">快捷键</a> ·
  <a href="#从源码运行">从源码运行</a> ·
  <a href="#隐私与安全">隐私与安全</a> ·
  <a href="#已知限制">已知限制</a>
</p>

## 为什么是 Portix

- **一个窗口跑完现场流程。** SSH 终端、串口控制台、SFTP / ShellFS、ZMODEM / trzsz、端口转发、固件升级和诊断报告都在同一套会话界面里，不需要在 MobaXterm、串口助手、TFTP 工具和文件管理器之间来回切。
- **Rust 原生核心接管重活。** 新增 `portix-core` / `portix-napi` Node-API 模块并随安装包分发，用户无需本机 Rust 工具链；ZMODEM、Windows 串口热插拔、gzip 流式解压、ZIP 打包、目录遍历、日志索引与网段扫描都在 Rust 中执行，大文件传输、终端刷屏和批量文件操作更稳更快。
- **为 BusyBox 和“不听话”的老设备准备。** 没有 `sftp-server` 时自动降级到 POSIX Shell；串口可以在不断连的情况下切换波特率；U-Boot 倒计时连发用 250 ms 脉冲盖住 2 秒窗口；DTR 自动复位默认关闭，避免一插线就把板子重启。
- **零遥测，而且可验证。** 没有统计 SDK、没有崩溃上报、没有账号。`npm run verify:privacy` 会把“承诺”变成可执行断言；凭据只进系统密钥，错误日志也只留在本机。
- **信息密度高，但不吵。** 纯白 / 纯黑表面配翡翠绿强调，4 套主题各有明暗双版；终端与右侧命令栏都可拖拽调宽，2900+ 条连接仍能保持清晰，中英文界面可实时切换。

## 功能

| 模块 | 能力 |
| --- | --- |
| **连接与终端** | 分组、标签、颜色；密码 / 私钥（PEM、OpenSSH、PuTTY `.ppk`）/ SSH Agent / keyboard-interactive；ProxyJump、SOCKS5、HTTP CONNECT；多标签终端、搜索、自定义快捷键、ZMODEM 与 trzsz |
| **串口与刷机** | USB 转串口；波特率、数据位、校验、停止位、流控、换行与 UTF-8 / GBK / GB18030 编码；不断连切波特率、发送 BREAK、双格式录制；U-Boot 自动连发、内置 RFC 1350 TFTP、7628 预设 |
| **文件与传输** | SFTP 文件树、ShellFS 自动降级、终端 `cd` 跟随、远程编辑自动 `.bak`、双栏传输、文件夹上传、队列暂停 / 续传 / 取消、本地 / 远程 / 动态 SOCKS5 转发 |
| **Rust 原生核心** | `portix-core` / `portix-napi` Node-API 模块随包分发；ZMODEM、Windows 串口热插拔、gzip 流式解压、ZIP 打包、目录遍历、日志索引与网段扫描下沉到 Rust，无需用户安装 Rust 工具链 |
| **命令与效率** | 右侧常驻命令栏、`{{变量}}`、危险命令确认、分组拖拽、收藏与历史；`Ctrl+K` 命令中心支持中英同义模糊搜索、使用热度排序和全键盘操作 |
| **现场支持** | 31 项 BusyBox 友好巡检、Markdown / 单文件 HTML 报告、多设备批量执行、客户 / 设备档案、实时资源仪表盘、固件双端 SHA-256 校验、网段扫描 / ARP / mDNS、配置备份与行级 diff |
| **界面与语言** | 标题栏 + 活动栏 + 可调侧栏 + 命令栏；4 套高对比主题 × 明暗双版；快速启动页、Zen 专注模式；简体中文 / English 实时切换，渲染层硬编码中文基线为 0 |
| **安全与隐私** | 系统密钥库加密凭据；OpenSSH 兼容的 `SHA256:base64` 主机指纹校验与就地更新；零遥测、零崩溃上报，出站域名由脚本审计 |
| **下载与更新** | NSIS 安装包、便携 exe、免安装 zip；GitHub 与 Gitee 同源发布；安装版支持 Gitee / GitHub / 加速站多通道回退更新 |

## 场景演示

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/ui/demo-serial-tftp.gif" alt="串口倒计时连发抢 U-Boot 与内置 TFTP 刷机"><br><sub>U-Boot 倒计时连发 + 内置 TFTP + 不重连切波特率</sub></td>
    <td width="50%" align="center"><img src="docs/ui/demo-shellfs-editor.gif" alt="无 SFTP 的 BusyBox 设备自动降级与远程编辑"><br><sub>ShellFS 自动降级 + 跟随终端目录 + 远程 `.bak` 编辑</sub></td>
  </tr>
</table>

<p align="center">
  <img src="docs/ui/demo-cmd-diag.gif" alt="命令中心与 31 项巡检导出 HTML 报告" width="900"><br>
  <sub><code>Ctrl+K</code> 命令中心 + 31 项 BusyBox 巡检 + 单文件 HTML 报告</sub>
</p>

## 下载

[**下载最新版 v2.7.2 →**](https://github.com/yanxici/ssh-workbench/releases/latest)　·　[**Gitee 国内镜像 →**](https://gitee.com/w3554334905/ssh-workbench/releases)

正式发布只针对 Windows 10/11（x64）。三个包任选一个：

| 方式 | 文件 | 说明 |
| --- | --- | --- |
| 安装版（推荐） | `ssh-workbench-Setup-2.7.5.exe` | 可选安装目录与桌面快捷方式；支持应用内自动更新 |
| 便携版 | `ssh-workbench-2.7.5-portable.exe` | 单文件，不写注册表，适合 U 盘或跳板机 |
| 免安装 zip | `ssh-workbench-2.7.5-win.zip` | 解压后运行 `Portix.exe`，适合内网共享盘分发 |

国内优先使用 Gitee 同源镜像；Gitee 不可达时，可改用 GitHub 官方，或给完整 GitHub 下载地址加 `https://gh-proxy.com/` 前缀（第三方透传，可用性不由本项目保证）。应用内更新默认也走多通道：未配置代理时优先 Gitee，失败后回退 GitHub 与内置加速站；配置了更新代理则优先 GitHub 差量更新。

> [!WARNING]
> 发布包未做 Authenticode 签名，Windows SmartScreen 会显示“未知发布者”。首次运行请选择 **更多信息 → 仍要运行**。每个产物的 SHA-512 都记录在同版本 `latest.yml` 中；需要核对时，`Get-FileHash -Algorithm SHA512` 的输出要先从十六进制转成 Base64 再比对。

## 最近更新

### v2.7.6 · 2026-12-09

- **传大文件又恢复满速了**：修掉上一版里传几十 MB 大文件速度掉一半的回退，现在重新跑满带宽；空闲时的后台清理和刚开始的新传输撞在一起，也可能让传输卡住，这个隐患一并消掉了。
- **部分路由器 / 交换机刷固件不再报错**：有些老设备在协商块大小时会发出带小数、负数或者超出范围的数值，以前不同情况下算出的结果还会不一样，刷机就容易中途失败；现在统一了处理方式，这类设备也能顺利刷完。
- **文件树键盘操作和传文件的自动检测更靠谱**：加强了文件树键盘操作、大文件传输以及刷机参数边界这几块的自动检查，少一些误报，也少一些漏掉的问题。


### v2.7.5 · 2026-12-09

- **大日志与大目录浏览更顺滑**：几十上百 MB 的远程日志、几千上万项的远程目录不再卡顿；向上翻页保持当前阅读位置，实时追尾只拉新增内容，键盘方向键可顺畅上下移动并保持焦点。
- **后台刷屏、报错记录与文件传输更轻快**：后台标签页持续刷屏更省资源，超长报错不再拖慢界面，终端收发大文件保持响应，翻看大型中文（GBK / GB18030）日志跨页衔接更快更稳。
- **旧格式超大录屏回放防卡死**：超过 64MB 的旧格式会话日志会给出明确提示并建议改用新格式，常规旧日志改为分批载入，回放窗口不再长时间无响应。


### v2.7.4 · 2026-12-08

- **导入连接与常用命令新增「覆盖全部」模式**：除原有的合并去重 / 覆盖重复外，支持选择「覆盖全部」整体替换本机连接或常用命令，操作前展示受影响数量并要求二次确认；连接覆盖同步清理旧凭据并在写入失败时自动保留原有数据。
- **常用命令悬停预览增加 300 毫秒延迟**：鼠标划过右侧命令栏不再频闪浮层遮挡终端，停留在卡片上满 300 毫秒后才展开命令详情；移开、点击、拖拽、右键或切走窗口立刻收起，且终端持续刷日志时不再误关命令提示。

### v2.7.3 · 2026-12-06

- **大文件传输与保存更可靠**：编辑并保存大文件时改为分块写入，网络抖动能定位到具体位置并自动回滚，失败后会清理临时文件与备份，不再留下半截内容或垃圾副本；断电或异常退出后，本机配置的保存也更不容易损坏。
- **连接与窗口更安全**：应用自身页面之外的网页无法再调用内部文件、命令等能力，主窗口也不会被导航到外部站点；更新源只接受安全协议，避免被替换成来源不明的安装包。
- **终端与批量操作更流畅**：终端大量输出时界面开销更低，批量传输完成后目录只刷新一次；关闭刷机面板会立即停止等待探测，串口刷机时不再被多余探测打扰。
- **修复代理转发首包较大时被误拒绝**：通过代理动态转发时，连接建立后立即发送较大数据的客户端不再被误判为非法握手而断开。
- **英文界面默认分组恢复正常**：英文界面下新建命令或连接时，默认分组不再分裂成中英文两个组，分组过滤能正常显示内容。

### v2.7.2 · 2026-12-04

- **远程编辑器保留新输入**：在保存或重新加载期间继续打字，新改动会保留未保存提示。切到其他文件或重新打开同名文件后，之前的保存操作也不会误关当前标签。
- **中文日志与目录传输**：查看大型 GBK 日志时，跨页的汉字可以完整显示；下载空文件夹会在本地创建对应目录，快速切换本地目录也不会跳回上一处。

### v2.7.1 · 2026-12-04

- **修复终端自动换行后打字覆盖行首提示符**：修复建连、复用连接新开终端、分屏与断线重连期间窗口尺寸同步丢失的问题，深路径提示符跨行后继续输入不再跳回本行行首覆盖提示符。
- **修复右键文件夹上传同名目录时多包一层目录**：上传与远端目标目录同名的本地文件夹（如本地 `tmp` 传至 `/tmp`）时直接落入目标目录，不再重复生成 `/tmp/tmp`，不同名文件夹仍保留原目录名。

### v2.7.0 · 2026-12-04

- **多机工作区与终端日常效率全面升级**：新增欢迎页快速直连（支持 `user@host`、`host:port`、IPv6 与完整 `ssh` 命令）、标签切换器与中键关闭、连接色条联动、单格分屏临时最大化与同步输入单格静音、多机分屏工作区快照（保存 / 一键恢复 / 重命名 / 删除），以及状态栏地址复制、断线点击重连、不断连切串口波特率和后台任务胶囊。
- **文件浏览、远端编辑与超大日志查看更好用**：三处文件列表新增纯本地文件名过滤（按 `/` 聚焦、不发额外网络请求）；终端选中远端路径后右键可直接编辑、定位或下载；编辑器支持最多 5 个文件页签、重新加载、2 MB 内配置文件轻量着色、保存冲突三态确认（覆盖 / 重载 / 取消）及用本机默认程序打开；超过 32 MB 的超大日志自动进入只读窗口，支持末尾 1 MB 首屏、向上加载、跳转头尾与实时追踪。
- **串口监控与全链路操作反馈更稳更清晰**：串口引导栏新增本地毫秒时间戳开关与 `Kernel panic` / `Out of memory` / `Call Trace` 告警计数；补齐大文件打开、删除/改名/改权限、备份还原、日志导出与上传弹窗的即时加载状态与防误触保护，并修复大文件远端压缩读取误熔断与断线重连时间分割线显示。

### v2.6.1 · 2026-12-03

- **内嵌大文件编辑器体验升级并修复行号穿透**：修复发布版横向滚动时正文穿透行号栏与字体非等宽问题，修正选区遮挡，并补齐搜索结果高亮、同词高亮、自动换行、跳行与右键菜单。
- **连接分组自动记住展开与收起状态**：侧栏分组折叠偏好自动持久化，重启后保持上次状态，分组改名或删除时自动迁移清理。
- **大日志回放、ZMODEM 与 TFTP 全面提速**：新增 Rust 录像分页索引实现按需流式回放，ZMODEM 256 KB 分块缓冲提速 3–5 倍并加固多文件收尾竞态，TFTP 512 KB 预读缩短约一半耗时。

### v2.6.0 · 2026-12-03

- **全新的 Rust 原生核心**：新增 `portix-core` / `portix-napi` Node-API 模块并随安装包分发，用户无需本机 Rust 工具链；ZMODEM 协议处理、Windows 串口热插拔、gzip 流式解压、ZIP 打包、目录遍历、日志索引与网段扫描全部下沉到 Rust，大文件传输、终端刷屏与批量文件操作更稳更快。
- **全新内嵌式大文件编辑器**：双击远端文件不再弹出小窗口，而是直接在工作区作为页签打开，支持最高 32 MB 文本编辑并自动复用终端高亮配色；大日志先铺开首屏再后台压缩流式加载，搜索结果毫秒定位且不卡输入。
- **启动更快、空载内存更省**：优化冷启动链路并按需加载重模块，窗口弹出明显更快；串口插拔即时响应，批量文件统计与压缩打包速度显著提升。

### v2.5.7 · 2026-12-02

- **修复文件面板「跟随终端 cd」在常见用法下失效的问题**：补齐 Tab 自动补全、方向键翻历史、窗口焦点切换、`cd -`、别名/脚本切目录以及失败 `cd` 自动回正，无论常规 Linux 服务器还是精简嵌入式 shell 都能准确跟上。
- **不误拽侧栏并补齐多场景同步**：手动在侧栏逛其他目录时，终端执行 `ls` 等命令不再强行拉回；同步修复断线重连后目录归位、常用命令执行 `cd` 与分屏同步输入跟随。

### v2.5.6 · 2026-12-02

- **输出高亮规则支持导入导出**：可在设置页把规则保存为 JSON 文件分享给同事或换机迁移，导入时支持「追加合并（跳过重复）」和「覆盖当前规则」两种方式并即时生效。
- **修复删除按钮热区遮挡**：修正颜色选择器透明点击区向右溢出盖住删除图标的问题，现在点击删除按钮任意位置都能正常响应，相邻色块也不再误触。

[查看完整更新日志 →](./CHANGELOG.md)

## 快捷键

| 操作 | 默认快捷键 |
| --- | --- |
| 命令中心 | `Ctrl+K` |
| 新建连接 | `Ctrl+N` |
| 设置 | `Ctrl+,` |
| 显示 / 隐藏连接侧栏 | `Ctrl+B` |
| 显示 / 隐藏常用命令栏 | `Ctrl+Alt+B` |
| Zen 专注模式 | `Ctrl+Shift+Z` |
| 终端内搜索 | `Ctrl+F` |
| 关闭当前标签 | `Ctrl+Shift+W` |
| 分屏焦点移动 | `Ctrl+Alt+方向键` |

所有可配置动作都能在 **设置 → 快捷键** 中重新绑定，并带冲突检测。

## 从源码运行

需要 Node.js 18+ 与 npm。

```powershell
git clone https://github.com/yanxici/ssh-workbench.git
cd ssh-workbench
npm install --omit=optional
npm run dev
```

常用门禁：

| 命令 | 作用 |
| --- | --- |
| `npm run check` | 主进程 + 渲染层 typecheck 与 ESLint |
| `npm run test:docs` | README / CHANGELOG 与 `package.json` 版本同步 |
| `npm run test:ipc` | IPC 通道常量、注册点与错误包装完整性 |
| `npm run test:features` | 主机指纹、文件夹上传与 TFTP 回归 |
| `npm run verify:privacy` | 遥测依赖、`crashReporter` 与未登记出站主机 |
| `npm run test:verify` | 全部 `verify-*.cjs` 回归 |
| `npm run verify:prepackage` | 打包前的完整门禁 |
| `npm run build:win` | Windows 安装包、便携版与 zip；前置跑完整性标签检查 |

## 项目结构

| 路径 | 内容 |
| --- | --- |
| `src/main/` | Electron 主进程：SSH、串口、SFTP、TFTP、更新器与本地存储 |
| `src/preload/` | 类型安全的 `window.api` 桥，渲染层不直接碰 IPC 字符串 |
| `src/renderer/` | React 18 界面、xterm 5 终端、面板与 i18n 词典 |
| `src/shared/` | IPC 契约、共享类型与远端路径规则 |
| `native/` | Rust 原生核心：ZMODEM、串口热插拔、gzip、ZIP、目录遍历与日志索引（Node-API） |
| `scripts/` | 回归、文档同步、隐私审计、主题与打包检查 |
| `docs/` | 设计说明、UI 截图、阶段记录与发布检查清单 |

## 隐私与安全

- **零遥测。** 不引入统计 / 崩溃上报 SDK，源码里没有 `crashReporter`；`npm run verify:privacy` 会扫描依赖、源码和所有 http(s) 主机。
- **离开本机的只有必要连接。** 启动时读取一次 Gitee 或 GitHub 的更新清单；其余是你主动连接的 SSH / 串口主机。项目没有自己的遥测服务器。
- **凭据留在本机。** 密码与私钥口令通过 Electron `safeStorage` 交给系统密钥库；连接、历史、设置和传输记录存放在 `%APPDATA%\ssh-workbench\data\`。
- **主机指纹可更新。** 使用 OpenSSH 兼容的 `SHA256:base64` 指纹；设备换证书时可对比“旧 → 新”后就地确认，遗留 `SHA256:<hex>` 记录会自动迁移。
- **错误日志不上传。** 运行期异常只写入应用内错误日志，由你自行复制或导出；录制与诊断报告只写进你选择的保存目录。

## 已知限制

- 正式版目前只发布 Windows 10/11（x64）；macOS / Linux 构建脚本存在，但不在 Release 范围。
- 发布包未做代码签名，SmartScreen 会提示未知发布者。
- 应用内自动更新只支持 NSIS 安装版；portable 与 zip 需要手动覆盖升级。
- 串口会话只开放终端能力；指标、诊断、固件、批量、SFTP 和隧道等远程工具仅对 SSH 会话开放。
- 更新检查依赖 Gitee / GitHub 的 Release 元数据；完全离线的内网环境只能手动分发安装包。

## 文档

- [设计说明与路线](./DESIGN.md)
- [UI 截图与阶段记录](./docs/ui/README.md)
- [完整更新日志](./CHANGELOG.md)
- [发布检查清单](./docs/archive/RELEASE_CHECKLIST.md)

## 许可证

以 [MIT](./LICENSE) 许可证发布。

<p align="center"><sub>Portix —— 把 SSH、串口和现场排障收进一个窗口。</sub></p>
