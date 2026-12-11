# 架构链路与排查手册（实施 / 技术支持版）

> 目标只有一个：让你能自己判断**卡在哪一步**，而不是只能说「连不上」。
> 讲解用生活比喻开头，但每个比喻后面都落到真实的文件、函数和行号——比喻帮你想起来，行号帮你查下去。
> 行号基于当前 HEAD，代码改动后会漂移；正文同时给了函数名，行号对不上就按函数名搜。

---

## 0. 一句话总览：这家店是怎么开起来的

把 Portix 想成一家饭馆：

- **前厅**（React 渲染层）= 你坐着点菜的地方。看到的一切、点的一切都在这里。
- **传菜窗**（preload + IPC）= 墙上那个小窗口。前厅的人不能自己进厨房，只能把单子从窗口递进去。
- **后厨总管**（`sessionManager` / `sftpManager` / `tunnelManager`）= 接单、分派、记进度的人。
- **档口**（Transport 层）= 真正干活的灶台，分三种：SSH 档口、串口档口、本机终端档口。
- **外卖小哥**（`ssh2` 库 / 串口驱动 / `node-pty`）= 出门把菜取回来的那个人。
- **菜端回桌上**（`EVT_SESSION_DATA` → xterm）= 取回来的东西沿原路端回你桌上。

关键点：**前厅和厨房之间只有那个小窗口**。这句话是整套架构的地基，也是排查的第一个抓手——
任何「界面没反应」的问题，都可以先问一句：**单子递进厨房了吗？厨房回话了吗？**

---

## 1. 五个角色，各管一件事

| 角色 | 三岁版说法 | 真实位置 | 一句话职责 |
| --- | --- | --- | --- |
| 渲染层 | 前厅 | `src/renderer/` | 画界面、收你的点击、把结果画到屏幕上 |
| preload | 传菜窗 | `src/preload/` | 只做转发和参数搬运，**不含业务逻辑** |
| IPC 门卫 | 门口保安 | `src/main/ipc/handle.ts` | 检查这单是不是主窗口递的、参数形状对不对 |
| 领域门面 | 后厨总管 | `src/main/ssh/sessionManager.ts` 等 | 去重、管生命周期、分派给对应档口 |
| Transport | 外卖小哥 | `src/main/transport/` | 真正收发字节，SSH / 串口 / 本机 PTY 三种实现 |

还有两个容易被忘掉、但排查时一定会遇到的配角：

- `src/shared/` —— **契约**。通道名、类型、阶段枚举都只在这里定义一次。
  前厅和厨房各自写死一个通道名，就等于两个人对着不同暗号，永远对不上。
- `native/` —— **Rust 加速件**。跑不起来会退回纯 JS 实现，所以「原生模块没编」通常不是致命故障，只是变慢。

---

## 2. 全景链路图

一张图看懂方向：**左边下去是"你要东西"，右边上来是"东西回来了"**。

```text
  前厅 渲染层             传菜窗            门卫                后厨总管             档口 / 小哥
  renderer  ──invoke──▶  preload  ──ipc──▶  handle()  ──▶  sessionManager  ──▶  Transport  ──▶  ssh2 / 串口 / PTY
     ▲                      │                 │                  │                     │
     │                      │            关卡① 这单谁递的      去重 + 生命周期      StringDecoder
     │                      │            关卡② 参数形状对不          │               （多字节不切半）
     │                      │                 │                  │                     │
     │                      └── evt:* ◀───────┴── wiring.ts:30 ◀───┴── emitStatus/onData ◀┘
     │                                              sendToMainWindow
     │
     └── sessionDataBus（256KB 有界 FIFO）◀── EVT_SESSION_DATA ◀── adaptiveFlush（8 → 20/32ms，256KB 强刷）
                                                                          xterm.write
```

图里四道关卡，四个都可以单独卡住：

| 关卡 | 位置 | 卡住时用户看到什么 |
| --- | --- | --- |
| ① 信任校验 | `src/main/ipc/handle.ts:251` | 功能没反应，错误日志里一条 `warn`，source 是 `ipc:通道名` |
| ② 参数校验 | `src/main/ipc/handle.ts:262` | 弹窗「参数校验失败：…」 |
| ③ 输出缓冲 | `src/main/ssh/session/outputStream.ts:47` | 输出变慢、成块出现，但不丢 |
| ④ 渲染缓冲 | `src/renderer/src/lib/sessionDataBus.ts:115` | 新标签页开头几秒空白，随后补上 |

---

## 3. 去程：点一下「连接」，请求走了九道门

以「双击一个 SSH 连接」为例，按顺序走完这九步。每一步后面都写了**这一步失败会长什么样**，
现场对着看，能立刻定位到第几步。

**第 1 步 · 前厅先占个座**
`src/renderer/src/stores/session/openSlice.ts:114` 的 `open()`：先生成 `sessionId`，
再往列表里插一个 `status: 'connecting'` 的占位标签（`:116-135`）。
**为什么先插标签**：连不上时也得有个地方显示错误，否则用户点了没反应，连报错都没处落。

**第 2 步 · 递单子（注意这里没有包装）**
`:144-155` 直接调 `window.api.session.open(...)`。这里是**裸 invoke**，不走渲染层统一的
`call()` 助手（`src/renderer/src/lib/ipc.ts:9`，那个助手会帮你弹 toast、失败返回 `null`），
所以必须自己写 `.catch`——漏了就会变成「一直转圈，状态永远停在 connecting」。
代码里那行注释就是踩过坑留下的。

**第 3 步 · 传菜窗只搬运**
`src/preload/api/ipc.ts:15` 的 `invoke()`，由 `src/preload/api/session.ts:26` 调用，
通道常量来自 `src/shared/ipc.ts:40` 的 `SESSION_OPEN: 'session:open'`。

**第 4 步 · 门卫两道关**
`src/main/ipc/handle.ts:245` 的 `handle()` 是所有通道的统一入口：

- `:251` `isTrustedIpcFrame()` —— 只有主窗口那一页能进。
  浏览窗口一旦被导航到外部页面，它和主窗口共享同一个 `webContents`、preload 照样注入，
  不拦这一道，一百多个通道就全部对外可用（`:240-243` 的注释写得很直白）。
- `:262` `validateIpcArgs()` —— 高危通道先跑一遍浅层形状校验。
- `:266-276` 统一 catch：写一条错误日志（`source` 是 `ipc:通道名`），返回 `{ ok: false, error }`。

**第 5 步 · 总管去重**
`src/main/ipc/sessions.ts:16-20` 把参数转给 `sessionManager.open(sessionId, connectionId, cols, rows)`
（`src/main/ssh/sessionManager.ts:169`）。第一行 `:176` 就是去重：同一个 `sessionId` 已经在开，直接 return。
**这意味着**：重复点击不会开两条连接，但如果第一次卡住了，第二次点击也是静默无效的——别指望重试能救。

**第 6 步 · 六个阶段逐个点亮**
`src/main/ssh/session/connectOps.ts` 是连接主流程，每过一个坎发一次状态：

| 行号 | 阶段 | 含义 | 卡在这里该查什么 |
| --- | --- | --- | --- |
| `:209` | `tcp` | 建立 TCP | 网络通不通、端口有没有被防火墙拦 |
| `:213` | `handshake` | 握手 / 算法协商 | 对端 SSH 版本太老、算法不匹配 |
| `:215` | `jump` | 经跳板机（有跳板才发） | 跳板机本身连不上、跳板机凭据错 |
| `:234` | `shell` | 打开终端 | 对端 shell 起不来、账号被限制 shell |
| `:242` | `connected` | 连上了 | —— |

⚠️ **一个反直觉的点**：类型定义里有个 `auth` 阶段（`src/shared/types/connection.ts:271`），
i18n 里也有「认证中…」的文案（`src/renderer/src/i18n/locales/common.ts:103`），
但主进程的 SSH 流程**从不发这个阶段**——认证和握手在 ssh2 里是一起完成的。
所以现场如果有人说「卡在认证中」，那一定不是这台机器的 SSH 会话，别顺着这条线索找下去。

**第 7 步 · 连上之后的四件后续事**
`connectOps.ts:244-254`，顺序很重要：

1. `:244-247` 延迟 **300ms** 再预热 SFTP——交互式提示符优先，别让文件面板抢带宽。
2. `:248` 通知上层（隧道恢复、重连标记清除都挂在这个钩子上）。
3. `:250` 更新连接的「最近使用时间」。
4. `:252` 如果开了延迟探测就起定时器；`:254` 如果开了会话录制就 `recorder.start()`。

**第 8 步 · 状态怎么传到界面**
`sessionManager.ts:436-460` 的 `emitStatus()` 是唯一出口：

- `:443` 只在 `connecting` 时保留 `phase`，连上后清空——所以别在 connected 之后找 phase。
- `:448-457` 连上时顺手把终端尺寸对齐（`markReady` + `flushResize`）。
- `:459` 最后一句才真正广播给渲染层。

广播的接线在 `src/main/bootstrap/wiring.ts:30-37`：
`onData` → `EVT_SESSION_DATA`、`onStatus` → `EVT_SESSION_STATUS`（常量见 `src/shared/ipc.ts:364` 与 `:369`）。

**第 9 步 · 前厅换文案**
`src/renderer/src/components/layout/statusBar/statusMeta.tsx:70-76` 的 `PHASE_LABEL_KEY`
把阶段映射成「建立 TCP… / 握手 / 协商… / 经跳板机… / 打开终端…」，
配 `:78-83` 的 `STATUS_DOT` 决定小圆点颜色（连接中是琥珀色呼吸点，失败是红色）。

那段注释值得抄下来贴在工位上（`:63-69`）：
> tcp 未通要查网络/防火墙，auth 卡住要查凭据或键盘交互，jump 卡住要查跳板机。只说「连接中」等于什么都没说。

---

## 4. 回程：敲一下键盘，字节怎么回到屏幕上

去程是「你要东西」，回程是「东西回来」。回程比去程多两个缓冲点，这也是「输出看起来怪怪的」类问题的根源。

**第 1 步 · 键盘**
`src/renderer/src/components/terminal/terminalView/useTerminalInstance.ts:98` 的 `term.onData`，
经 `terminalInput.ts:70` 的 `window.api.session.write(sessionId, data)` 发出。

**第 2 步 · 总管分流**
`src/main/ssh/sessionManager.ts:265-273` 的 `write()`，四行代码四个判断：

- `:267` 会话不存在或没连上，**直接 return，不报错**。这是「点了没反应」的头号原因。
- `:268` ZMODEM 传输中，输入被协议接管。
- `:269-270` trzsz 传输中，交给 `processInput`。
- `:271` 正常情况 `transport.write(data)`；`:272` 顺手写进录制文件。

**第 3 步 · 出门**
`src/main/transport/sshTransport.ts` 里 `stream.write()` 把字节送到远端。

**第 4 步 · 远端回数据，先保证不被切坏**
`sshTransport.ts:34` 用 `StringDecoder`（`:168` 的注释说明了原因）：
一个汉字在 UTF-8 里占 3 字节，网络分片可能正好切在第 2 个字节上。
直接用 `buffer.toString()` 就会在切点产出替换字符，屏幕上出现「锟斤拷」。串口侧同理（`src/main/transport/serialTransport.ts:10-11`）。

**第 5 步 · 缓冲点一：合帧**
`src/main/ssh/session/outputStream.ts:21` 的 `feed()` 先把数据攒进 `pendingRaw` / `pendingText`，
再由 `src/main/util/adaptiveFlush.ts` 决定什么时候发出去：

| 常量 | 值 | 作用 |
| --- | --- | --- |
| `BASE_FLUSH_MS` | 8 | 常规敲击的延迟，肉眼无感 |
| `MID_FLUSH_MS` / `MAX_FLUSH_MS` | 20 / 32 | 数据洪峰时升档，减少 IPC 次数 |
| `HIGH_WATER_BYTES` / `LOW_WATER_BYTES` | 16KB / 4KB | 超过高水位升档、低于低水位降档 |
| `IMMEDIATE_FLUSH_BYTES` | 256KB | 攒到这个量无条件立刻刷 |
| `IDLE_RESET_MS` | 80 | 空闲这么久就回落最快档 |

**第 6 步 · 出站前的四道优先链**
`outputStream.ts:47` 的 `flush()` 按顺序判断，先命中先返回：

1. `:60` ZMODEM 接管 —— 只喂原始字节，绝不走 UTF-8 解码（否则二进制帧会被替换字符毁掉）。
2. `:70` trzsz 传输中 —— 同样只喂原始字节。
3. `:78` trzsz 握手 —— 握手可能被切成两帧，需要重组并从本帧剔除已显示的前缀。
4. 都不是 —— 走普通路径，`handlers.onData` 把文本交出去。

**第 7 步 · 过墙**
`wiring.ts:31-35` 的 `onData` → `sendToMainWindow(EVT_SESSION_DATA, { sessionId, data })`
（`src/main/windowRef.ts:31`）→ preload 的 `src/preload/api/events.ts:25-26` 订阅 → 渲染层 `useMainEvents`。

**第 8 步 · 缓冲点二：终端可能还没挂载**
`src/renderer/src/app/useMainEvents.ts:51` 收到事件后先做未读圆点、串口时间戳这些判断，
`:99` 再交给 `pushSessionData`。而 `sessionDataBus` 的逻辑是：

- `:120-124` 终端已就绪 → 直接透传，不额外分配对象。
- 未就绪（首屏、懒加载中、React 重挂）→ 进这个会话自己的**有界 FIFO**，上限 `256KB`（`sessionDataBus.ts:26`），
  超了从**头部**淘汰（保留最近的输出比保留最早的更有用）。
- `sessionDataBus.ts:108` 的 `markSessionReady()` 由 `useTerminalInstance.ts:154` 在终端挂载完成时调用，
  然后把积压按序排空。

最后由 `src/renderer/src/lib/highlightRuntime.ts:194` 的 `writeSessionData()` 落到 `term.write()`。

**竖排时序（标出两个缓冲点）**

```text
  你按下一个键                                       远端吐出字节
       │                                                   │
       ▼                                                   ▼
  xterm.onData                                     stream.on('data')
       │                                                   │
  window.api.session.write                     StringDecoder（多字节不切半）
       │                                                   │
  ─── IPC ──▶ 主进程                                  outputStream.feed()
       │                                                   │
  sessionManager.write()                       ◆ 缓冲点一：adaptiveFlush
  未连接就静默 return                             8ms / 20ms / 32ms / 256KB 强刷
       │                                                   │
  transport.write()  ──▶  网络                      outputStream.flush() 四道优先链
                                                           │
                                                     ─── IPC ──▶ 渲染层
                                                           │
                                                    useMainEvents → pushSessionData
                                                           │
                                              ◆ 缓冲点二：sessionDataBus 256KB
                                                 终端没挂载就先排队，挂载后按序排空
                                                           │
                                                       term.write()
```

---

## 5. 速查表：日志在哪、配置在哪、开关管什么

### 5.1 日志与诊断

| 想知道什么 | 去哪里看 | 关键细节 |
| --- | --- | --- |
| 运行期报错 | 应用内「设置 → 错误日志」面板 | 落盘在 `<userData>/data/error-log.json`（`src/main/store/errorLog.ts:31`）；最多 **500 条**（`:25`），同一条 5 分钟内只累加计数（`:29`），detail 截断 2000 字（`:27`） |
| 报错里会不会带密码 | 同一份文件 | 不会。`redact()`（`errorLog.ts:68`）会按 `SECRET_KEY` 清单（`:44`）把 password / passphrase / token / apiKey 等替换掉 |
| 启动期发生了什么 | `<userData>/boot.log` 或启动目录下的 `boot.log` | ⚠️ **只有带 `--smoke` 参数或 `SSHW_SMOKE=1` 才会写**（`src/main/bootstrap/logging.ts:22-23`）。正常启动没有这个文件，不是丢了 |
| 主进程实时输出 | 开发时看启动它的那个终端 | `log()` 统一加 `[main]` 前缀（`logging.ts:17-19`） |
| 这次会话说了什么 | `<userData>/sessions/` 下的 `.cast` 与 `.log` | 目录见 `src/main/store/sessionLogs.ts:17-18`；**要先在设置里打开会话录制**（`autoLog`）才有 |
| 想一次性打包给别人 | 设置 → 错误日志 → 导出诊断包 | 文件名形如 `portix-诊断包-<版本>-20261211-1630.zip`（`src/main/ipc/support.ts:56`）；不含凭据 |
| 窗口闪退 / 白屏 | `boot.log` 里的 `render-process-gone` / `did-fail-load` | 钩子在 `src/main/bootstrap/window.ts:120-126` |
| 双击没反应（第二个实例） | `boot.log` 的 `requestSingleInstanceLock` | `src/main/index.ts:27-28`，抢不到锁就直接退出 |

错误日志的 `source` 字段是最快的分类器，看到前缀就知道该找谁：

- `ipc:通道名` → 某个 IPC 通道失败，对照通道名就知道是哪个功能。
- `renderer:xxx` → 渲染层异常。
- `warn` 级别 + 「调用方不是主窗口页面」 → 被门卫拦下的可疑调用，不是功能 bug。

### 5.2 配置文件

全部在 `<userData>/data/` 下（`src/main/store/jsonStoreHelpers.ts:161-162`）。Windows 上是 `%APPDATA%\ssh-workbench\data\`。

| 文件 | 内容 | 能直接看吗 |
| --- | --- | --- |
| `connections.json` | 连接列表（主机、端口、用户名、跳板、代理） | 能，**不含密码** |
| `secrets.json` | 密码与私钥 | 看也是密文，走 `safeStorage` |
| `settings.json` | 全局设置 | 能 |
| `known-hosts.json` | 主机指纹记录 | 能，指纹冲突时对比这里 |
| `profiles.json` | 设备档案 | 能 |
| `tunnels.json` | 端口转发配置 | 能 |
| `commands.json` | 快捷命令 | 能 |
| `history.json` | 命令历史 | 能 |
| `error-log.json` | 错误日志 | 能，已脱敏 |
| `transfer-records.json` | 传输记录 | 能，卡住的传输在这里看状态 |
| `diag-sections.json` | 诊断项配置 | 能 |
| `sessions/` 目录 | 会话录制 | 能，`.cast` 可用播放器回放 |

### 5.3 设置项 → 行为

| 设置项 | 定义位置 | 打开后会发生什么 | 排查时怎么用 |
| --- | --- | --- | --- |
| `strictHostKey` | `src/shared/types/settings.ts:123` | 指纹变了就拒绝连接（`src/main/ssh/connectConfig.ts:101`） | 安全要求高的环境必开；现场「指纹已变化」报错就是它 |
| `autoReconnect` / `autoReconnectMax` | `:143` / `:145` | 断线自动重连，默认最多 5 次（`src/main/store/repo/settings.ts:164`），退避 `2^(n-1)` 秒、封顶 30 秒（`src/main/ssh/session/reconnectOps.ts:150`） | 嫌它一直重试就关掉；想更快放弃就把次数调小 |
| `autoLog` | `:109` | 每次会话落 `.cast` + 剥 ANSI 的 `.log` | 复现类问题的第一件武器，让用户先打开它再操作 |
| `latencyProbe` | `:107` | 定时测延迟，状态栏显示 RTT | 判断「慢」是网络还是渲染 |
| `terminalRenderer` / `softwareRender` | `:258` / `:244` | 换渲染器 / 关硬件加速 | **花屏、撕裂、字糊的第一反应**，先切软件渲染排除 GPU |

---

## 6. 八个故障场景：从哪一格入手

每个场景固定四段：**现象 → 先看这一格 → 具体怎么看 → 常见根因**。

### 6.1 一直「连接中」，不动

- **现象**：状态栏琥珀色呼吸点，文字停在某个阶段。
- **先看这一格**：状态栏那段细分文案（`PHASE_LABEL_KEY`）。**它是唯一能告诉你"卡在第几步"的信号。**
- **具体怎么看**：
  1. 是「建立 TCP…」→ 命令行 `Test-NetConnection 主机 -Port 22` 或 `telnet 主机 22`，先证明网络和端口。
  2. 是「握手 / 协商…」→ 对端 SSH 服务在跑但算法谈不拢，换用 `ssh -vvv` 从命令行连一次对比。
  3. 是「经跳板机…」→ 问题在跳板机，不在目标机；先单独连跳板机。
  4. 是「打开终端…」→ 认证过了但 shell 起不来，通常是账号被限制 shell（`/etc/passwd` 里的 `nologin`）。
  5. 一个字都没变，一直是「连接中」→ 单子可能压根没递出去，去看错误日志有没有 `ipc:session:open`。
- **常见根因**：防火墙拦端口、对端 SSH 版本太老、跳板机凭据过期、账号 shell 被禁。

### 6.2 报「主机指纹已变化」

- **现象**：连接被拒，提示指纹不一致。
- **先看这一格**：`known-hosts.json` 里这条记录，与实际指纹对比。
- **具体怎么看**：指纹格式是 `SHA256:<base64>`（`src/main/ssh/connectConfig/hostKey.ts:43-45`，注释 `:37-42` 说明为什么必须是「先 sha256 再 base64」）。
  先确认对端是不是真的重装过系统或换了密钥——**这是唯一需要人判断的一步**，其余都是机械操作。
  确认无误再点「更新指纹」，它会改写记录（`connectConfig.ts:136`）。
- **常见根因**：对端重装、换了密钥对、中间有人做了 MITM、或者你连到了同名但不是同一台的机器（负载均衡后面的不同节点最容易踩）。

### 6.3 断线后不自动重连，或重连几次就放弃

- **现象**：标签变红，或者重连几轮后提示「已自动重试 N 次仍未成功」。
- **先看这一格**：`settings.json` 的 `autoReconnect` / `autoReconnectMax`。
- **具体怎么看**：次数上限被夹在 1–20（`reconnectOps.ts:128`），退避是 `2^(n-1)` 秒、封顶 30 秒（`:150`）。
  放弃时会推一条 `phase: 'gave-up'` 的事件（`:134-139`），渲染层据此出提示。
  **注意**：重连不是主进程自己发起的，是渲染层重新发一次 `SESSION_OPEN`（`src/shared/ipc.ts:256` 的注释）。
  所以如果界面卡死，重连也不会发生。
- **常见根因**：用户手动关了自动重连、网络抖动超过退避上限、重连时凭据已过期（会一直重试到上限）。

### 6.4 终端一片空白，或输出不显示

- **现象**：连上了，但屏幕空的；或者远端明明在输出，界面不动。
- **先看这一格**：按可能性从高到低排——**软件渲染 → 渲染缓冲 → 输出规则**。
- **具体怎么看**：
  1. 设置里切 `softwareRender` / `terminalRenderer`，重启再看。花屏、撕裂、字糊，九成在这。
  2. 新标签页开头几秒空白、之后补上 → 这是 `sessionDataBus` 的 FIFO 在排空，属正常（`sessionDataBus.ts:108`）。
  3. 一直不补 → 终端可能没挂载成功，`markSessionReady` 没被调用，积压会一直堆到 256KB 然后从头部淘汰。
  4. 只有特定输出消失 → 想想是不是进了 ZMODEM / trzsz 分支（`outputStream.ts:60` / `:70`），那两条路只喂原始字节。
- **常见根因**：GPU 合成问题、终端懒加载失败、传输协议接管了输出。

### 6.5 SFTP 列不出目录，或出现「Shell 兼容」角标

- **现象**：文件面板报错，或顶部多了个「Shell 兼容」标记。
- **先看这一格**：这个角标本身。它说明**已经降级了**，不是故障，是设计好的退路。
- **具体怎么看**：默认优先挂原生 SFTP；对端没有 `sftp-server` 时，
  经「错误特征 + `echo __SWB_SH_OK__` 探针」双确认才降级到 POSIX Shell 通道（`src/main/ssh/sftp/channelPool.ts:11`、`:23`）。
  **双确认是为了防误判**：网络断了报的也是 "not found / timed out"，只按正则降级，用户会看到文件面板永久变成兼容模式（`src/main/ssh/sftp/constants.ts:169-180` 记的就是这个坑）。
- **常见根因**：老设备 / BusyBox 没有 sftp 子系统（正常降级）、权限不足、网络中断（不该降级但被误判——现在已修）。

### 6.6 文件传到一半卡住

- **现象**：进度条不动，也不报错。
- **先看这一格**：`transfer-records.json` 里这条记录的状态。
- **具体怎么看**：状态比普通任务多一个 `interrupted`（`src/shared/types/sftp.ts:169-176`），意思是「上次没收尾就退出了」。
  看到它就知道是应用被关掉/崩溃，而不是传输本身失败。传输由 `TransferQueue` 统一排队（`src/main/ssh/sftpManager.ts:73`），
  同一会话的并发是被合并的，不是无限并发。
- **常见根因**：应用退出导致中断、对端磁盘满、单文件超大且网络抖动、通道池在重连中。

### 6.7 串口没数据，或中文全是乱码

- **现象**：接上了但收不到；或者收到一堆问号和方块。
- **先看这一格**：波特率，然后是解码方式。
- **具体怎么看**：波特率支持热切（`sessionManager.ts:283` 的 `setSerialBaudRate`），不用断开重连。
  乱码先怀疑**解码器状态**：串口分片到达时双字节汉字会被切成两半，
  一次性 `decode(chunk)` 必然在切点产出替换字符，必须用流式 decoder 保留状态（`src/main/transport/serialTransport.ts:10-11`、`:123`）。
- **常见根因**：波特率不对、校验位/停止位不匹配、对端是 GBK 而这里按 UTF-8 解、线序接反。

### 6.8 双击没反应，或窗口闪一下就没了

- **现象**：点了图标，什么都没发生；或者窗口一闪而过。
- **先看这一格**：**先看这个，别急着查代码**——单实例锁 + Windows 完整性。
- **具体怎么看**：
  1. 已经有一个实例在跑 → 第二个进程抢不到锁直接退出（`src/main/index.ts:27-28`），这是**正常行为**。看任务管理器里是不是已经开着。
  2. 真的闪退 → 带 `--smoke` 启动一次，然后看 `boot.log`（`src/main/bootstrap/window.ts:151`）。
     `render-process-gone` 与 `did-fail-load` 都会记在这里（`:120-126`）。
  3. 文件被系统标记为「来自网络」→ 跑 `npm run check:integrity` 检查完整性标记。
- **常见根因**：重复启动、安装包不完整、杀软拦截、系统完整性标记（Zone.Identifier）。

---

## 7. 一分钟自查清单

现场别急着猜，按顺序走完这七步，八成问题能定位到具体环节：

1. **先问「卡在第几步」**，不要接受「连不上」这种描述。让用户念状态栏那行字。
2. **看状态栏的细分阶段**（建立 TCP / 握手 / 经跳板机 / 打开终端），每个阶段责任方不同。
3. **打开错误日志**，看最新一条的 `source`：`ipc:通道名` 就对照通道名找功能，`renderer:` 就往界面找。
4. **确认不是「静默 return」**：`sessionManager.write()` 在未连接时直接返回、不报错（`sessionManager.ts:267`）；
   会话去重时重复点击也是静默无效（`:176`）。没报错不等于成功。
5. **怀疑渲染就先切软件渲染**，这一步成本最低、命中率最高。
6. **要复现就让用户先开会话录制**（`autoLog`），拿到 `.cast` 比听描述可靠一百倍。
7. **要升级就导出诊断包**（设置 → 错误日志 → 导出诊断包），别让用户手抄日志。

---

## 附：想再往下钻

- 设计取舍与路线：`DESIGN.md` 第 4 节。
- 改代码前必须知道的门禁与红线：`docs/agents/gates-and-review.md`、`docs/agents/conventions-and-pitfalls.md`。
- 发版链路：`docs/agents/repo-and-release.md`。
