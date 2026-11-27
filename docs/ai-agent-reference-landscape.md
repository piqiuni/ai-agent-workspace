# AI Agent 工具参考与对比（讨论稿）

- 更新时间：2026-11-27
- 范围：LINUX DO 两个讨论帖提及的 9 个 Agent 工具/编排器，以及广义编排工具 n8n；另附此前调研的 yepanywhere、Codex Remote、Codex Remote Control Lab、codex-hub
- 方法：核对 GitHub 仓库、README、package.json、源码目录和公开文档；社区口碑单独标注
- 重要更正：上一版写“开源工具普遍用 Electron”不准确。已核实 T3 Code、Paseo、codex-mobile-bridge 用 Electron；Orca、Codeg、cc-gui 用 Tauri 2；Herdr 是一个 Rust 二进制；yepanywhere、Codex Remote 是 Node Web 服务

## 1. 结论

这 9 个对象并不是同一种东西，分成四类更准确：

1. 完整编排控制台：T3 Code、Paseo、Codeg。覆盖多个 Agent、会话、Git、Worktree、远程端。
2. 终端运行时：Herdr。它不包装 Agent，只拥有 Agent 所在的终端、窗格和后台服务器。
3. 单一能力工作台：Orca 是视觉 Git 加终端；cc-gui 是多引擎桌面 GUI；两者都不是完整编排器。
4. 执行引擎：Codex、Claude 是真正被调用的 Agent，不是工作台。Mulica 目前无法核实公开实现。

外壳分布也很清楚：

- Electron：T3 Code、Paseo、codex-mobile-bridge。
- Tauri 2 + Rust：Orca、Codeg、cc-gui。
- Rust TUI + 后台服务器：Herdr。
- Node Web：yepanywhere、Codex Remote、Codex Remote Control Lab。

因此外壳不是二选一的技术宗教。关键问题是：**执行和会话由谁拥有**。Electron 适合把 Node 服务、浏览器和终端塞进一个进程；Tauri 适合 Rust 后端拥有 PTY、Git、HTTP 和系统 WebView；Herdr 干脆不要 GUI，把运行时做到一个二进制里。

我们的机会仍然是：

- 原生会话保真，不造第三个会话仓库
- 单主机 Gateway 聚合多台开发机
- 跨主机、跨 CLI 的 `@` 引用与委派
- HTTP/WebSocket 端口映射
- Tauri 2 + Rust 核心的轻量桌面端
- 网页和 PWA 作为远程入口

## 2. 工具全景表

| 工具 | 类别 | 实际实现 | 执行与会话 | 多端 | 主要价值 | 主要限制 | 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Orca | 视觉 Git + 终端 | Tauri 2 + Rust + React + xterm.js + git2 | 不拥有 Agent 会话，只运行 CLI | macOS、Windows、Linux | 简化 Git、AI commit、终端内跑 Claude/Codex | 不是多 Agent 编排器，无远程和会话索引 | 已核对 README 与 package.json |
| Paseo | Agentic development environment | Electron + Expo/React Native + Node daemon | daemon 拥有 Agent 和会话 | 桌面、原生移动、Web、CLI | 移动端完整 App、E2EE Relay、编排 Skill | 每机 daemon，社区反馈内存和会话占用 | 已核对 README、package.json、架构文档 |
| Herdr | Agent 终端运行时 | 单个 Rust 二进制 + 后台服务器 + TUI | 拥有 PTY、窗格、终端会话 | 桌面终端、SSH 多机；移动靠第三方客户端 | 侵入性低、多机聚合、Agent 状态、socket API | 无原生 GUI/Web，移动端弱 | 已核对源码、README、Cargo.toml |
| Mulica | 未核实 | 未找到公开仓库或官网 | 未知 | 未知 | 仅出现在帖子标题 | 无法评估 | 未核实 |
| Codeg | 多 Agent 工作空间 | Tauri 2 + Next + Rust server | 导入原生会话，ACP 驱动 Agent | 桌面、服务器、Docker、iOS、Android、Telegram/飞书/微信 | 20 个 Agent、会话迁移、`@` 委派、Worktree | 功能面极大，复杂度高 | 已核对 README、package.json、中文文档 |
| cc-gui | 多引擎桌面 GUI | Tauri 2 + React + Rust | 原生协议适配器、原生会话历史 | 桌面、局域网 Web | 11 个引擎、PTY 终端、LAN Web、插件 SDK | 无服务器/移动端，无跨主机编排 | 已核对 README、package.json |
| T3 Code | 开源 Agent 控制平面 | Electron + Node server | T3 thread 存储，驱动 Provider | 桌面、Web、iOS、Android | 能力最全、子 Agent、Worktree、端口转发 | 环境绑定生命周期、侧栏残留、Relay 安装重 | 已核对源码与 open issues |
| Codex | 官方执行引擎 | 官方 App/CLI/app-server | 原生会话和写锁 | 桌面、CLI、远程客户端 | 原生 `/`、`@`、富媒体、端口预览 | 封闭，不是跨平台基座 | 官方文档与本地实现 |
| Claude | 执行引擎/主控 | Claude Code CLI、PTY、SDK | 原生会话，可被编排 | CLI、桌面集成 | 规划、长上下文、主控调度 | 无头调用风控风险，协议不统一 | 官方文档与社区实践 |
| n8n | 通用工作流编排 | Node/TypeScript，节点式 | 不拥有 Agent 会话 | Web、自托管 | 定时、集成、通知、审批流 | 固定流程，不适合许愿式编程 | 官方文档；楼主已排除 |

补充参考：yepanywhere、Codex Remote、Codex Remote Control Lab、codex-hub 不在这 9 个工具内，但它们的会话网关和端口映射实现值得对照，见后文。

## 3. 外壳与运行时实现

### 3.1 真实分布

| 实现 | 代表工具 | 运行时 | 优势 | 代价 |
| --- | --- | --- | --- | --- |
| Electron | T3 Code 44.10.1、Paseo 44.2.0、codex-mobile-bridge 44.5.1 | Chromium + Node | Node 服务、终端、浏览器、三端一致性最成熟 | 基线内存和安装包大 |
| Tauri 2 | Orca、Codeg、cc-gui | 系统 WebView + Rust | 小包体、Rust 后端、PTY/Git/HTTP 都可做 | Linux WebKitGTK 差异、Rust 成本 |
| Rust TUI | Herdr | 单二进制 + 后台服务器 | 最低开销、最低侵入、终端体验强 | 无富 UI、移动端弱 |
| Node Web | yepanywhere、Codex Remote、Codex Remote Control Lab | Node server + 浏览器 | 部署简单、跨设备 | 没有桌面外壳和原生托盘 |
| Expo/RN | Paseo 的移动和 Web | React Native + Web | 一套代码覆盖移动和 Web | 与 Electron 桌面端是两套渲染 |

### 3.2 关键观察

1. Tauri 2 已经被真实产品验证。Codeg 用 Tauri + Next + Rust server，cc-gui 用 Tauri + Rust 后端做 11 个 CLI 适配器、PTY、SQLite、Git 和局域网 Web，Orca 用 Tauri + git2 + xterm.js。这不是实验项目。
2. Herdr 证明更激进的路线可行：一个 Rust 二进制，后台服务器持有所有 PTY，客户端只是 TUI。它比任何 GUI 壳都轻。
3. Electron 仍然适合“浏览器 + Node 服务 + 富 UI”一体化。T3 的预览浏览器、Paseo 的 Expo Web、codex-mobile-bridge 的多信道网关都依赖这层。
4. 壳不决定能力，后端才决定能力。Codeg 和 cc-gui 的多引擎能力来自 Rust 协议适配器，T3 的多 Agent 能力来自 Node Provider Adapter。
5. 如果内存是硬指标，最先要砍的是“每条会话一个浏览器/渲染器”和“后台重复起 app-server”，而不是只换壳。

### 3.3 推荐

推荐目标架构：**Tauri 2 外壳 + Rust 核心 + React UI**。

迁移路径：

1. 第一阶段保留现有 Node Hub 作为临时 sidecar，先把 Tauri 外壳、托盘、快捷键、更新做出来。
2. 第二阶段把 PTY、Host Registry、Agent 传输、服务隧道、SQLite 会话索引移到 Rust。
3. 第三阶段只把协议复杂、变化快的 Provider Adapter 留在 Node，或逐步改成 Rust 模块。

如果目标是两周内出可用版本，Electron 仍是低风险过渡。但你的“内存友好”要求与 Codeg、cc-gui、Herdr 的现有实现都指向 Tauri/Rust 方向。

## 4. Orca

### 4.1 事实

已核对：

- 仓库 `SoFriendly/orca`，MIT。
- 定位是 “A visual git client with an integrated terminal, designed for AI coding assistants”。
- Tauri 2 + Rust，React + TypeScript，xterm.js，git2。
- 支持 macOS、Windows、Linux。
- 简化 Git：不做 staging/stash，直接 commit 和 push；可自动生成 commit message。
- 终端里可以运行 Claude Code、Codex 或任意 CLI Agent。

### 4.2 评价

优点：

- 证明 Tauri 2 可以稳定承载终端、Git 和跨平台打包。
- 交互聚焦，不试图做 Agent 编排。
- Git 与 Agent 终端在同一个窗口，适合单人“改完就提交”。

限制：

- 不拥有 Agent 会话，没有会话索引、远程控制、多主机、端口映射。
- 不是多 Agent 编排器，也无法接管已有 Codex/Claude 历史。
- 不适合“手机审批”和“跨机器委派”。

### 4.3 借鉴

- Tauri 2 + xterm.js + git2 的实现组合。
- 把 Git 操作收敛为 commit/push，减少 Agent 时代的多余工作流。
- AI commit message 可以作为我们 Diff 面板的附属能力。

不要把它当作编排器参考，它更像“Agent 时代的 Git 客户端”。

## 5. Herdr

### 5.1 事实

已核对源码与文档：

- 仓库 `herdrdev/herdr`，Apache 2.0，Rust，版本 0.9.x。
- 定位是 “the runtime your coding agents live on”。
- 一个 Rust 二进制，TUI，运行在用户已有的终端里。
- 后台服务器持有 PTY，关闭客户端或 SSH 断线后工作继续。
- 多台机器一个窗口，保存 SSH 机器，独立重连，汇总 Agent 列表。
- 每个 pane 标记 working、blocked、idle，Agent 等待回答时会提示。
- Agent 可以通过 CLI 和 socket API 创建 pane、读取输出、给另一个 Agent 发 prompt、等待它真正 blocked。
- 支持 Claude Code、Codex、Cursor、OpenCode、Grok 等，不包装它们，只拥有终端。
- 有 Skill、插件市场、session snapshot、恢复布局、恢复受支持会话。
- 明确的 “one rust binary, no electron”。

### 5.2 评价

优点：

- 目前最轻、侵入性最低的实现。
- 多机 SSH 和 Agent 状态聚合做得非常实在。
- Agent-native socket API，让 Agent 自己编排其他 Agent，而不是人画流程图。
- PTY 所有权和后台服务器模型，正好解决“关窗口就停任务”和“SSH 断线丢会话”。

限制：

- 终端中心，没有富媒体聊天、Diff 卡片、移动端原生体验。
- 移动端依赖第三方客户端，例如 Ovis、Collie。
- 学习曲线和 tmux 式操作对普通用户不友好。

### 5.3 借鉴

- 后台服务器持有 PTY，客户端可分离和重连。
- Agent 状态机：working、blocked、idle。
- socket API 和 Agent Skill，让编排能力暴露给 Agent。
- 多机 SSH 的独立重连和带宽优化。
- 单二进制、低内存的工程目标。

我们的产品可以理解为：Herdr 的运行时 + Codeg/cc-gui 的富 UI + codex-hub 的服务映射。

## 6. Codeg

### 6.1 事实

已核对：

- 仓库 `spacering-net/codeg`，Tauri 2 + Next 16 + Rust。
- 内置 20 个 Agent，支持任意 ACP Agent。
- 统一结构化会话，不是终端屏幕抓取。
- 导入、搜索、续接每个 Agent 留在磁盘上的历史，还能把会话交给另一个 Agent。
- `@` 跨 Agent 委派，多个 Agent 并行，进度实时汇入当前对话。
- 待办任务在独立 Worktree 里无人值守运行。
- 桌面、自托管服务器、Docker、iPhone、iPad、Android。
- 支持 Telegram、飞书、微信。
- Git、Worktree、三栏合并编辑器、终端、仓库面板、PR、Token 用量。
- 加密备份，可通过文件或自己的 WebDAV 在多台机器之间同步配置。
- `codeg://session/<id>` URL Scheme。

### 6.2 评价

优点：

- 与我们目标最接近：原生会话导入、跨 Agent `@`、Worktree、多端、服务器模式。
- ACP 适配层让它不必为每个 CLI 重写一套 UI。
- 配置同步和加密备份已经产品化。
- Tauri 2 + Rust server 证明“桌面 + 服务器 + 移动”可以共享一套后端。

限制：

- 功能面极大，维护和体验一致性成本高。
- 严重依赖 ACP 和各 CLI 的 ACP 实现质量。
- 服务器模式的安全、多用户和凭据边界需要额外验证。
- 不是单主机 Gateway 思路，更偏每台机器一个 server 或 Docker。

### 6.3 借鉴

- 原生会话导入、搜索、续接和跨 Agent 移交。
- `@` 委派与并行进度回注。
- Worktree 待办队列。
- 加密备份、WebDAV 配置同步。
- 桌面、服务器、Docker、移动的多形态打包。

我们需要差异化的地方：单主机 Gateway、原生 owner 保真、凭据 E2EE、HTTP/WebSocket 服务映射。

## 7. cc-gui

### 7.1 事实

已核对：

- 仓库 `zhukunpenglinyutong/desktop-cc-gui`，Tauri 2 + React 18 + TypeScript + Rust。
- 支持 Claude Code、Codex CLI、Kimi CLI、Grok CLI、Pi CLI、OMP CLI、DeepSeek Harness、Antigravity、OpenCode、Qoder、MiniMax Code。
- 每个引擎在 Rust 后端有独立协议适配器，流式事件、会话历史、Provider 通道都是原生处理，不是终端抓屏。
- 会话历史跨重启保留，扫描每个 CLI 的原生 session 文件。
- 原生命令 `/new`、`/clear`、`/compact`，以及会话重命名、消息队列、打断、Provider 切换。
- PTY 终端，xterm + WebGL。
- 文件树、CodeMirror 编辑器、Git 面板、命令面板。
- 插件 SDK、声明式插件、信任边界。
- 局域网 Web 访问：token 认证的 WebSocket bridge，二维码入口。
- Tauri updater、签名 macOS 构建。

### 7.2 评价

优点：

- 证明 Tauri 2 + Rust 后端可以覆盖大量 CLI、原生会话和 PTY。
- 协议适配器思路非常接近我们需要的 Provider Adapter。
- 局域网 Web + token bridge 是“手机访问桌面”的轻量方案。
- 插件 SDK 和原生配置写入，避免平行凭据存储。

限制：

- 桌面为主，没有服务器/Docker/移动 App。
- 没有跨主机编排和 Gateway。
- 引擎数量少于 Codeg，但深度更好。
- 没有端口映射和富媒体 artifact 面板。

### 7.3 借鉴

- Rust 后端按引擎分模块，前端统一结构化会话。
- 原生 session 文件扫描和历史续接。
- 原生 `/new`、`/clear`、`/compact` 透传。
- token 认证的 LAN Web bridge。
- 插件 SDK 与信任边界。

这是我们做 Tauri + Rust 核心最直接的工程参考。

## 8. T3 Code

### 8.1 事实

已核对：

- Electron 44，Node/TypeScript server，桌面、Web、iOS、Android。
- 开源控制平面，支持 10 家以上 Provider 和 ACP。
- Environment 拥有 workspace、Provider 进程、终端、Git、checkpoint、持久状态。
- 多路由：LAN、Tailscale、VPN、公网、SSH、T3 Connect。
- `delegate_task` 支持换 Provider、换模型、独立 Worktree、linked machine。
- 子 Agent 分 T3 委派和 Provider 原生两类。
- 会话支持 Pinned、Active、Settled、Snoozed、Archive、Working、项目分组、全局搜索。
- 浏览器标签、preview tunnel、端口转发属于 Host 能力。
- “All environments” 是批量编辑，不是持久同步。

### 8.2 对话管理问题

截至 2026-11-27 仍 open 的 issue：

- `#24563`：离线环境中的 thread 无法从另一台设备 settle、archive、delete。
- `#33884`：归档父 thread 后，子 Agent thread 未归档。
- `#42226`：归档、删除或重置父 thread 会把旧的远程委派任务灌进被链接机器侧栏。
- `#42463`：Antigravity 原生子 Agent 完成后仍以未结算 thread 留在侧栏。
- `#38148`：委派的 Codex 任务会作为用户 thread 出现在 ChatGPT 桌面端 Codex 侧栏。
- `#40432`、`#40497`：归档列表被重复拉取。

结构性原因：生命周期绑定 Environment；父子会话和委派任务没有统一生命周期图；T3 thread 与原生会话是两套身份。

### 8.3 Relay 安装问题

本机实测：T3 Connect 依赖 cloudflared 2026.10.4，10 分钟超时，错误为 `Could not read the downloaded relay client binary`。同一资源用 curl 5 到 11 秒下载完成，SHA256 与内置值一致。问题在 T3 自身下载器，不是网络。

设计教训：不要把运行时自动下载隧道二进制作为唯一路径，必须支持系统二进制、手动路径、代理、校验、进度和回退。

### 8.4 借鉴与取舍

借鉴：Environment 所有权、多路由、主从委派、Worktree、Provider Adapter、端口转发、移动审批。

取舍：不要让工作台成为第二事实源；不要让归档依赖执行环境在线；不要让子 Agent 默认平铺侧栏。

## 9. Paseo

### 9.1 事实

已核对：

- Electron 44.2.0 桌面端，Expo/React Native 移动和 Web，Node daemon。
- 支持 Claude Code、Codex、Copilot、OpenCode、Pi、Antigravity、Muse Code 等。
- 并行 Agent，每个独立 Worktree，内置浏览器、Diff、PR。
- 可选 E2EE Relay，也支持 TCP、Tailscale、VPN。
- 编排 Skill：`/paseo-handoff`、`/paseo-advisor`、`/paseo-committee`。
- 生产 Relay 在 `getpaseo/paseo-relay`，是分布式 Elixir 服务，部署在 Fly.io；Cloudflare Worker 做 cutover 代理。
- Relay 只承接 WebSocket 帧，不做 HTTP 反向代理；`app.paseo.sh` 是静态 Web 客户端。

### 9.2 评价

优点：移动端是完整 App；daemon 与客户端分离；E2EE Relay 产品化；编排以 Skill 暴露给 Agent。

社区反馈：会占用会话，偶尔内存偏高；每台机器要部署 daemon。

借鉴：daemon 执行边界、移动完整 App、编排 Skill、E2EE Relay。取舍：MVP 不需要 Elixir 集群，单 Hub + Cloudflare/Tailscale 足够。

## 10. codex-mobile-bridge

已核对本地仓库：

- Electron 44.5.1 + Python gateway + 手机 App/Web。
- 支持 Codex、Claude Code/Cowork、DeepSeek Harness、ZCode、Antigravity。
- Codex App 来源附着原 IPC owner，不另起 app-server；CLI 来源使用原生 CLI daemon。
- 只读 SQLite 会话发现，写操作绑定 `hostId + conversationId + ownerClientId`。
- 历史读取不恢复线程，发送/审批才连接 owner。
- WSL 接入、项目登记、模型/Skill、Goal、通知、多信道 HTTPS、SSH 反向隧道。
- PBKDF2、HttpOnly/SameSite、Origin/CSRF、一次性扫码 token。

优点：原生会话保真度最高，会话管理细节丰富，安全边界清楚。

限制：Electron + Python，复杂度高，强依赖客户端版本，部分能力受原生客户端限制。

借鉴：只读发现、ownerClientId、未知结果不重放、原生项目/账号/Skill、扫码配对。取舍：不做 Python + Electron 双栈。

## 11. yepanywhere、Codex Remote、Codex Remote Control Lab

### 11.1 yepanywhere

已核对 README：

- 移动优先、E2EE、Claude Code 和 Codex 浏览器界面。
- 能发现并恢复 CLI、VS Code、桌面会话。
- 审批、上传、语音输入、通知、统一收件箱、steer、排队、搜索、recap、fork/clone。
- Diff、文件、blame、行评论、PR、只读分享。
- 远程串流 Android 和 Apple Simulator。
- 直连或 E2EE Relay。

优点：会话聚合和移动体验成熟。限制：每台机器要 Node server，功能面大。

### 11.2 Codex Remote Control Lab

Node bridge 启动仓库自带的 Codex app-server，手机通过 token LAN URL 访问。支持同一 thread 接力、artifact、审批、模型、附件。限制：单机、局域网、维护停滞、自建 app-server。

### 11.3 Codex Remote

附着桌面 App 已经在用的 app-server daemon，Unix socket，零依赖，同一会话。限制：macOS、单机、功能窄。

## 12. Codex 与 Claude

### 12.1 Codex

- 官方桌面 App、CLI、app-server。
- 原生 `/` 命令、会话内 `@` 引用、富媒体、Diff、审批、端口预览、远程客户端。
- 是 Codex 会话的真实来源和写锁 owner。

对我们的意义：不要重做 Codex 的单机聊天，复用它的 app-server、rollout 和原生能力。

### 12.2 Claude

- Claude Code CLI、PTY、SDK，可作为主控调度其他 Agent。
- 社区提醒：纯 headless 调用特征明显，可能触发风控。
- 各工具对 Claude 的接入方式不同：T3 用 Provider Adapter，cc-gui 用 Rust 协议适配器，Paseo 用 daemon，codex-mobile-bridge 附着原生客户端。

对我们的意义：Claude 是执行引擎和主控，不是 UI 基座。优先 PTY 和原生交互，避免高频无头批处理。

## 13. Mulica

截至 2026-11-27：

- 只在 LINUX DO 帖子标题中出现。
- 未找到公开 GitHub 仓库、官网、文档或可核实的截图。
- 搜索“mulica AI coding”没有返回相关产品。
- 无法确认它是闭源产品、拼写变体，还是社区临时称呼。

因此本文不对 Mulica 的架构、会话模型或优缺点做推断。它是观察名单项，不参与选型。如果你有它的链接或安装包，我可以补一次实证分析。

## 14. n8n

- 通用工作流自动化平台，Node/TypeScript，节点式编排，自托管。
- 擅长定时任务、Webhook、通知、审批、跨系统集成。
- 不拥有 Agent 会话，不适合交互式“许愿式编程”。
- 原帖楼主已经明确排除。

适用位置：定时巡检、CI 触发、通知分发、审批流。不适合作为核心 Agent 工作台。

## 15. 横向结论

### 15.1 各维度最强参考

| 维度 | 最强参考 | 原因 |
| --- | --- | --- |
| 原生会话保真 | codex-mobile-bridge、Codex Remote | 附着原 owner，不另起会话 |
| 多 Agent 广度 | T3 Code、Paseo、Codeg | 10 到 20 个 Provider，ACP |
| 轻量运行时 | Herdr | 单 Rust 二进制，后台 PTY 服务器 |
| Tauri 工程实践 | Codeg、cc-gui、Orca | 真实跨平台产品，Rust 后端 |
| 会话迁移与 `@` | Codeg | 导入原生历史，跨 Agent 委派 |
| 移动端 | Paseo、Codeg | 原生 App，不是缩水网页 |
| 配置同步 | Codeg | 加密备份、WebDAV |
| 端口映射 | T3 Code、codex-hub | 浏览器标签、preview tunnel、HTTP/WS 代理 |
| 安全边界 | codex-mobile-bridge | Origin/CSRF、owner 绑定、扫码配对 |

### 15.2 推荐组合

- 运行时：Herdr 的后台 PTY 服务器和 Agent 状态机。
- 协议层：cc-gui 的 Rust 引擎适配器。
- 会话层：Codeg 的原生历史导入、搜索、`@` 委派和 Worktree 队列。
- 控制面：codex-hub 的 Hub/Agent、SSE、服务映射和单主机 Gateway。
- 环境层：T3 的 Environment 所有权和多路由。
- 移动层：Paseo 的完整 App 思路，首版用 PWA 降低成本。

### 15.3 产品判断

不要把 9 个工具都当成竞争对手。Orca 是 Git 客户端，Herdr 是终端运行时，Codex/Claude 是执行引擎。真正的同类是 T3 Code、Paseo、Codeg、cc-gui 和 codex-mobile-bridge。

我们的差异化不是“支持更多 CLI”，而是：

1. 单主机 Gateway 聚合所有 SSH 开发机。
2. 原生会话保真，工作台不造第二事实源。
3. 跨主机、跨 CLI 的 `@` 默认只读，委派时才写。
4. HTTP/WebSocket 服务映射，手机直接看远程网页。
5. Tauri 2 + Rust 核心，空闲内存可控。
6. 凭据 E2EE 同步，而不是明文复制 home。

## 16. 参考来源

- Orca：`https://github.com/SoFriendly/orca`，README、package.json
- Herdr：`https://github.com/herdrdev/herdr`，README、Cargo.toml、CHANGELOG
- Codeg：`https://github.com/spacering-net/codeg`，README、中文 README、package.json
- cc-gui：`https://github.com/zhukunpenglinyutong/desktop-cc-gui`，README、package.json
- T3 Code：`https://github.com/pingdotgg/t3code`，README、docs、open issues
- Paseo：`https://github.com/getpaseo/paseo`，README、package.json、架构文档、`getpaseo/paseo-relay`
- codex-mobile-bridge：本地仓库 `README.md`、`ARCHITECTURE.md`
- yepanywhere：`https://github.com/kzahel/yepanywhere`，README
- Codex Remote Control Lab：`https://github.com/Sunwood-ai-labs/codex-remote-control-lab`，README
- Codex Remote：`https://github.com/KotChiu/codex-remote`，README
- Codex：官方文档与本地 `codex-hub` 实现
- Claude：Claude Code 官方文档与社区实践
- n8n：`https://github.com/n8n-io/n8n`
- LINUX DO：`https://linux.do/t/topic/3112223`、`https://linux.do/t/topic/3218731`

社区口碑只作为线索。架构结论以源码、package.json、协议和本机实测为准。
