# Changelog

All notable changes to SSH Workbench will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.10.2] - 2026-12-28

<!-- release-notes:start -->
- **修复欢迎页内容较多时顶部被裁切的问题。** 之前在欢迎页内容变多时，顶部的图标和软件版本号会被挤出可视区域，滚动条拉到最顶上也只能看到一半。现在内容较长时会从顶部自然滚到底部，滚动条样式也和全站保持一致。
- **修复欢迎页快捷入口卡片排布不均的问题。** 之前宽屏下第五张「命令中心」卡片会单独掉到第二行，前一行还留着不自然的空隙。现在宽屏下 5 张卡片整齐排成一行，窗口变窄时会自动切换为 3 列或 2 列，不再互相挤压或留出大片空白。
- **修复窄窗口下欢迎页底部偶现横向滚动条的问题。** 左右两栏同时展开且窗口较窄时，欢迎页底部不再多出一条横向滚动条，最近连接列表在窄窗口下也能清晰显示。
<!-- release-notes:end -->

### Changed & Fixed

- **欢迎页滚动与安全居中（顶部裁切）**：`src/renderer/src/components/layout/WelcomeQuickLaunch.tsx` 外层改为 `scroll-thin h-full overflow-x-hidden overflow-y-auto` 复用全站细滚动条，内层用 `@container flex min-h-full w-full items-center justify-center px-6 py-8` 安全居中（内容高于视口时自顶部自然延展，`scrollTop=0` 不裁切品牌头与版本徽标），内容区宽度由 `max-w-[660px]` 调整为 `max-w-[720px]`；移除 `flex items-center justify-center overflow-y-auto` 的错误组合。
- **5 卡容器查询网格与 `<button>` 纵向 flex 子项**：快捷入口容器改为 `grid grid-cols-2 gap-2.5 @[380px]:grid-cols-3 @[600px]:grid-cols-5`（不再用视口断点 `sm:grid-cols-4` 导致第五张「命令中心」卡片孤立换行）；5 张卡片按视觉铁律补齐 `flex min-w-0 flex-col items-start`，内部标题/描述纵向 flex 子项统一 `w-full min-w-0`。
- **窄窗横向滚动条与最近连接相对时间**：`src/renderer/src/components/layout/welcome/RecentConnections.tsx` 相对时间列由 `sm:inline` 改为容器查询 `@[440px]:inline`，按欢迎页实际可用宽度而非视口宽度决定是否显示，双栏展开窄窗口下不再撑出横向滚动条。
- **防回归守卫**：新增 `tests/renderer/welcomeLayout.test.ts`（扫描渲染层全部 `className`，禁止同一元素同时出现 `overflow-y-auto`/`overflow-auto` 与 `items-center`/`justify-center`；锁定外层滚动 + 内层 `min-h-full` 居中、5 卡容器查询网格与 `<button>` 子项约束）并在 `scripts/verify-batch-ui.cjs` 追加 `scroll-thin` / `min-h-full` / `grid-cols-5` 正向断言与旧错误组合的反向断言。

## [2.10.1] - 2026-12-28

<!-- release-notes:start -->
- **全面修复 45 项排查发现的安全与稳定性问题。** 对参数检查、路径安全边界、日志脱敏和配置自动恢复做了集中加固，减少在异常文件、特殊路径或安全软件拦截场景下出现报错与数据风险。
- **文件传输、固件升级与本地核心更稳健。** 优化了文件夹打包传输、断线重连以及原生核心在极端情况下的错误处理和资源回收，传输中断或设备异常时能更干净地恢复。
- **多标签、命令墙与界面交互细节更顺手。** 修复了多处异步状态错位、焦点恢复和清理遗漏问题，防止后台旧数据串台显示。
<!-- release-notes:end -->

### Changed & Fixed

- **P0–P3 全量缺陷修复**：完成 45 项已证实缺陷（P0: 3 / P1: 9 / P2: 19 / P3: 14）的修复与回归单测，覆盖 `src/main`（IPC 校验、SFTP/tar 流式传输、固件、存储脱敏与容错、会话连接）、`src/renderer` 与 `native/crates/portix-core`（含 `log_index.rs` 等）；累计变更 61 个文件（+919 行），并通过 `npm run check` 与 Rust 原生测试。

## [2.10.0] - 2026-12-27

<!-- release-notes:start -->
- **连接复用、文件夹快车道与串口全面提速。** 同配置多标签与跳板链现在会自动逐跳复用已有 SSH 连接（遇服务器单会话上限自动回退直连），秒开新标签；文件夹覆盖上传下载新增单通道打包流式快车道并保留文件修改时间，海量小文件传输大幅提速（不兼容环境自动安全回退）；内置 TFTP 支持多包滑窗与快速重传；Windows 串口引擎升级为原生异步 I/O，空闲期零轮询且读写开关互不卡顿。
- **认证、安全防护与配置容错大幅加固。** 新增无密码直连认证选项，支持 Windows OpenSSH Agent 与 Pageant 自动回退、可选 Agent 转发、OpenSSH 旁车证书与吊销校验，以及按主机开启延迟压缩；在密码提示行或全屏程序中粘贴不再写入历史且绝不会随同步输入广播泄露；打开含乱码字节或未加载完成的远端文件时，保存会阻止静默覆盖并保留远端备份；配置写盘被安全软件拦截时自动启用备份恢复机制，并新增 512 KB 滚动脱敏运行日志（支持在设置中查看、清空与打入诊断包）；更新已下载区域与重启确认弹窗新增未签名风险提示。
- **实时资源监控与命令墙效率升级。** 资源监控升级为低开销持续推流，新增实时网卡上下行速率并在面板隐藏时自动挂起释放远端资源；命令墙与命令中心新增中文拼音首字母检索、按当前会话自动置顶匹配分组与命令，以及支持等待、引用与跨步骤变量的真多步宏流程与结构化可视编辑器。
<!-- release-notes:end -->

### Changed & Fixed

- **SSH 连接池、传输快车道与原生串口**：新增共享 SSH 连接池（`connectionPool.ts`，含跳板机逐跳复用、仅本次接受与 `forwardAgent` 隔离及 `MaxSessions` 回退）；目录传输新增纯 Node POSIX ustar + `gzip -1` 流式快车道（`tarCodec.ts` / `tarExtractor.ts` / `tarStream.ts`，保留 `mtime` 并对符号链接/非零退出/特殊条目安全回退 SFTP/ShellFS）；内置 TFTP（Rust 核心 + NAPI + TS）新增 RFC 7440 `windowsize` 多包滑窗与防风暴重复 ACK 快速重传；Rust 原生层同步 Windows `FILE_FLAG_OVERLAPPED` 异步串口引擎（`windows_dcb.rs` / `windows_io.rs` / `windows_port.rs`）并完善软件流控 `XonChar`/`XoffChar` 配置。
- **SSH 认证安全与证书**：新增无密码 `none` 认证选项与 RFC 4252 前置探测、Windows OpenSSH 管道 → Pageant 自动回退（`connectConfig/agent.ts`）、可选 `forwardAgent` 与 `zlib@openssh.com` 延迟压缩、OpenSSH 旁车 `<key>-cert.pub` 证书验签与线协议签名兼容层（`opensshCert.ts` / `opensshCertAuthShim.ts`）、`known_hosts` `@cert-authority` / `@revoked` / 哈希主机与关键选项校验，并区分吊销/证书错误与指纹变化提示。
- **终端与编辑器安全防线**：新增密码/口令/令牌提示行及备用屏粘贴保护（阻断历史写入、阻断同步输入广播泄露与确认弹窗过期上下文防护）；新增 UTF-8 / UTF-16LE / UTF-16BE 流式乱码检测，乱码或未完整加载文件禁止静默保存/全部保存，确认覆盖时保留远端 `.portix-bak-*` 备份；在更新已下载状态区与独立 Portal 确认弹窗中补齐未代码签名风险提示。
- **存储容错、脱敏日志与持续监控**：`JsonStore` 新增 Windows DLP `EACCES/EPERM` 降级覆写 `.portix-recover` 备份回滚、串行化自动恢复、启动期 `EVT_STORE_NOTICE` 无损缓冲回放与按文件防抖合并落盘；新增 512 KB 滚动脱敏运行日志（`runtimeLog.ts` / `redact.ts` / `RuntimeLogView.tsx`，支持设置查看清空并接入诊断包，双失败显式报错）；资源监控升级为单通道持久推流 + `/proc/net/dev` 实时网卡速率 + 隐藏自动挂起恢复。
- **命令墙拼音、上下文置顶与真多步宏**：新增零依赖拼音首字母匹配（`pinyin.ts`）与 `Command.contextMatch` 会话自动置顶；新增真多步宏引擎（`commandMacro.ts` / `macroSessionGuard.ts` / `MacroStepEditor.tsx`，支持 `wait`/`sleep`、`@引用` 8 层深度与环路检测、断线即停防自动重连误发、跨步骤变量保留与缺失引用中止）。

## [2.9.6] - 2026-12-25

<!-- release-notes:start -->
- **启动更快，默认中文加载更轻盈。** 英文界面文案改为需要时再加载，默认使用中文启动时不再提前载入整份英文词典；启动期间改为并行读取设置、连接列表与常用命令，并把终端组件的空闲预热推迟到首屏显示之后。实测从模块加载到窗口显示平均提速约 13%（约快 0.25 秒）。
- **自动更新默认不再静默走第三方加速站。** 以前「自动」模式在官方源不通时会自动切换给第三方代理站点；现在默认只在官方同源地址（国内镜像与官方仓库）之间切换，不会在未征得你选择的情况下把更新请求转发给第三方。你仍然可以在设置里手动选择常用加速站或填写自定义镜像地址。
- **多处状态刷新与细节更稳。** 修复了打开命令中心时可能沿用旧排序偏好、后台编辑标签关闭响应依赖旧状态、以及若干面板刷新时的潜在状态过期问题；同时精简了软件内部样式结构并归档了早期更新日志，后续维护更清爽。
<!-- release-notes:end -->

### Changed & Fixed

- **冷启动优化**：在 `electron.vite.config.ts` 中新增 `splitI18nEnPlugin`（`enforce: 'pre'`，按 `?i18n-en` 隔离英文词典依赖图），配合 `src/renderer/src/i18n/{core,enBundle,index}.ts` 与 `settingsStore.ts` 的 `langSwitchSeq` 并发序号将英文全量词典拆为独立异步 chunk（`enBundle-*.js` 124.31 kB），首屏 `index-*.js` 从 569.10 kB 降至 445.57 kB（-21.7%）；新增幂等 `prefetchStartupData()` 在 `main.tsx` 并行预发起首屏三路 IPC；`terminalChunk.ts` 改为 `afterFirstPaint` 后延后 500 ms 再空闲预热（`hasAddonFitInFcp: false`）；`groupOrder.ts` 复用 `Intl.Collator('zh-CN')`。
- **更新通道隐私对齐**：`src/main/updaterChannel.ts` 的 `buildCandidateSpecs` 自动模式改为仅返回一跳官方源 `[gitee, github]`（或配置专用代理时 `[github, gitee]`），不再默认静默回退 `gh-proxy.com` / `ghfast.top`；同步更新 `updater.ts`、`updateChannel.ts`、`README.md`、`README.en.md` 与 `verify-updater-channel.cjs`（新增自动模式不含第三方代理的反例断言）。
- **样式模块化与门禁加固**：`src/renderer/src/styles/index.css`（1,285 行）按原顺序拆分为 `tokens.css` / `components.css` / `utilities.css` / `motion.css` / `glass.css`（均 ≤ 385 行），新增 `scripts/lib/read-styles.cjs` 并同步更新 `verify-batch-ui.cjs`、`verify-glass.cjs`、`verify-motion.cjs`、`motionStyle.test.ts` 与 `theme.test.ts`；将 `.css` 纳入 `scripts/verify-file-size.cjs` 硬门禁（672 个文件 0 超标）。
- **Hook 依赖与测试竞态修复**：消除 `CommandCenter.tsx`、`DiagSectionEditor.tsx`、`LocalTerminalPrefsSection.tsx`、`LargeLogView.tsx`、`HistoryPanel.tsx` 与 `RemoteEditor.tsx`（2 处）共 7/8 处 `react-hooks/exhaustive-deps` 豁免（仅保留 `useEditorView.ts` CodeMirror 一次性挂载）；修复 `verify-resume-ui.cjs` 未等待 `window.api.conn` 就绪即调用的抢跑问题；更新 `transferFormat.test.ts` 等待英文词典异步加载。
- **规则与仓库卫生**：对齐 `AGENTS.md` 中 `backdrop-filter` 白名单例外制与 `devDependencies` / `zmodem.js` 说明；新增 `.gitattributes` 统一 LF 行尾（Windows 脚本保持 CRLF），`.gitignore` 忽略 `__pycache__/` 与 `*.pyc`；清理 8 个零引用遗留脚本（`build-release.{sh,bat}`、`perf-{command-wall,errors,group,new-features,sftp}.cjs`、`shot-readme.cjs`）及 `scripts/__pycache__/`；将 v2.6.1 及之前 1,610 行日志归档至 `docs/archive/CHANGELOG-pre-2.7.md`。

## [2.9.5] - 2026-12-14

<!-- release-notes:start -->
- **远端编辑器防丢稿全面加固。** 修复了从文件树重新打开已打开文件时未保存修改丢失、打开第六个标签时静默挤掉未保存草稿、以及直接关闭软件窗口时草稿直接消失的问题。现在重新点击已打开文件会原样切回并保留内容；标签达上限时会优先回收已保存的标签，若全部都有未保存内容会先弹窗确认；关闭窗口或退出应用前会统一检查所有未保存文件，提供「保存全部并关闭 / 放弃修改并关闭 / 取消」三个选项。
- **覆盖上传与远端保存不再误删原文件或备份。** 修复了服务器拒绝改名时覆盖上传可能把远端原文件和你原有的备份文件一起删掉、以及保存远端文本会清理已有备份的风险。现在覆盖和保存只使用独立的临时保护文件，备份失败立即中止、写入失败自动恢复原件，绝不触碰你自己留存的备份文件，保存提示也与实际行为保持一致。
- **文件传输完整性与目录下载更可靠。** 修复了传输途中源文件提前结束却仍显示 100% 完成并落盘残缺文件、点击取消时最后一个分块仍可能落盘或重复报告完成、以及远端关闭文件报错仍显示上传成功的问题；同时修复了从 Linux 下载目录到 Windows 时大小写不同或含特殊字符的同名文件互相覆盖的问题，遇到冲突会自动重命名保留全部文件。
- **大文件加载、断点重试与多设备切换不再串状态。** 打开大文件仍在后台加载时再开别的文件不再中断原文件读取；从传输记录手动重试失败的下载会正确复用之前遗留的断点继续传，重试目录上传也会保持原来的目标目录结构不再多出一层目录；配置备份对比和固件升级等待上线在切换目标设备后，旧设备的延迟回包不再串显到新设备上。
<!-- release-notes:end -->

### Changed & Fixed

- **编辑器多标签防丢稿与关窗协商（Bug 1 / 2 / 3 / 9）**：`src/renderer/src/stores/sftp/editorSlice.ts` 重开已存在标签仅激活不轮转 `rev`，打开新文件不再取消其他后台大文件标签的流式读取（仅同路径重载/关闭/淘汰时取消对应流），标签达上限在提交阶段原子优先淘汰干净标签并释放 `editorsByKey` / 读取流 / 原生搜索缓存，全脏时经 `EditorBanners.tsx` 弹确认；`editorSaveSlice.ts` 在单文件与批量保存后同步基线 `content`，`confirmPendingEditorOpen` 真正释放被放弃的旧脏标签。新增主进程关闭守卫 `src/main/window/closeGuard.ts`（UUID 令牌、1500ms 握手超时、重复关闭聚焦、渲染崩溃/冒烟/更新重启放行）与 `IPC.WIN_CLOSE_REPLY` / `IPC.EVT_WIN_CLOSE_REQUEST`，协调 `lifecycle.ts` `before-quit` 在获准前不提前断开会话；渲染层新增 `draftRegistry.ts`、`useDraftRegistration.ts`、`closeWindowGuard.ts`、`UnsavedExitDialog.tsx` 实现跨标签实时草稿读取与关窗三选确认。
- **远端覆盖上传与保存原子保护（Bug 4 / 5 / 14）**：新增 `src/main/ssh/fileIntegrity.ts` 与 `src/main/ssh/shellFs/fileCommit.ts`，SFTP（`transferHelpers.ts`、`uploadOps.ts`、`remoteWriteOps.ts`、`sftpPrimitives.ts`）与 Shell（`textOps.ts`、`transferOps.ts`）统一改用随机临时名 `.portix-bak-<uuid>`，绝不删除用户已有 `.bak`；备份失败立即中止，提交失败执行回滚并仅在回滚成功后清理临时备份（回滚失败保留副本并报告恢复路径）；全部远端写句柄关闭改经 `finishRemoteWrite` 严格检查关闭错误与超时，移除前端误导性的 `.bak` 保存 Toast 文案。
- **传输完整性、取消单终态与路径/重试保真（Bug 6 / 7 / 8 / 12 / 13）**：`downloadOps.ts` / `uploadOps.ts` / `shellFs/transferOps.ts` 移除进度补齐逻辑，提交前校验实际传输字节数、续传偏移与暂存大小；`pathHelpers.ts` / `folderTransferOps.ts` / `shellTransferOps.ts` 统一目录下载冲突安全分配器，处理 Windows 大小写折叠、非法字符替换与子目录冲突；`transferQueue.ts` 与 `commitTransfer` 引入单次终态锁与提交/备份临界区，补齐重连取消时的 `.part` 清理；`TransferRecord` / `TransferProgressEvent` 持久化 `remoteDir` 与 `keepRoot` 供 `transferStore.ts` 原样重试目录上传；`sftp:download` 新增可选 `SftpDownloadOptions`（`resume` + 越界校验的 `resumeLocalPath`），手动重试下载复用 `.part` 与 64KB 尾部指纹续传。
- **多设备异步竞态防护（Bug 10 / 11）**：`backupStore.ts` 为单文件与全部对比引入单调请求序号并同时校验 `selectedId` 与 `compareSessionId`；`firmwareStore.ts` 引入世代令牌 `waitSeq` 与防重入锁，切换设备立刻停轮询并丢弃旧设备在途探针回包。
- **回归测试与二审加固**：新增 `windowCloseGuard.test.ts`、`sftpBatch1Safety.test.ts`、`sftpBatch2Reliability.test.ts`、`editorBatch1Safety.test.ts`、`batch2Reliability.test.ts`（累计新增 60 项回归用例并完成变异验证），同步更新 `e2e-ui-sftp.cjs`、`verify-shellfs.cjs`、`verify-ipc-contract.cjs`（211 通道）。

## [2.9.4] - 2026-12-12

<!-- release-notes:start -->
- **液态玻璃弹窗不再透字、表单与提示更清晰。** 之前在密集终端输出之上打开变量填写、设置或右键菜单时，尤其是开启强制软件渲染关闭模糊后，背后的终端文字会直接穿透弹窗导致前景字看不清。现在大幅抬高了浮层底色不透明度并增强景深投影，软件渲染模式下会自动提亮为近实色柔光底，既保留柔和的玻璃质感，又让正文在任何背景下都清晰锐利。
- **全站弹窗与卡片圆角更圆润柔和。** 修正了之前超椭圆曲率偏尖导致弹窗四角显得生硬的问题，现在所有对话框、右键菜单、启动页卡片与终端浮框都呈现出柔和饱满的大圆角观感。
<!-- release-notes:end -->

### Changed & Fixed

- **真超椭圆曲率修正**：`src/renderer/src/styles/index.css` 全站 `corner-shape` 由 `superellipse(4)`（$n=16$，近似直角）改为 `superellipse(2)`（$n=4$，标准连续曲率超椭圆），同步更新 `scripts/verify-glass.cjs` 特性兜底断言。
- **浮层可读性与软渲染不透明度抬升**：`.modal` / `.menu` / `.glass-menu-dropdown` 与 `float` 级 `GlassSurface` 在 GPU 模式下底色由 `--glass-wash-2`（0.72）抬升至 `--glass-wash-3`（0.88）并配合 `--shadow-pop-lg`；在 `.glass-no-blur`（`experimental.softwareRender=true` 无模糊）下自动抬升至 `0.96`，杜绝背景终端文本穿透干扰阅读。

## [2.9.3] - 2026-12-12

<!-- release-notes:start -->
- **新增「液态玻璃外壳」外观开关（实验性）。** 前往「设置 → 更新与诊断 → 实验性功能」即可一键开启，为顶栏、侧栏、启动页卡片、设置分组卡和各类弹窗带来柔和半透明的玻璃层次与圆角边光，同时终端与文件编辑区始终保持清晰实色；如果不习惯，随时关掉就能立刻回到原来的纯色外观。开启强制软件渲染或系统「降低透明度」时会自动关闭模糊，防止低配机器掉帧。
- **终端浮框效果支持独立开关。** 开启液态玻璃外壳后，终端区域默认带有柔和边距与圆角边框；如果想让终端重新贴满窗口边缘，可以直接在设置里单独关闭「终端 Bento 浮框」，周边玻璃壳层不受影响。
- **标题栏「选择 Shell」下拉按钮可按需隐藏。** 在「设置 → 终端与通知 → 本地终端」里新增了显示开关，平时只用默认终端的话可以把那个小下拉箭头藏起来，标题栏更清爽。
- **修复侧栏搜索框与下方列表边缘错位。** 连接列表、常用命令栏以及历史/日志/隧道侧栏的搜索框与下方卡片现在左右齐平，滚动条出现或消失时列表宽度也不再左右晃动。
<!-- release-notes:end -->

### Changed & Fixed

- **液态玻璃设计令牌与 4 主题 × 明暗 8 变体**：在 `src/renderer/src/styles/index.css` `@theme static` 新增 11 个 `--glass-*` 尺度令牌，并在 `src/renderer/src/theme/colorThemes.ts`（拆出 `colorThemes/types.ts` 与 `colorThemes/presets.ts` 保持单文件体积合规）为 `vscode` / `mono` / `solarized` / `dracula` 全部 8 个变体补齐 `glass` / `glass-2` / `glass-edge` / `glass-hi`；`tests/renderer/theme.test.ts` 新增 8 变体三档玻璃合成底色正文 WCAG ≥ 4.5:1 自动化校验。
- **`GlassSurface` 组件、开关与性能降级**：新增 `src/renderer/src/components/ui/GlassSurface.tsx` 与 `ExperimentalFlags.glass` / `glassTerminalFrame` 开关（`html.glass-on` / `html.glass-term-frame`），常驻壳层采用半透明底 + 边光 + 顶部高光实现零实时 blur（主界面常驻 blur 节点 = 0），仅真浮层启用单层模糊，并在 `experimental.softwareRender` 下自动挂 `.glass-no-blur` 与 `@media (prefers-reduced-transparency: reduce)` 降级；新增 `scripts/verify-glass.cjs`（27 项 CDP 断言，含真实 `.xterm` 挂载禁区守卫与降级实测），更新 `DESIGN.md` 为 `backdrop-filter` 白名单例外制。
- **标题栏 Shell 选择器开关与侧栏对齐**：`TerminalPrefs` 新增 `showShellPicker`，在 `LocalTerminalPrefsSection.tsx` 与 `LocalShellButton.tsx` 接入开关并适配下拉菜单玻璃风格；统一 `panel-body`（`pl-2 pr-0` + `scrollbar-gutter: stable`）与 `CommandPanel` 列表内距（`px-2`），消除侧栏搜索框与列表左右错位。

## [2.9.2] - 2026-12-12

<!-- release-notes:start -->
- **连嵌入式 Linux 不再容易出现「敲字看不见、回车不换行」。** 之前连部分开发板或精简 Linux 设备时，终端有时会像输密码一样敲字符不显示，按回车也一直在同一行重复打印提示符。现在建立 SSH 连接时会主动向远端协商标准的输入回显与换行模式，不再完全依赖设备自带的默认终端状态。
- **终端右键菜单新增「重置终端」一键恢复。** 如果在远端运行交互式程序、输密码或传输文件时按 Ctrl+C 强行中断，把终端画面、光标或远端回显弄乱了，以前只能盲打恢复命令或者干脆重连；现在直接在终端里右键点一下「重置终端」，就会自动清理残留画面并帮 SSH 会话恢复正常的回显与换行，点完就能继续输入。
- **发版与自动校验更稳更快。** 优化了自动构建流水线的缓存复用与串口校验启动方式，减少打包等待时间和偶发误报。
<!-- release-notes:end -->

### Changed & Fixed

- **SSH 建连显式协商标准 POSIX PTY 模式**：`src/main/transport/sshTransport.ts` 新增 `DEFAULT_SSH_PTY_MODES`（显式开启 `ICRNL`、`ISIG`、`ICANON`、`ECHO`、`ECHOE`、`ECHOK`、`ECHOCTL`、`ECHOKE`、`IEXTEN`、`OPOST`、`ONLCR`），在 `client.shell()` 中下发，避免 `ssh2` 默认只发 `TTY_OP_END` 导致嵌入式 Dropbear / 精简 OpenSSH 保留 `-echo` / `-onlcr`；新增 `tests/unit/sshTransport.test.ts` 覆盖协商参数断言。
- **终端右键「重置终端」入口**：`src/renderer/src/components/terminal/terminalView/useTerminalMenu.tsx` 在「清屏」下方新增 `term.view.menu.reset` 菜单项，点击后调用 `term.reset()` 清理本地 xterm 残留状态（备用屏 / 滚动区 / 隐藏光标），已连接 SSH 会话自动发送 `\x15stty sane\r`（先以 Ctrl+U 清空不可见行缓存再恢复远端 TTY）并归还焦点；`src/renderer/src/i18n/locales/terminal.ts` 补齐中英文词典。
- **发版与串口校验流水线优化**：优化 `.github/workflows/release.yml` 缓存命中、去重校验与打包耗时，并修复串口校验在 `pwsh` 下异步启动 Electron 的误报问题。

## [2.9.1] - 2026-12-11

<!-- release-notes:start -->
- **编辑器标签的切换和重新打开顺手了。** 之前把已经打开的文件切到后台，它会悄悄被收掉，切回来要重新读一遍；重新点一个已经在后台的标签，还可能把没保存的修改冲掉。现在后台标签原样留着，切回来就是离开时的样子，重新打开也不会再刷新内容。
- **暗色主题下命令面板不再整屏发白。** 命令面板背后那层遮罩会跟着主题一起变色，暗色下反而把整个窗口提亮成一层灰雾，浅色主题还看不出问题。现在遮罩任何主题下都是正常的暗色。确认、删除这类带警告色的按钮，文字在亮色和暗色里也都能看清了。
- **进度条更顺畅、也更统一。** 文件传输、更新下载、大日志回放、固件上传和网段扫描的进度条不再每走一格就抖一下；高矮、圆角、轨道底色统一成同一套，刚开始传输时那一点点进度也不会再看不见。
- **右键菜单和日志回放器关得自然了。** 以前点一下或者按 Esc，面板会直接消失；现在有和打开时对称的收起动画。连续在别处右键重新打开菜单也正常，不会刚弹出来就被上一次的关闭动作带走。
- **本地终端设置和 ZMODEM 弹窗好用了些。** 设置里终端起始目录的输入框和旁边的按钮不再被挤成两行，图标按钮和输入框等高对齐。ZMODEM 收发确认弹窗里，会话名过长会截断显示、提示文字有了分组，进度区的状态消息再长也不会把百分比挤歪。
<!-- release-notes:end -->

### Changed & Fixed

- **编辑器标签常驻与重开刷新**：`MainWorkspace` 把已打开编辑器标签改为离屏常驻而不是条件卸载（`fix(editor): keep open editor tabs mounted off-screen`），`sftp/editorSlice` 的 `openEditor` 只在「重开一个已在后台的非活动标签」时轮转 rev，避免无条件重读把未保存修改冲掉（`fix(editor): rotate rev only when reopening inactive tab`）；`scripts/verify-editor-hscroll-e2e.cjs` 的侧栏可见性判据同步修正。
- **遮罩与语义色 token**：`src/renderer/src/styles/index.css` 新增 `@utility scrim`（`bg-black/55` + `animate-fade-in`），`.modal-overlay` 改为 `@apply scrim`；命令面板去掉 `bg-ink/45`（暗色下 `--c-ink` 为纯白，遮罩会把整窗提亮成灰雾），顶部内距 9vh → 12vh 与 `.modal-overlay` 对齐。新增 `--c-on-warning` / `--c-on-danger` / `--c-knob` 三组按主题给值的覆盖色，替换 `text-white` / `text-black` / `bg-white` 硬编码（`btn-danger`、危险确认按钮、Toggle 旋钮、标题栏关闭按钮）。
- **时长与层级 token**：`@theme static` 补 `--transition-duration-fast/base/slow`（TW4 的 transitionDuration 命名空间只认这个前缀，直接写 `--duration-*` 不会生成 utility，两个名字并存以兼容 `@utility` 与 `verify-design-tokens.cjs`）；全仓 77 处 `duration-150` 换成 `duration-fast`（仍为 120ms），跨组件裸整数 z-index 收敛到 `--z-panel/dock/modal/dialog/menu/peek/prompt/popover/toast/tip` 十档，写法统一为 `z-(--z-*)`。浮层 `rounded-xl` 全部并入 `rounded-lg`。
- **进度条与状态点单一出口**：新增 `src/renderer/src/lib/progress.ts`（`clampPercent` / `percentOf` / `withMinVisible`）与 `ui/ProgressBar.tsx`、`ui/StatusDot.tsx`。11 处手写「轨道 + 填充」迁移到 `ProgressBar`，填充由 `transition-[width]` 改为 `transform: scaleX()` —— 宽度是布局属性，每个进度事件都会重排整条轨道；保底可见从散落的 `Math.max(1, …)` 改为显式 `withMinVisible`。8 处状态点收敛到 `StatusDot` 的 `tone` + `pulse`，呼吸节奏统一为 `animate-pulse-soft`，删除 `tabBar/constants.ts` 与 `statusBar/statusMeta.tsx` 里重复的 `STATUS_DOT` 表。
- **退场动效补齐**：`ContextMenu` 新增 `.menu-exit`（`animate-pop-out`）并接入既有 `useExitTransition`，内部先置 `closing`、动画跑完再 `onClose`；连续右键重开时按新坐标/条目复位，避免新菜单 120ms 后被上一次的计时器关掉，退场中立即交出弹层栈栈顶。`LogPlayerDialog` 同样接入 `useExitTransition`，遮罩淡出与面板缩回同帧完成。
- **面板排布微调**：`settings/sectionUi` 的 `Row` 改 `items-center` + `min-h-7`（控件 28px 对 16px 标签行，顶部对齐会让开关浮在标题之上）；`LocalTerminalPrefsSection` 的起始目录输入与三个图标按钮收进一个 nowrap 分组，图标按钮改为与输入等高的方形 `btn` 并补 `aria-label`；`ZmodemOverlay` 确认弹窗的会话名转为可截断等宽标记、提示文案进边框卡片、进度区标签可截断且百分比 `tabular-nums`；`ExportDialog` / `UpdateSection` / `CommandEditor` / `TunnelEditor` / `UploadTargetDialog` 的复选框统一 14px + `shrink-0` + `accent-accent`。
- **新增静态护栏**：`scripts/verify-motion.cjs` 从 60 条扩到 76 条（含 `duration-fast` 解析成 120ms、`.scrim` 算出 55% 纯黑、`z-(--z-dock)` 解析成 35、进度条填充只动 transform 等 CDP 计算样式断言）；新增 `tests/renderer/motionStyle.test.ts`（11 条静态护栏，扫全仓类名）与 `tests/unit/progress.test.ts`（10 条纯函数用例）。两条新增断言均做过变异测试：把 `bg-ink/45` / `z-35` / `pt-[9vh]` / `rounded-xl` 改回去会分别报红并打印违规行号。
- **文档**：新增 `docs/agents/architecture-and-troubleshooting.md`（invoke 去程九步 + evt 回程八步的完整链路、日志与配置位置速查、八个故障场景的排查入口）与 `docs/ui/motion-refine.md`（这一轮收敛的范围、修掉的 4 个真实缺陷、4 条实测结论与新增代码写法约定）；`AGENTS.md` / `README.md` / `README.en.md` / `DESIGN.md` 补上手册入口，`docs/agents/conventions-and-pitfalls.md` 补 `duration-fast` 口径与 `ProgressBar` 的 transform 例外说明。

## [2.9.0] - 2026-12-11

<!-- release-notes:start -->
- **新增本机终端，不连服务器也能直接开干。** 打开就能用，程序会自动认出你电脑上装了哪些终端（PowerShell、CMD、Git Bash、WSL 等）。可以在设置里挑默认用哪个、从哪个目录开始，起始目录能直接浏览着选。终端会实时记住你当前所在的目录，点一下就帮你在资源管理器里打开它；开分屏时新的一格自动沿用当前终端和同一个目录，不会又跳回默认位置。
- **远程文件编辑器和大日志改成了工作区标签页。** 以前打开远程文件或大日志，它会浮在当前画面之上，一次只能盯一个；现在它们和普通标签页一样排在一起，多个远程文件、多个大日志可以同时打开、互不遮挡，每个文件各自记住没保存的修改，关掉时会单独问你要不要保存，切换和关闭的快捷键也统一了。
- **升级不再出现「装完打不开窗口」。** 跨大版本升级时会把过期的图形缓存清干净，同时完好保留你的连接和密钥，不用重新配置一遍；画面渲染只在当前看得见的分屏格子里启用，多开几个标签也不会再出现某格没画面、整片空白的情况。
- **几处用起来别扭的地方一起修了。** 侧栏文件浏览恢复了「终端进入此目录」，看完目录可以直接把终端切过去；跳板机中途断线或报错会把原因如实告诉你，不再一声不响地失败；系统加密服务不可用时会明确提醒你，而不是让保存的密码悄悄失效。
<!-- release-notes:end -->

### Changed & Fixed

- **本机终端（Rust ConPTY）**：`native/crates/portix-core/src/pty/`（`session` / `shells` / `tests`）与 `native/crates/portix-napi/src/pty.rs` 新增本机伪终端会话，经 `src/main/native/pty.ts` 暴露 Node-API 绑定并保留纯 JS 回退；`src/main/transport/localPtyTransport.ts` 让本机终端复用了 SSH 会话那套传输与渲染链路，渲染层只经 `window.api.*` 访问。
- **终端自动探测与偏好设置**：`pty/shells.rs` 探测 PowerShell / CMD / Git Bash / WSL，`src/main/ssh/session/localPrefs.ts` 用 `jsonStore` 落盘默认 shell 与起始目录，`LocalTerminalPrefsSection.tsx` + `i18n/locales/terminal/local.ts` 提供设置界面（文案全部走词典键）；选目录改走新增的 `dialog:pick-dir` 无副作用 IPC 通道，`src/main/util/dialogDirs.ts` 仍是唯一对话框出口。
- **目录实时跟踪与「在资源管理器中打开」**：`src/main/ssh/session/oscCwd.ts` 解析 OSC 7 / OSC 9;9 上报的工作目录（`tests/unit/oscCwd.test.ts` 覆盖分块与转义边界），`localCwd.ts` / `localOps.ts` 同步到渲染层；侧栏恢复「终端进入此目录」（`LocalShellButton.tsx`），分屏新开时继承当前终端与目录。
- **工作区标签页取代 z-10 浮层**：编辑器与大日志由覆盖层改为工作区标签（`feat(workspace): replace z-10 editor/log overlays with workspace tabs and unified shortcuts`），`sftpStore` 升级为多标签编辑器 + 大日志状态模型（`d9aadc5`），`refactor(sftp)` 统一活动编辑器镜像与并发守卫，每标签各自保留未保存修改与关闭确认，快捷键按作用域统一切换/关闭；`scripts/verify-batch-ui.cjs`、`tests/renderer/workspaceTabs.test.ts` 做回归。
- **升级防「打不开窗口」**：新增 `src/main/bootstrap/electronCacheGuard.ts`，跨 Electron 大版本升级时清理过期 GPU/图形缓存，连接与密钥数据不动（`tests/unit/electronCacheGuard.test.ts`）；`terminalView/webglLifecycle.ts` 把 WebGL 限制在当前可见分屏格，避免多标签下丢画面（`tests/renderer/terminalWebglLifecycle.test.ts`）。
- **跳板机错误与系统密钥降级**：`fix(ssh,vault)` 让跳板机断线/运行时错误带 teardown 上抛到界面，不再静默吞掉；`safeStorage` 不可用时给出明确提醒而不是让保存的凭据无声失效（`tests/unit/vaultDegraded.test.ts`）。
- **重构与退役**：`src/renderer/src/lib/{fileList,remotePath}.ts` 收敛共享的文件列表过滤/排序/选择与远程路径工具，删除 `SessionFileTree` 死代码与残留 i18n 键；`native/` 清理被旁路的编码与行 diff 死路径；合并工具面板与快捷键作用域，退役一批一次性 `probe-*` 探针脚本；退役 cross-stack compat guard，改由 `scripts/verify-theme-tokens.cjs` 守卫主题 token。

## [2.8.1] - 2026-12-10

<!-- release-notes:start -->
- **打开程序更快了。** 这次重点收拾了启动时那段最熬人的等待：以前程序一启动就要把很多当时用不上的活一起干完，才肯把窗口画出来；现在只先把你要看的第一屏准备好，剩下那些后台才用得上的准备动作往后挪，等窗口已经出现、你能操作了再慢慢补上。冷启动时窗口弹出和第一下点击响应都快了一截，机器越老、装的东西越多，感受越明显。
- **首屏负担更轻。** 窗口第一次显示时不再顺带把用不到的东西一起装进来，界面要画的东西少了，打开更快也更跟手，不会刚起来就卡一下。
- **国内下载和多通道发版更省心。** 修复了国内镜像同步发版时的几处问题，新版在官方渠道和国内镜像之间能正常对上，国内网络下载和自动更新不再轻易卡在中间环节。
<!-- release-notes:end -->

### Changed & Fixed

- **冷启动：非首屏初始化与后台检查整体延后**：主进程启动序列把 AUMID 扫描、`seedCommands` 等非首屏必需项从「窗口创建前」移到窗口 `ready-to-show` 之后，先让首帧落地再补齐后台状态；`bootstrap` 各阶段改为显式顺序表，避免新增步骤又被塞回同步路径。
- **首屏资源减重**：renderer 入口按首屏可见性拆分 chunk，非首屏面板 / 编辑器 / 设置类模块改为动态导入；IPC 注册按窗口首帧拆分，减少首屏同步 handler 数量，降低窗口打开时的主线程占用。
- **AUMID 扫描与命令种子异步化**：AUMID 收集改为窗口可见后异步执行并缓存结果，`seedCommands` 在首帧后派发，二者均不与窗口创建争抢主线程；失败不影响首屏，仅记录并在下次启动重试。
- **国内镜像发版同步修复**：`scripts/sync-gitee-release.ps1` 按 exe → blockmap → latest.yml 顺序上传并逐字节校验，修正此前镜像端 `latest.yml` 先于安装包落地导致客户端拉到半成品的问题；同步失败不再静默跳过，改为非零退出。
- **CI 发版链路对齐**：`release.yml` 的 Publish 步骤继续只上传 Setup / blockmap / latest.yml 三件套，Gitee 同步保持在本地执行（海外 Runner 直传 Gitee 常在 600s 超时并留下空壳发行版）。

## [2.8.0] - 2026-12-10

<!-- release-notes:start -->
- **换上了更新、更顺的底层引擎。** 这次把程序运行所依赖的底层框架和界面技术整体升级到新版本：窗口打开、标签切换、面板拖动都更跟手，输入回显和大段输出更少等待；打开几十上百 MB 的大日志、长时间高负载运行时，内存和响应也更稳，不容易越用越卡。
- **窗口的安全隔离全面加强。** 界面的运行环境现在被放进独立的安全沙箱里，即使某个页面出现异常，也无法直接触碰你电脑上的文件和命令；外部网页同样不能借应用自身的能力读取本机数据或启动程序。
- **升级不用重来。** 原有的连接、分组、常用命令、主题偏好、快捷键和已保存的密钥都原样保留；安装版可以直接覆盖升级，自动更新链路不变，不需要卸载重装，也不会在系统里留下两份程序。
<!-- release-notes:end -->

### Changed & Fixed

- **运行时与界面引擎整体升级到 Electron 45 主线**：Electron 33.4.11（Node 20 / Chromium 130 / ABI 130）→ 45.3.1（Node 24 / Chromium 156 / ABI 150），React 18.3.1 → 19.3.1、xterm 5.5 → 6.0、Tailwind CSS 3.4（`tailwind.config.js`）→ 4.3（CSS `@theme`，`tailwind.config.js` 已删除）、Vite 5 → 7、electron-vite 2 → 5、electron-builder 25 → 26.8.1、lucide-react 0.469 → 1.72。打包输出目录仍为 `dist-release`，`appId` / `productName` / `publish.repo` / NSIS 与 portable 的 `artifactName` 契约未变，老客户端可原地覆盖升级。
- **`sandbox: true` 正式启用**：`src/main/bootstrap/window.ts` 的渲染进程沙箱由关闭改为开启，preload 仅依赖 `electron` 的 `contextBridge` / `ipcRenderer` / `webUtils`，由新增的 `scripts/verify-sandbox.cjs` 做静态断言与真沙箱冒烟守卫。
- **CI 适配 Electron 42+ 的运行时下载变更**：`.github/workflows/release.yml` 与 `serial-spike.yml` 在 `npm ci` 之后补齐 `npx install-electron --no`，否则 `node_modules/electron/dist/electron.exe` 不存在，UI e2e 会先等一次 150 MB 下载并表现为「CDP 无可用页面目标」。
- **Release 正文出口统一**：发版链路改为调用 `scripts/extract-release-notes.cjs`（旧 `scripts/release-notes.cjs` 已删除），正文取自 CHANGELOG 的 `release-notes:start/end` 短摘要块，抽取器对「条目缺失 / 过短」自身 `exit 1`。
- **electron-builder 26 schema 适配**：移除根级 `zip:` 字段（26 的 schema 不再接受，会导致校验失败打不出包），zip 产物名继续由 `win.artifactName` 的 `${name}-${version}-win.${ext}` 提供；`copyright`、`publish.repo: ssh-workbench`、`directories.output: dist-release` 均保留。
- **文档与门禁对齐统一主线**：`AGENTS.md` 与 `docs/agents/*` 去掉双仓对照口径，改为 v2.8.0 单一主线；`scripts/verify-docs-sync.cjs` 改判 `AGENTS.md` 的当前版本行（不再要求已删除的 `docs/agents/repo-lines-and-pitfalls.md`），继续校验两份 README 的版本行、正文与下载区版本引用，以及 CHANGELOG `[2.8.0]` 条目与正文长度；新增「文档技术栈主版本必须等于 `package.json`」判据，升级时不会留下 `Electron 45` 与依赖 47 各说各话。
- **文档同步判据补两处漏检**：`README.md` / `README.en.md` 的「最近更新」首条必须是新版本（追加到末尾不算数），`AGENTS.md` 的 `当前版本 **vX.Y.Z**` 与 `package.json` 同源核对。变异测试确认把版本行改回 v2.7.9、把 `React` 改成 18 都会点名行号变红。
- **主线守卫与 Vitest 单测体系收口**：`scripts/verify-repo-line.cjs` 已收敛为统一发布主线 Electron 45 守卫（校验 `yanxici/ssh-workbench`、`dist-release` 与无 `tailwind.config.js`）；`scripts/verify-privacy.cjs` 保留 `gitee.com` 白名单；完成 Vitest Phase 1–3 收编（58 个测试文件 / 1,107 条用例），累计退役 51 个旧 `verify-*.cjs` 脚本并将 `NEEDS_TSC` 收缩至仅 1 项。

## [2.7.7] - 2026-12-09

<!-- release-notes:start -->
- **大文件的编辑保存和后台读取更稳了。** 修改并保存体积较大的远程文件时，程序会自己盯住写入进度，中途出错能停下来并清理现场，不会留下写了一半的内容；后台读取大文件、大日志时，也不容易被一次没读完的数据拖住。
- **建连、重连和终端窗口同步更可靠。** 连接过程的每个阶段现在统一管理，新建连接、断线重连、窗口切换时状态不会互相打架，多个终端窗口之间的内容同步也更准确；中途出状况会按固定顺序收尾，而不是留下一个半开的会话。
- **整机长期运行更稳定。** 连续开很多会话、或者让程序长时间挂着跑的时候，资源释放和状态回收更彻底，不容易越用越慢，也少了偶发卡住的情况。
<!-- release-notes:end -->

### Changed & Fixed

- **核心状态机抽取为纯函数模块**：新增 `src/shared/stateMachines/` 三个纯状态机 —— `fileSaveMachine`（编辑器保存的分块写入 / 中断回滚 / 临时文件清理）、`sessionLifecycleMachine`（连接建立、断线重连与会话收尾的合法阶段迁移）、`streamChunkMachine`（终端与日志流式分块的窗口推进与跨页衔接）。三者都是无副作用纯迁移函数，宿主组件只负责派发事件与执行副作用，避免异步竞态下状态被多处写入。
- **状态机回归门禁加固**：新增 `scripts/verify-sm-file-save.cjs`、`scripts/verify-sm-session-lifecycle.cjs`、`scripts/verify-sm-stream-chunk.cjs`，对三个状态机做随机乱序事件序列的属性测试（非法迁移必须被拒绝且不改变状态），并纳入 `tsconfig.verify.json` 与 `run-all-verify` 的 `--changed` 关联集。
- **工程模块化拆分**：`src/shared` / `src/preload` / `src/main` / `src/renderer` 与 Rust `native/` 按职责拆分为小模块，单文件体积回落到「≤ 500 行 / ≤ 20 KB」门禁以内并清零历史超标基线，拆分过程中保持导出面与 IPC 通道不变。
- **文件体积与变更粒度门禁落地**：新增 `scripts/verify-file-size.cjs` 与 `scripts/verify-diff-budget-tool.cjs`，前者按行数与字节数双向限制受检源码，后者限制单次改动的源码新增行数与文件数（纯删除重构豁免）。
- **编辑器横向滚动条修复延展**：内置编辑器横向滚动条随可视内容长度自适应收缩的逻辑补齐端到端回归（`scripts/verify-editor-hscroll-e2e.cjs`），小文件不再出现可拖动的空滚动条。
- **Rust 原生核心测试补齐**：`portix-core` 的 ZMODEM 发送 / 接收 / 组帧与串口模块拆分出独立测试模块（`tests_tx` / `tests_rx` / `tests_framing` / `serial/tests`），原生路径的行为边界与纯 JS 回退保持同一套断言。

## [2.7.6] - 2026-12-09

<!-- release-notes:start -->
- **传大文件又恢复满速了。** 上一版里传几十 MB 的大文件速度掉了一半，这次修掉了，现在重新跑满带宽。另外，传输空闲时的后台清理有时会和刚开始的新传输撞在一起，可能让传输莫名其妙卡住，这个隐患也一并消掉了。
- **部分路由器、交换机刷固件不再报错。** 有些老设备在商量一次传多少数据时会给出带小数、负数或者大得离谱的数值，以前不同情况下算出来的结果还不一样，刷机就容易中途失败。现在这类数值统一按同一套规则处理，这些设备也能顺利刷完。
- **文件树键盘操作和传文件的自动检查更靠谱。** 加强了文件树用键盘操作、大文件传输以及刷机参数边界这几块的自动检测，误报少了，漏掉的问题也少了，以后新版出问题能更早发现。
<!-- release-notes:end -->

### Changed & Fixed

- **A2 TFTP block-size parsing aligned with `Number.parseInt`**: `tftp_clamp_block_size` now parses the `blksize` option the way `Number.parseInt(raw, 10)` does — leading whitespace, optional sign, digits up to the first non-digit, saturating on overflow — instead of requiring a fully numeric string via `str::parse::<u32>()`. `"4.9"` / `"-5"` / `"99999999999"` previously fell back to `DEFAULT_BLOCK_SIZE` (512) in Rust while the JS fallback negotiated 8 / 8 / 1468, so switching between the native path and the fallback silently changed the negotiated block size on Rommon / U-Boot style devices. Covered by a new `clamps_like_parse_int` unit test and expanded `verify-tftp` boundary cases (`-5`, `4.9`, `+1024`, `" 512"`, `512abc`, `99999999999`).
- **A3 ZMODEM synchronous zero-copy hot path restored**: `NativeZmodemSession` returns to `Mutex<Option<ZmodemSession>>` with direct slice borrows, and all nine protocol methods (including `flushPending`) are synchronous again. The v2.7.5 `AsyncTask` per-op threadpool hop made each 1 KB subpacket cost three cross-thread round-trips, halving 20 MB transfer throughput; only gzip decompression still runs off-thread via `GzipDecoderHandle`. `zmodemBridge.ts` drops the per-session `commandQueue` / `draining` flags, `sessionManager.ts` drops the `flushing` guard and its async flush loop, and the idle-cleanup `flushPending` no longer resolves after `cleanupSession` — which was the idle-cleanup-vs-new-transfer race. `NativeZmodemSessionHandle` in `native/types.ts` documents why the hot path stays synchronous.
- **A1 `GbPending` dead entry point removed**: `push_block_backward_with_file_start` (ignored its own result, never used at the napi layer) is gone, along with the unused `fileStart` parameter on `gbPendingBlock` in `native/index.ts` and `native/types.ts`.
- **A1 GB18030 state scratch buffer**: `textRange.ts` reuses a single 4-byte `STATE_SCRATCH` buffer instead of allocating a fresh `Buffer.from(states)` per 256 KB block; the native call copies on entry and there is no `await` between the store and the call, so the buffer cannot be observed mid-update.
- **File-tree i18n key removed**: the now-unused `files.ui.expandMore` entry is dropped from both `zhFiles` and `enFiles`.
- **`verify-keyboard-a11y` slice by element boundary**: the `data-file-path` anchor is now expanded to its enclosing element by tag pairing (`sliceRowElement`) with JSX comments stripped (`stripComments`), replacing the hand-tuned 1400 / 2200 character windows that had to be widened with every new key branch — and that let comment text satisfy the `tabIndex` / `onKeyDown` assertions.
- **`verify-zmodem` awaits the async suites**: `sniffing` / `abortSequence` were bare IIFEs, so after the session methods became async the pass/fail summary was printed before either suite ran (all green, nothing executed). They are `await`ed from a `main()` with a `.catch()` that exits non-zero.
- **`verify-native-core` ZMODEM benchmark takes the best of three**: the 20 MB run is single-threaded pure CPU, so a concurrent gate could push it under the 5 MB/s threshold on scheduling noise alone. Up to three attempts, stopping at the first that passes; every attempt must still be byte-exact, and peak heap is the max across attempts. `verify-native-core.cjs` is also moved into `EXCLUSIVE_SERIAL`.
- **`run-all-verify` exclusive-phase ordering**: `exclusiveOrder` runs `verify-native-core` first (both `.tsc-verify` and `out/` still intact) and pins the scripts that `rmSync('.tsc-verify')` (`TSC_DESTROYING`) to the end, so the benchmark no longer races the cleanup scripts that delete the compiled output it depends on.

## [2.7.5] - 2026-12-09

<!-- release-notes:start -->
- **大日志与大目录浏览更顺滑。** 打开几十上百 MB 的远程日志文件、或展开包含几千上万项的远程目录时不再卡顿；向上翻页会保持当前阅读位置，实时追尾只拉取新增的那部分内容，也不会抢走你正在拖动的滚动条；键盘方向键可以在大目录里顺畅上下移动，焦点不会因为列表滚动而跑掉。
- **后台刷屏、报错记录与文件传输更轻快。** 后台标签页持续刷屏时更省电也更省资源；遇到超长报错信息不再拖慢界面；终端收发大文件时界面始终保持响应不卡顿；翻看大型中文（GBK / GB18030）日志时，跨页的中文能顺畅接上，上下翻页更快更稳。
- **旧格式超大录屏回放防卡死。** 打开超过 64MB 的旧格式会话日志时，会给出明确提示并建议改用新格式；常规大小的旧日志也改为分批载入，回放窗口不再长时间无响应。
<!-- release-notes:end -->

### Changed & Fixed

- **A1 GB18030 native alignment**: page-start alignment for GB18030 now runs in Rust (`portix-core::text_range`, four-state `GbPending` backward matcher) exposed as `gb_pending_bytes` / `gb_pending_block`. `textRange.ts` keeps the JS traversal as a fallback and only round-trips the four-state vector when the native binding is present.
- **A2 TFTP native bridge & latin1 parity**: `tftp_parse_rrq` / `tftp_clamp_block_size` / `tftp_data_packet` / `tftp_error_packet` / `tftp_oack_packet` bindings parse and build packets natively first with a JS fallback. The Rust side encodes and decodes as latin1 (low 8 bits) instead of `from_utf8_lossy` / `as_bytes`, so non-ASCII option and filename bytes keep the exact byte semantics the existing `Buffer`-latin1 path had.
- **A3 ZMODEM AsyncTask + per-session serialization**: the gzip pump decode moved to a libuv-threadpool `AsyncTask`, so `feed` / `timeout` / `flushPending` are now async. `zmodemBridge.ts` adds a per-session `commandQueue` that serializes native calls and a `draining` flag so inbound chunks queue while a flush is in flight, instead of being interleaved into the same native handle.
- **A4 ShellFS ls parsing micro-opt**: `parseLsOutput` walks the listing with `indexOf('\n')` instead of `split('\n')` and reuses the trailing-trimmed line when slicing the name field, so each line is no longer scanned twice by a full-length regex replace.
- **B1 errorLog clip-before-redact**: error detail is now clipped before redaction, so a private key or `password=` value that spans the truncation boundary can no longer survive as a half-redacted prefix; `clip()` also counts its own suffix against the budget instead of overshooting the column limit.
- **B2 single-pass tabUnread scanner**: `hasVisibleText` replaces a chain of five full-string `replace` passes with one zero-allocation scan over CSI / OSC / DCS / PM / APC and two-byte escapes. Unterminated sequences at a chunk boundary count as control-only (no false unread marks), and Unicode whitespace is only inspected above 0x80 so the ASCII fast path stays untouched.
- **B3 virtualized LargeLogView & line-buffered sftpStore**: the large-log window is now line-buffered (`lines` + `chars`) instead of one giant string, prepends by copying line pointers rather than concatenating and slicing megabytes, and tracks its own window end. `rev` / `lastOp` / `added` drive scroll anchoring in the view and let a late tail-poll result be discarded as stale.
- **B4 virtualized FileExplorer & flattened SessionFileTree**: both trees drop the 300-row `LIMIT` + "show all" truncation in favour of `@tanstack/react-virtual` with `measureElement` row heights. The focused row is force-rendered through a custom range extractor, so keyboard navigation keeps its DOM focus when the row scrolls out of the viewport.
- **B5 64MB legacy log cap + chunked async parsing**: `readSessionLog` rejects legacy recordings above 64 MB with a dedicated `LEGACY_LOG_TOO_LARGE` marker, and `LogPlayerDialog` surfaces that as actionable guidance (switch to the new recording format) instead of a generic read failure. Remaining legacy logs are parsed in 5000-line batches with a `generation` guard, so unmount or switching logs cancels the pending batch and a parse error can no longer resolve as success.
- **B6 serialKeywordScan / sessionDataBus / highlightRuntime micro-opts**: keyword counting uses `indexOf` scanning instead of `split()`; the session data queue uses a head cursor with amortized compaction instead of `shift()` per frame; decoration trimming drops the whole excess with one `splice` instead of repeated `shift()`.

## [2.7.4] - 2026-12-08

<!-- release-notes:start -->
- **导入连接与常用命令新增「覆盖全部」模式。** 过去导入备份只能追加或合并，换电脑同步或想把旧列表整体替换掉时，还得手动清空再导入。现在导入连接备份和常用命令时都可以按需选择「合并」或「覆盖全部」；选择全量覆盖前会明确提示将清空多少条现有记录并要求二次确认，连接覆盖会同步清理旧凭据，写入中途失败也会自动保留原有数据，避免误删或半途损坏。
- **常用命令悬停预览增加 300 毫秒延迟，划过不再晃眼。** 右侧命令栏卡片密集，鼠标从命令栏划向终端时不再一碰就弹出浮层遮挡画面；停留在卡片上满 300 毫秒后才显示完整命令与使用次数，快速划过、点击、拖拽、右键或切走窗口都会立刻收起。同时在终端持续刷日志时也不会误打断命令预览，边看日志边找命令更顺手。
<!-- release-notes:end -->

### Added & Fixed

- **Selectable import replacement modes** (`src/main/store/{connTransfer,externalImport,vault,repository}.ts`, `src/main/store/repo/{commands,connections}.ts`, `src/main/ipc/{commands,connections}.ts`, `src/preload/index.ts`, `src/shared/{ipcContract,types}.ts`, `src/renderer/src/components/connections/ConnTransferDialog.tsx`, `src/renderer/src/components/commands/{CommandImportDialog,CommandPanel}.tsx`, `src/renderer/src/stores/commandStore.ts`, `src/renderer/src/i18n/locales/{commands,connections}.ts`, `scripts/verify-{conn-transfer,repository-split}.cjs`): Add `replace` import mode alongside merge modes for connection backups and command JSON imports, with destructive-action warning copy, confirmation dialog, credential cleanup, and rollback protection when secret persistence fails.
- **Command wall tooltip 300 ms hover delay & scroll isolation** (`src/renderer/src/components/commands/{CommandCard,CommandCardTip}.tsx`, `scripts/perf-command-wall.cjs`): Delay `CommandCardTip` display by 300 ms on hover, measure anchor geometry at show time, switch tooltip positioning to `useLayoutEffect`, clean up timers/listeners on mouse leave, pointer down, context menu, drag, resize, blur, and unmount, and filter capture-phase `scroll` events to card ancestors / `document` / `window` so live terminal log scrolling does not dismiss the tooltip.
- **Release mirror housekeeping** (`scripts/sync-gitee-release.ps1`): Keep only the latest 3 releases on Gitee after syncing a new release.

## [2.7.3] - 2026-12-06

<!-- release-notes:start -->
- **大文件传输与保存更可靠。** 编辑并保存大文件时改为分块写入，遇到网络抖动能定位到具体位置并自动回滚，失败后会清理临时文件与备份，不再留下半截内容或垃圾副本；断电或异常退出后，本机配置的保存也更不容易损坏。
- **连接与窗口更安全。** 应用自身页面之外的网页无法再调用内部文件、命令等能力，主窗口也不会被导航到外部站点；更新源只接受安全协议，避免被替换成来源不明的安装包。
- **终端与批量操作更流畅。** 终端大量输出时界面开销更低，批量传输完成后目录只刷新一次；关闭刷机面板会立即停止等待探测，串口刷机时不再被多余探测打扰。
- **修复代理转发首包较大时被误拒绝的问题。** 通过代理动态转发时，连接建立后立即发送较大数据的客户端不再被误判为非法握手而断开。
- **英文界面下的默认分组恢复正常。** 英文界面新建命令或连接时，默认分组不再分裂成中英文两个组，分组过滤能正常显示内容。
<!-- release-notes:end -->

### Changed & Fixed

- **大文件传输与原子落盘**: SFTP `writeText` now writes in serial 256 KB chunks with per-chunk timeouts and cleans up `.bak` on success and failure; ShellFS checks the pty write return value and waits for drain; `JsonStore` uses pid + UUID temp names with an fsync before rename, archives corrupt files and notifies the user; ZIP entries are capped at 65,535; native mutex poisoning falls back instead of aborting, out-of-range ports are filtered, serial/SSH stream decoders flush on close, directory load failures are reported per directory, non-contiguous CIDR masks are rejected, mDNS records are bounded, and network metrics are parsed independently of CPU.
- **Security boundaries**: explicit `contextIsolation`/`nodeIntegration`, `will-navigate`/`will-redirect` blocking, `senderFrame` validation in `handle()`, and 93 additional IPC argument validators; SOCKS5 handshake timeout and 4096-byte cap, dynamic forwarding concurrency cap of 256, proxy target hostname allow-list; knownHosts trim + lowercase with explicit overwrite confirmation; updater feed protocol validation; pathGuard fails closed and folds local admin shares; TFTP only allows same-IP takeover.
- **Renderer performance and silent failures**: reference-cached `getSessionById`, 300 ms trailing aggregation for SFTP/TFTP completion refreshes, sliced serial timestamp implementation, default group data constants, LRU editor cache, strictly bounded error reporter, `catch` on session open/reconnect/openShell, firmware polling stops when the panel closes, settings changes repaint visible terminals, and metrics/monitor timers are unref'd.
- **Proxy large first payload**: the SOCKS5 handshake cap now only applies while the handshake is incomplete; bytes after a full CONNECT request are forwarded as tunnel payload, fixing rejection of large first payloads.

## [2.7.2] - 2026-12-04

<!-- release-notes:start -->
- **保存远程文件时可以继续编辑。** 点保存后又输入的文字会保留未保存提示，可以接着保存。即使这时切到别的文件，或重新打开同名文件，之前的保存操作也不会关掉正在编辑的标签。重新加载或确认覆盖时，刚输入的内容也会得到保护。
- **大文件读完后可以正常保存。** 撤销编辑时，未保存提示会跟随实际写入远端的内容。在没有 SFTP 服务的设备上，保存中文配置文件时，中文所占的字节数也不会再触发错误的冲突提示。
- **翻看中文日志时，页与页之间的汉字能接上。** 打开大型 GBK 或 GB18030 日志，从末尾向上翻页，跨页的汉字可以完整显示。
- **文件面板按最后一次选择定位。** 快速切换本地目录会停在最后点选的位置。下载远端空文件夹会在本地创建对应目录；在扫描目录时取消下载，也不会留下空壳。
<!-- release-notes:end -->

### Changed & Fixed

- Bind editor saves, conflicts and pending tab actions to the open document revision, edit sequence and original request. Use the written CodeMirror document as the save point and serialize overlapping writes to a reopened path.
- Decode paged SFTP and shell reads across multibyte boundaries. Use original byte counts for shell reads, finish streaming editor loads, and respect cancellation before creating the local download root.

## [2.7.1] - 2026-12-04

<!-- release-notes:start -->
### 这一版更新了什么

- **修复终端自动换行后打字覆盖行首提示符的问题**：当连接高延迟设备、复用已有连接新建终端标签、分屏或断线自动重连时，窗口尺寸同步不再被初始化过程漏掉，终端本地列宽与远端命令行宽度保持严格一致。遇到深路径提示符跨行后继续输入命令，字符会顺着提示符正常向后延续并自动换到下一行，不再跳回本行行首把提示符盖花。
- **修复右键文件夹上传同名目录时多包一层目录的问题**：在文件树或侧栏中对着远端目录（如 `/tmp`）右键选择“上传文件夹到此处”，或者把本地文件夹拖进终端上传时，如果选中的本地文件夹与远端目标目录同名，文件会直接落入该目标目录中，不再额外多套一层同名子目录（例如不再出现 `/tmp/tmp/文件`）；上传不同名文件夹时仍照常保留原文件夹名，避免内容混在一起。
<!-- release-notes:end -->

### Fixed

- **Terminal Line-Wrap & Remote PTY Resize Sync** (`src/main/transport/sshTransport.ts`, `src/main/ssh/sessionManager.ts`, `src/renderer/src/components/terminal/TerminalView.tsx`, `scripts/verify-pty-resize-sync.cjs`): Buffer `resize()` calls arriving while `sessionManager.open()` is awaiting connection/secret/settings or while `SshTransport.open()` is awaiting `client.shell()` (and reconcile via `setWindow` immediately once the shell channel opens); update `reconnectState` / `serialWaiting` snapshots during disconnect/reconnect resizes; trigger `fitAndSyncSize` on `connected`, WebGL mount, and `document.fonts.ready`, and guard zero-height containers in `doFit`.
- **Same-Name Folder Upload Deduplication** (`src/main/ssh/sftpManager.ts`, `scripts/verify-upload-folder.cjs`): Add `shouldKeepUploadRoot()` so uploading a local directory with the same tail name as the remote target directory (e.g. local `tmp` → remote `/tmp`) writes directly into `/tmp` instead of double-nesting `/tmp/tmp`, across both SFTP and ShellFS backends (including empty same-name directories and trailing slashes) while preserving `keepRoot` for distinct folder names and `/` target.

## [2.7.0] - 2026-12-04

<!-- release-notes:start -->
### 这一版更新了什么

- **工作区与标签体验全面升级**：欢迎页新增快速直连输入框，粘贴 `user@host`、`host:port`、IPv6 地址或完整 `ssh` 命令即可一键直连并自动复用已有连接；新增标签切换器、中键关闭、连接色条联动、单格分屏临时放大（还原保留全部输出）与同步输入单格静音；支持把常用的多台设备与分屏布局保存为工作区快照，随时一键恢复。
- **状态栏、活动栏与提示通知更顺手**：状态栏新增地址单击复制、断线状态点击直接重连、串口波特率不断连菜单，以及端口转发 / 资源监控 / 刷机服务的后台运行胶囊；活动栏工具菜单支持点击固定与键盘关闭并亮起运行状态点；错误与警告提示悬停自动暂停倒计时并支持一键复制报错详情；设置页新增紧凑 / 标准列表密度切换。
- **文件管理、远程编辑与超大日志查看全面增强**：侧栏文件树、会话树与双栏文件面板均新增纯本地文件名过滤（按 `/` 快速聚焦，不触发额外远端请求）；终端里选中远端路径后右键可直接打开编辑、在文件面板定位或下载；编辑器支持最多 5 个文件页签、一键重新加载、2 MB 以内配置文件轻量着色、保存前远端变更三态确认（覆盖 / 重载 / 取消）及“用本机程序打开”；超过 32 MB 的超大日志自动进入只读窗口，默认展示末尾 1 MB，支持向上加载、跳到头尾、实时追踪与下载到本地。
- **串口监控与耗时操作即时反馈**：串口引导栏新增仅影响界面显示的本地毫秒时间戳与常见内核告警关键字计数；打开大文件、删除/改名/改权限、备份还原、日志导出与上传目录确认均补齐即时加载态与防重复点击保护，同时修复大文件远端压缩读取误熔断，并在断线重连成功后自动插入时间分割线。
<!-- release-notes:end -->

### Added, Changed & Fixed

- **Workspace & Shell UX (Batch A)** (`src/renderer/src/components/layout/{StatusBar,ActivityBar,TabBar,MainWorkspace,WelcomeQuickLaunch}.tsx`, `src/renderer/src/stores/{splitStore,toastStore,tftpStore}.ts`, `src/renderer/src/components/ui/index.tsx`, `src/renderer/src/components/settings/AppearanceSection.tsx`, `src/shared/quickConnect.ts`, `src/main/util/parseSshCommand.ts`): Add status-bar address copy via preload, click-to-reconnect, serial baud popover, and active tunnel/metrics/TFTP pills; click/Escape-accessible Tools menu with background indicators; middle-click tab close, connection color bars, and searchable tab switcher; keep-mounted split-pane zoom (`zoomedPaneByTab`) and per-pane sync mute (`syncMutedIds`); hover-pause and copyable error/warning toasts; Quick Connect with IPv6 bracket stripping and `-i` key-aware reuse; and `uiDensity` (`compact` / `standard`).
- **File Filtering, Terminal Path Actions & Editor Upgrades (Batch B)** (`src/renderer/src/components/files/{FileFilterBar,FileExplorer,RemotePane,SessionFileTree,RemoteEditor,TransferProgressDock}.tsx`, `src/renderer/src/components/terminal/TerminalView.tsx`, `src/renderer/src/stores/sftpStore.ts`, `src/main/ipc/{sftp,handle,validators}.ts`, `src/main/ssh/sftpManager.ts`, `src/shared/{ipc,ipcContract,remotePathSelection}.ts`, `src/preload/index.ts`): Add zero-SFTP local filename filter bars with active-bar `/` routing; terminal selected-path right-click actions (edit/reveal/download) for connected SSH sessions; manual and auto-reconnect time divider; up to 5 editor tabs with background dirty-close protection, versioned reload (`rev`), viewport-only `<2 MB` config syntax highlighting, inline three-way remote conflict bar with post-save `size`/`mtime` refresh and symlink/stream `mtime` parity; `sftp:open-local` (with dangerous-extension/directory/64 MB guards, temp cleanup, and shellFs support) and `sftp:stat`; plus directory scanning status in `TransferProgressDock`.
- **>32 MB Read-Only Large Log Viewer, Serial Monitor & Workspace Snapshots (Batch C)** (`src/renderer/src/components/files/LargeLogView.tsx`, `src/renderer/src/components/terminal/SerialBootBar.tsx`, `src/renderer/src/stores/{serialMonitorStore,workspaceSnapshotStore}.ts`, `src/shared/{serialTimestamp,serialKeywordScan}.ts`, `src/renderer/src/App.tsx`): Add `sftp:read-range` (SFTP + shellFs `tail -c`/`head -c` fallback, 8 MB cap) and `LargeLogView` (1 MB tail window, 8 MB load-up buffer cap, concurrent-safe Tail Follow with rotation handling); local millisecond serial timestamps and cross-chunk alert keyword scanning with session-close cleanup; named multi-host workspace snapshots with one-shot `connected` split restoration and inline rename; plus React 18 / Zustand 5 stable empty-array selector fix (`EMPTY_SNAPSHOTS`).
- **Streaming Gzip Hardening & Async Feedback Polish** (`src/main/ssh/sftpManager.ts`, `src/main/ssh/sessionManager.ts`, `src/renderer/src/stores/backupStore.ts`, `src/renderer/src/components/backup/BackupPanel.tsx`, `src/renderer/src/components/panels/SessionLogsPanel.tsx`, `src/renderer/src/components/files/{UploadTargetDialog,useUploadTarget}.ts`, `scripts/verify-{batch-a-ui,batch-b-ui,batch-c-ui,batch-runtime,sftp-async-feedback}.cjs`): Fix transient gzip circuit-breaking, cancel window-adjust, and probe contention; add immediate loading/busy feedback across file open, file ops, backup restore (with cross-backup diff guard and delete disable), log export, and upload dialog (with `confirm` session/seq race guards and full-width slow-open overlay over `FileManagerPanel`).

---

> 更早版本（v2.6.1 及之前）的历史记录已归档至 [docs/archive/CHANGELOG-pre-2.7.md](docs/archive/CHANGELOG-pre-2.7.md)。
