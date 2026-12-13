# AI Agent 工作台产品与架构设计

- 更新时间：2026-11-28
- 状态：总体方向已确认；可执行任务统一维护在 `docs/development-plan.md`
- 输入：T3 Code 排查记录、Codex 远程监控规划记录、本地 `codex-hub` 现状、LINUX DO 社区讨论
- 一句话定位：以 Windows 桌面 App 为首发工作台、以单主机 Gateway 聚合开发环境、以共享 React 界面支持后续网页和移动访问的多 CLI 原生会话控制台。

### 讨论记录索引

- `排查 Relay 安装卡住`：确认 T3 Connect 的 `cloudflared` 下载卡在 T3 自身读取响应体，网络和校验值都正常；同时讨论 T3 的 Environment 拓扑、Peer Link、`delegate_task` 和“一个对话里调度多个 CLI”的可行性。
- `TOP-规划 Codex 远程监控客户端`：明确网页映射、桌面与手机界面、完整 Codex 内容、远程客户端、实时打断、多机访问、参考 yepanywhere 等需求；后续已演化为本地 `codex-hub` 的 Agent、SSE、AGY 和服务映射实现。

## 1. 结论先行

1. 这不是又一个 Agent Runtime，而是 Agent 的控制平面。执行仍由 Codex、Claude Code、Antigravity、ZCode 等原生工具完成。
2. 会话主权归原生工具。工作台只做索引、编排、远程呈现和权限收敛，不制造第三个互不相通的会话仓库。
3. 单主机聚合适配个人环境：一台常驻主机通过 SSH 串联所有开发机，手机只连这台主机。
4. 多主机互联适配开放环境：每台机器安装向外连接的 connector，Hub 不持有 SSH 私钥，不要求公网入站端口。
5. T3 Code 暴露的核心问题不是界面不够多，而是会话生命周期、所有权和跨环境操作没有收敛。设计必须把这些问题当作一等需求。
6. 桌面 App 是首发产品，网页是同一套 React UI 的快速验证入口，之后再作为远程和手机入口发布。

## 2. 需求提炼

| 原始需求 | 设计含义 | 优先级 |
| --- | --- | --- |
| 提炼 T3 Code 的问题 | 避免重复其环境绑定、子代理残留、离线环境无法整理会话等问题 | P0 |
| T3 对话管理不方便 | 统一会话索引、父子会话折叠、离线可整理、跨主机可搜索 | P0 |
| 总结当前网页端 Codex 实现 | 复用 `codex-hub` 的真实会话读取、SSE、Agent 和服务映射能力 | P0 |
| 支持各类 CLI 原生调用 | Provider Adapter 驱动原生二进制和原生协议，不模拟 CLI | P0 |
| 保留原生 `/` 和 `@` | 命令与引用由原生能力提供，工作台只做解析、展示和路由 | P0 |
| 单主机串联所有 SSH 设备 | Gateway 模式：一台机器持有 SSH 配置，手机只需连它 | P0 |
| 多主机互联 | Host Registry、跨主机引用、委派、配置与认证档案同步 | P1 |
| 跨主机、跨 CLI 的跨对话 `@` | 全局会话索引、引用协议、权限范围和上下文挂载 | P1 |
| 丰富显示能力 | 图片、视频、音频、文件、Diff、终端、网页服务、HTML/PDF 预览 | P0 |
| 直接端口映射 | HTTP/WebSocket 服务隧道，移动端可打开远程网页 | P0 |
| 一键唤出小对话框 | 全局快捷键、常驻轻窗口、快速选择目标会话 | P1 |
| 语音动态交流 | 预留流式 ASR/TTS 和打断能力，MVP 不默认常听 | P2 |
| 跨平台桌面 App，内存友好 | Tauri 2 或等价系统 WebView 外壳，避免 Electron 基线开销 | P1 |
| 网页端作为移动/远程入口 | SPA + SSE/WebSocket，不把执行逻辑放进浏览器 | P0 |
| 服务器与中转能力 | 自托管 Hub、可选 E2EE Relay、Cloudflare/Tailscale 入口 | P1 |

## 3. 现状与问题

### 3.1 当前 `codex-hub` 已经具备什么

本地仓库 `codex-hub` 不是空想方案，已经有一套可运行的控制平面：

| 能力 | 现状 |
| --- | --- |
| 真实 Codex 会话 | 读取 `~/.codex` rollout，跟随运行中的 turn，不抢写锁 |
| 控制 | Hub 自己拥有的 app-server 可发送、steer、打断；桌面 App 拥有的会话只读，可通过 `codex queue` 排队 |
| 多主机 | `local`、`ssh`、`ws`、`agent` 四种 Host |
| Agent | Windows 登录任务或 Linux systemd，通过 HTTPS 轮询 Hub，对外连接，不需要入站端口 |
| 单主机聚合 | Windows Agent 通过 SSH 配置串联 ali、zgca、tencent 等机器 |
| 实时流 | SSE，支持快照、turn、item、status、approval、error |
| 富内容 | 消息、推理、命令、Diff、MCP 调用、图片、视频、音频、文件 |
| 服务映射 | `/svc/:sid/*` 转发 HTTP，WebSocket upgrade 也支持；可配置子域名和 `ch_service` Cookie |
| 第二个 Provider | Antigravity `agy`，通过 `agy --conversation ... --input-format stream-json` 续聊 |
| 部署 | tencent systemd，Cloudflare Tunnel，`scripts/deploy-tencent.ps1` |
| 移动界面 | 小于 640px 时侧栏收进抽屉，正文全宽，输入框贴底并处理安全区 |

关键代码位置：

- `codex-hub/server/src/index.ts`：Express、SSE、Agent HTTP 入口、静态资源
- `codex-hub/server/src/agents.ts`：Agent 会话、Host 同步、RPC 转发
- `codex-hub/server/src/sessions.ts`：Codex 会话与 rollout 读取
- `codex-hub/server/src/agy.ts`：Antigravity 会话适配
- `codex-hub/server/src/services.ts`：HTTP/WebSocket 服务映射
- `codex-hub/agent/codex-hub-agent.mjs`：单主机聚合 Agent
- `codex-hub/docs/API.md`：当前 API 契约

### 3.2 当前架构的缺口

1. 形态仍是网页 Hub 加 Windows 为主的 Agent，不是可安装的跨平台桌面 App。
2. `local`、`ssh` 和 `agent` 三种 Host 的能力不完全一致，服务映射和 AGY 主要依赖 Agent Host。
3. 没有统一的跨 Provider 会话索引，Codex 和 AGY 是两套列表逻辑。
4. 没有跨主机、跨 CLI 的 `@` 引用。
5. 没有配置与认证档案同步，多主机账号仍靠手工维护。
6. 网页部署是“控制面可部署”，但执行面仍依赖某台机器上的 Agent。浏览器本身不能启动本地 CLI。
7. 缺少桌面常驻、全局快捷键、托盘、轻窗口和语音入口。
8. 路径前缀服务映射与 Hub 同源，存在 Cookie 和同源 API 风险，托管形态应默认子域名隔离。

### 3.3 T3 Code 的问题与教训

T3 Code 是目前最完整的开源参考之一。它支持 Claude Code、Codex、Cursor、OpenCode、Antigravity、Kiro、Pi、Muse、fx 和 ACP Agent，也有桌面、Web、iOS、Android。

#### Relay 安装卡住

本机实测结论：

- T3 Connect 依赖 `cloudflared`，版本 `2026.10.4`。
- 第一次安装 10 分钟后超时，错误为 `Could not read the downloaded relay client binary`。
- 目标目录 `C:\Users\admin\.t3\tools\cloudflared\2026.10.4\win32-x64` 为空。
- 同一资源用 `curl` 下载约 5 到 11 秒完成，55,344,848 字节，SHA256 与 T3 内置校验值一致。
- 因此不是 GitHub 不可达，而是 T3 自身的下载器在读取响应体时卡住。

设计教训：

- 不要把 `cloudflared` 作为运行时硬依赖，不要只提供一种自动下载路径。
- 必须支持系统中已有二进制、手动路径、代理、校验值、进度、取消和失败回退。
- 连接层应优先支持 Tailscale、直连、自托管 Relay，Cloudflare 只是可选入口。

#### 对话管理不方便

你的主观体验与 T3 仓库中的 open issues 指向同一类问题。截至 2026-11-27，仍可见：

- `#24563`：离线的 T3 Connect 环境中的 thread，无法从另一台设备 settle、archive 或 delete。
- `#33884`：归档父 thread 后，子 Agent thread 未归档且仍出现在列表。
- `#42226`：归档、删除或重置父 thread 会把旧的远程委派任务灌进被链接机器的侧栏。
- `#42463`：Antigravity 原生子 Agent 完成后仍以未结算 thread 和蓝点留在侧栏。
- `#38148`：委派的 Codex 任务会作为用户 thread 出现在 ChatGPT 桌面端 Codex 侧栏。
- `#40432`、`#40497`：归档列表在一次操作中被重复拉取，归档数量多时开销明显。

这些问题背后有三个结构性原因：

1. thread 生命周期绑定 environment。环境离线，清理动作就失去执行者。
2. 父子会话、委派任务、原生子 Agent 是不同来源，但共用一条侧栏，缺少统一的生命周期图。
3. T3 自己维护 thread 存储，同时又驱动原生 CLI，容易出现“工作台会话”和“原生会话”两套身份。

#### 值得借鉴的部分

- Environment 拥有 workspace、进程、凭据和 Git，客户端不得替代执行环境。
- 多路由模型：LAN、Tailscale、公网、SSH、T3 Connect 可并存，按优先级和健康度选择。
- 主从式委派：`delegate_task` 支持换 Provider、换模型、独立 Worktree、链接机器。
- Worktree 隔离、Diff 审查、PR 联动和分层验证。
- Provider Adapter 和 ACP 抽象，避免把某个 CLI 的怪癖写进主流程。
- 浏览器标签属于 Host，端口转发和 preview tunnel 是远程开发的一等能力。

## 4. 产品定位与设计原则

### 4.1 定位

面向同时使用多个编码 Agent、多台开发机的个人开发者和小团队：

- 桌面端是主工作台，负责执行、聚合、编排和高频操作。
- 网页端是移动与远程入口，负责查看、审批、轻指令和网页预览。
- Hub 是控制面，不替用户重新登录模型，不转卖 token，不把执行搬进浏览器。

### 4.2 原则

1. 原生优先：优先复用原生会话、原生认证、原生 CLI 和原生协议。
2. 单一事实源：会话内容以原生工具为准，工作台只存索引、引用和编排元数据。
3. 所有权显式：每个会话标记 `native-external`、`hub-owned`、`linked-readonly`，写操作按所有权路由。
4. 控制面与执行面分离：Hub 不假设自己能直接读写某台机器的文件系统。
5. 单主机默认，多主机可选：个人环境用 Gateway 模式，团队环境用 Connector 模式。
6. 渐进披露：默认只显示需要处理的会话，子 Agent、委派、归档内容按需展开。
7. 失败可见：离线、锁冲突、结果未知都要明确展示，不自动重放写操作。

### 4.3 已确认的产品决策

1. 左侧主分组以项目为中心；Host 和 CLI 是会话属性与筛选条件。同一逻辑项目可以包含多台机器上的工作区和多种 CLI 会话。
2. 同一 CLI 的 fork 优先使用原生能力；跨 CLI fork 创建带来源关系的“上下文分支”，不假装复制了目标 CLI 的原生会话状态。
3. Windows 桌面 App 负责启动、监控和停止单主机 Gateway。Gateway 的后台生命周期独立于主窗口。
4. 开发期和桌面 App 共用 `web/` 下的 React UI。浏览器用于快速交互验证，Tauri 开发模式用于验证 WebView 和系统能力。
5. 首版产品交付顺序是 Windows 桌面 App 优先，远程网页和手机入口随后发布；这不要求网页 UI 延后开发。
6. 当前代码基线为 `codex-hub`。ACP 是可选 Provider 接入方式，不作为跨主机传输和控制面主干。

## 5. 总体架构

```text
Windows Desktop App
  ├─ React UI shared with the web client
  ├─ Tauri shell: windows, tray, shortcuts, notifications
  └─ supervised local Gateway/Hub sidecar (Node first; Rust modules migrate incrementally)
       ├─ local Provider adapters and PTY/app-server clients
       └─ SSH -> Codex / AGY / Claude Code on development hosts

Remote Browser / Phone
  └─ same React UI -> authenticated Gateway HTTPS/SSE/WS -> Host Agent -> CLI / dev service

Optional remote relay
  └─ added only when direct or user-managed tunnel access is insufficient
```

### 5.1 三种部署形态

| 形态 | 执行位置 | 适用场景 | 阶段 |
| --- | --- | --- | --- |
| Windows 单主机 Gateway | Windows App 管理本机 Gateway；Gateway 持有 SSH 配置并串联开发机 | 当前个人工作流 | 首版；Gateway 是唯一执行入口 |
| 个人本机模式 | App 在本机运行 Hub、Provider 和工作区 | 单机离线开发 | 首版兼容能力，不单独维护另一套架构 |
| 多主机 Connector / Relay | 各主机向外连接控制面，或通过加密 Relay 通信 | 团队和复杂公网环境 | 后续阶段；不作为首版前置条件 |

设计上不要把三种形态做成三套代码。它们是同一套 Hub、Agent、UI 的不同打包和权限配置。

首版里 App、Gateway、Hub 可以由同一台 Windows 主机承载，但逻辑边界仍需分开：App 是界面和生命周期管理器，Gateway 是 SSH 与 Provider 执行边界，Hub 是会话索引和远程 API。若继续使用云端 Hub，它只能作为控制面或中继，不持有开发机 SSH 私钥；手机实际连入哪一层必须在部署设计中明确。

### 5.2 模块边界

| 模块 | 职责 | 不负责 |
| --- | --- | --- |
| Desktop Shell | 窗口、托盘、快捷键、自动更新、单实例 | Agent 协议 |
| Hub | 用户、Host、索引、SSE、服务代理、Agent 路由 | 直接执行模型 |
| Agent | 发现主机、启动 CLI、PTY、文件读取、服务转发 | UI 和账号体系 |
| Provider Adapter | 列会话、读历史、流式事件、发送、打断、审批 | 跨 Provider 编排 |
| Orchestrator | 任务拆分、委派、Worktree、验证、清理 | 具体 Provider 协议 |
| Web Client | 展示、输入、审批、预览 | 持有凭据或执行进程 |

### 5.3 桌面与网页的开发关系

- `web/` 是桌面和网页共享的唯一 React 前端，不另建一套桌面 UI。
- 浏览器开发模式负责快速布局、交互、API、移动响应式和会话状态验证。
- Tauri 开发模式使用同一 Vite 前端，专门验证 WebView、托盘、快捷键、通知、文件选择和本机进程管理。
- 安装包只在里程碑、升级链路、签名和干净机器测试时构建，不作为每次 UI 修改的验证方式。
- 前端通过 `HubClient` 选择 Gateway 地址和认证；系统能力通过 `DesktopBridge` 封装。React 组件不能散落判断 Tauri 环境或拼接平台 API。
- 浏览器是高保真 UI 验证环境，但不是 Tauri 原生能力、安装器或权限边界的替代测试。
- 当前 Vite 与 Express 是两个开发进程，API 使用同源 `/api`。开发环境必须明确设置 Vite 到 Hub 的代理，或改为 Hub 托管 Vite middleware，确保浏览器验证连接的是实际 Hub。

## 6. 核心设计

### 6.1 会话主权与生命周期

统一会话标识使用版本化的复合身份键，避免不同 Provider、Provider 实例、Host 上重复的原生 ID 相撞：

```text
conversation:v1:JSON.stringify([providerId, providerInstanceId, hostId, nativeId])
```

例如：

```text
conversation:v1:["codex","default","host-zgca","01a20faf-..."]
conversation:v1:["agy","default","host-zgca","e163e957-..."]
conversation:v1:["claude-code","work","host-ali","session_..."]
```

`providerInstanceId` 缺失或为空白时规范化为 `default`。Host 使用工作台分配的稳定 Host ID，而不是可变的显示名或 SSH alias；`nativeId` 原样使用 Provider 提供的会话 ID。JSON tuple 编码用于避免冒号分隔符造成的歧义。该键不包含项目、工作区或路径，因此会话被重新归类或移动工作区时身份不变。当前 Host-scoped HTTP 路由仍接收原生 session ID，不因此改变。

### 稳定实体与关联

| 实体 | ID 规则 | 关联 |
| --- | --- | --- |
| `Project` | 创建时生成并持久化不透明 UUID；不由名称、路径或 Git remote 推导 | 一个逻辑项目可关联多个 Host 上的 Workspace |
| `Workspace` | 创建时生成并持久化不透明 UUID；移动到不同 Host 或 cwd 时创建新 ID | 归属一个 Host；`projectId` 可空；branch 是可变属性；Worktree 是独立 Workspace，并用 `parentWorkspaceId` 指向来源 Workspace |
| `Conversation` | `conversationIdentityKey()` 对 Provider、实例、Host、原生 ID 组成的版本化 tuple 计算 | `workspaceId` 可空；已关联工作区的逻辑项目由 Workspace 推导；Provider 原生项目 ID 单独保存 |
| `ConversationFork` | 每次 fork 操作生成独立不透明 UUID | 记录来源 Conversation、目标 Provider/实例/Workspace、fork 类型与状态；目标会话创建后写入 `targetConversationId` |

Host + Host 侧规范化后的绝对 cwd 是查找 Workspace 的位置键，不是 Workspace ID。branch 改名或切换不创建新 Workspace；路径或 Host 变更则创建新的 Workspace，并由用户或迁移逻辑重新关联逻辑 Project。路径重叠或离线时无法可靠匹配的旧会话可以暂时保持 `workspaceId: null`，不根据目录名猜测归属。

`nativeProjectId` 是 Provider 自己的项目标识，不等于逻辑 Project ID。为兼容已有 UI/API，`SessionSummary.projectId` 继续作为 `nativeProjectId` 的旧别名；新代码使用明确命名的 `nativeProjectId`。逻辑 Project 持久化与 Workspace 匹配将在 WP2 落地，此工作包只冻结实体契约，不建立新的会话历史库。

会话记录只保存可索引的元数据：

- provider、host、nativeId
- 稳定 conversation ID、workspaceId、Provider 原生项目 ID
- 标题、逻辑项目（通过 Workspace 关联）、cwd、模型
- 创建时间、更新时间、最后 turn 状态
- 所有权：`external`、`hub`、`linked-readonly`
- 父子关系：`parentId`、`delegatedBy`、`worktree`
- 可见性：主列表、子 Agent、委派、归档、隐藏

生命周期规则：

1. 归档父会话时，子会话和委派任务随之进入“派生归档”，而不是独立漂浮。
2. 环境离线时，允许在控制面标记 `pending-settle`、`pending-archive`，恢复后执行；删除必须二次确认并保留失败状态。
3. 侧栏默认折叠子 Agent 和委派任务，提供“只看需要我处理”的过滤器。
4. 原生工具创建的会话不能被工作台复制成第二份历史。工作台只追加编排事件和引用。
5. 同一原生会话被工作台和桌面 App 同时打开时，必须显示唯一 owner，写操作只走 owner。
   Gateway 只承诺仲裁自己管理的输入通道；外部客户端可直连 Provider 时，不将已连接、可订阅或可写误显示为独占 owner。Codex 证据及接入约束见 [ADR 0005](adr/0005-codex-input-ownership.md)。

这直接回应 T3 的 `#24563`、`#33884`、`#42226`、`#42463`、`#38148`。

### 6.2 Provider Adapter

每个 Provider 提供一个能力清单，而不是靠 UI 猜测：

```ts
type ProviderAdapter = {
  id: string;
  binary: string;
  listSessions(): Promise<NativeSession[]>;
  readSession(id: string): Promise<Transcript>;
  stream(id: string): AsyncIterable<ProviderEvent>;
  send(id: string, input: UserInput): Promise<SendReceipt>;
  interrupt(id: string): Promise<void>;
  approvals?: ApprovalAdapter;
  models?: ModelCatalog;
  slashCommands?: SlashCommandCatalog;
  mentionResolvers?: MentionResolver[];
  authStatus(): Promise<AuthStatus>;
  capabilities: string[];
};
```

首批适配建议：

| Provider | 首选接入方式 | 说明 |
| --- | --- | --- |
| Codex | `codex app-server` JSON-RPC，或原生 daemon socket | 已有实现，保留真实 rollout 读取 |
| Antigravity | `agy --conversation ... --input-format stream-json` | 已有实现，保留原生会话 ID |
| Claude Code | PTY 交互式终端，或官方可用的结构化协议 | 避免纯 headless 高频调用带来的风控特征 |
| ZCode / DSH | 各自原生 daemon 或官方协议 | 先做只读发现，再做控制 |
| ACP Agent | ACP 协议 | 作为通用扩展口 |

PTY 优先的原因：

- 保留原生交互特征和终端生命周期。
- 能正确处理 slash 命令、确认提示、彩色输出和中断。
- 避免把交互式 CLI 当成无头批处理脚本。

### 6.3 原生 `/` 与 `@`

工作台不重新实现命令语义。它做三件事：

1. 从 Provider 获取命令目录，生成命令面板。
2. 把用户输入原样传给原生 CLI 或原生协议。
3. 在 UI 中把命令、引用、附件显示成可理解的 chip。

`@` 引用建议分三层：

| 形式 | 示例 | 用途 |
| --- | --- | --- |
| 会话引用 | `@thread:01a20faf` | 把另一条对话作为上下文 |
| 主机限定引用 | `@zgca/01a20faf` | 跨主机定位同名或近名会话 |
| Provider 限定引用 | `@codex:01a20faf`、`@agy:e163e957` | 跨 CLI 引用 |
| 模型引用 | `@opus`、`@codex:gpt-5` | 委派时指定模型，不切换当前会话 |
| 文件引用 | `@file:src/app.ts` | 交给当前 Provider 的原生文件引用能力 |

跨对话引用的上下文包不应默认塞入完整 transcript。建议使用：

```ts
type ThreadReference = {
  ref: string;
  provider: string;
  hostId: string;
  title: string;
  status: string;
  summary?: string;
  lastItems?: Item[];
  artifacts?: ArtifactRef[];
  access: 'read' | 'read-write' | 'delegate';
};
```

目标 Agent 先拿摘要和访问令牌，需要细节时再按引用拉取。这样能控制 token 成本，也能让离线引用显示为“冻结快照”。

### 6.4 跨主机、跨 CLI 编排

采用主从架构，不做自由群聊：

1. 主 Agent 负责理解需求、拆分任务、选择主机和 Provider。
2. 子任务在独立 Worktree 或独立沙盒中执行。
3. 子 Agent 只做编码、静态检查和单元测试，不做全局 E2E。
4. 主 Agent 统一合并、处理冲突，再触发一次全局验证。
5. 完成后清理临时分支、Worktree 和进程。

跨主机委派协议：

```text
parent -> hub: delegate(task, targetHost, provider, workspace, access)
hub -> target agent: create child thread with scoped token
target agent -> hub: stream events, artifacts, diff
hub -> parent: wake with result reference
```

权限边界：

- 子 Agent 的权限不能超过父会话。
- 跨主机链接默认只读；写入需要单独授权。
- 委派任务必须带 `parentId`，便于侧栏折叠和归档级联。
- 目标机器离线时，委派进入 `queued`，不假装已执行。

### 6.5 配置与认证同步

不要直接复制整个 `~/.codex`、`~/.claude` 或 Antigravity 配置目录。建议拆成三类对象：

| 对象 | 内容 | 默认同步 |
| --- | --- | --- |
| Profile | Provider、模型、端点、默认权限、MCP 配置 | 是 |
| SecretRef | keychain、文件、环境变量的引用 | 否 |
| SecretBundle | 加密后的凭据载荷 | 显式开启 |

同步模式：

1. 仅元数据：同步 profile、模型默认值、MCP 列表，凭据仍在各主机。
2. 加密凭据：用户显式选择后，用设备公钥加密，Hub 只存储密文。
3. 手动导出：生成一次性迁移包，适合换机。

多账号建议沿用“shadow home”思路：

- 同一个 `CODEX_HOME` 路径，多个认证目录。
- 每个实例展示独立账号、项目和额度。
- 切换账号是显式操作，不把已有会话的 Provider 和审批策略悄悄迁移。

冲突处理：

- Profile 使用版本号和 `updatedAt`，冲突时要求用户选择。
- 凭据只允许单写者，变更写审计日志。
- 撤销设备时同时撤销其 SecretBundle 解封权限。

### 6.6 服务映射与远程网页

当前 `codex-hub` 的路径映射已经能工作，但托管形态应优先子域名：

```text
https://<service-label>.<service-domain>/?token=<one-time-token>
```

要求：

- HTTP 和 WebSocket 都支持，覆盖 Vite HMR、socket.io、SSE。
- 只允许访问目标主机 `127.0.0.1:<port>`，不允许任意 SSRF。
- 每个服务独立 Cookie 域，不把 `ch_session` 暴露给被代理页面。
- 支持 Range、gzip、重定向、Cookie 回写和 HEAD。
- 自动发现监听端口，但打开前必须由用户确认。
- 移动端提供“在手机上打开”和“在宿主浏览器打开”两种模式。

路径前缀只作为本地开发兜底。与 Hub 同源会让被代理页面访问 Hub API，文档和 UI 都要明确警告。

### 6.7 富内容显示

首批完整支持：

- Markdown、代码块、表格、链接
- 推理折叠
- 命令、退出码、输出折叠
- 文件 Diff，按仓库分组
- MCP 工具调用和结果
- 图片、视频、音频、文件下载
- 终端面板
- Artifact 面板：文本、图片、PDF、HTML、Diff
- 会话状态点、未读点、运行计时

第二批：

- Mermaid、图表、HTML render
- PR 卡片、检查结果
- 远程设备流
- 多会话对比视图

性能要求：

- 长会话虚拟列表，只渲染视口附近。
- 流式文本按 item id 更新，不整表重渲染。
- 媒体按需加载，失败保留占位。
- 每个会话的缓存有上限，切换会话释放旧连接。

### 6.8 一键唤出与语音

轻窗口设计：

- 全局快捷键，例如 `Alt+Space` 或用户自定义。
- 托盘常驻，单实例。
- 轻窗口只包含目标选择、输入框、附件、语音按钮和最近会话。
- 支持“发送到当前会话”和“新建会话”，目标必须可见。
- 可携带当前选中文本、截图或剪贴板内容。
- 默认不抢焦点，不遮挡全屏应用。

语音预留：

- 按住说话，流式 ASR，识别结果先进草稿。
- TTS 只朗读 Agent 回复，不默认朗读全部界面。
- 支持打断和半双工降级。
- 本地模型和云端模型可选，默认关闭常听。

### 6.9 通知与后台

- 桌面托盘显示运行中、等待审批、失败数量。
- 移动端推送只发“需要你处理”和“任务完成”。
- 后台服务独立于窗口，但退出 App 要有明确行为。
- 断线重连使用 `Last-Event-ID`，不把正文清空。
- Agent 轮询与浏览器入口分离，避免 Cloudflare 隧道 TTFB 拖慢控制帧。

### 6.10 安全边界

- 密码使用 scrypt，Cookie 使用 HMAC 签名。
- 设备配对使用一次性 token，默认 5 到 10 分钟过期。
- Agent token 可撤销，按用户隔离 Host。
- 服务映射使用独立 token，默认 HttpOnly、SameSite。
- 托管 Hub 不持有开发机 SSH 私钥，SSH 仅存在于个人 Gateway。
- 写操作必须绑定 owner 和 operation id，结果未知不自动重放。
- 浏览器永远拿不到 `file://` 路径或任意文件系统路径。

## 7. 技术栈与内存

| 方案 | 优点 | 缺点 | 判断 |
| --- | --- | --- | --- |
| Electron + Node | 与现有 `codex-hub` 和 T3 生态一致，开发最快 | 基线内存高，打包大 | 只适合过渡 |
| Tauri 2 + Rust Core + React | 系统 WebView，常驻开销低，托盘、快捷键、单实例成熟 | Rust 进程管理和跨平台细节要补 | 推荐目标 |
| Flutter | UI 一致，移动端友好 | 桌面进程管理、终端、WebView 集成成本高 | 不推荐作为首版 |
| 纯原生三端 | 最贴合平台 | 成本过高，迭代慢 | 不现实 |

已核实的外部实现：

- T3 Code、Paseo、codex-mobile-bridge 使用 Electron。
- Orca、Codeg、cc-gui 使用 Tauri 2，其中 Codeg 是 Tauri + Next + Rust server，cc-gui 是 Tauri + React + Rust 后端。
- Herdr 是单个 Rust 二进制加后台 PTY 服务器，没有 Electron。
- cc-gui 已经在 Rust 后端实现 portable-pty、rusqlite、git2、axum 局域网 Web 和多个 CLI 协议适配器。

因此 Tauri 2 加 Rust 核心不是实验路线，已经有真实产品验证。目标架构调整为 **Tauri 2 + Rust 核心 + React UI**。

实施路线：

1. 首版保留现有 Node Hub、Agent、API 与 React UI；Tauri 先作为 Windows 桌面壳和 Gateway 生命周期管理器。
2. 先用浏览器 HMR 与 Tauri dev 验证同一套前端，测量实际性能、故障点和进程数。
3. 后续只在有明确性能、可靠性或系统集成收益时，按模块迁移 PTY、Gateway/Host 管理等 Rust 核心；继续用契约测试保护 Hub API。
4. Provider Adapter 可按成熟度分别实现，协议变化快的适配器可以保留在独立进程，不要求全量 Rust 化。

Codeg 和 cc-gui 可以作为工程参考：前者验证桌面、服务器、Docker、移动共享后端，后者验证 Rust 后端托管多个 CLI、PTY、Git 和局域网 Web。

初始内存目标（WP0 建立实际基线后再确认）：

- 空闲、无会话窗口：小于 150 MB。
- 打开一条普通会话：小于 300 MB。
- 同时运行 3 个 Agent 和 2 个服务预览：小于 600 MB。
- 不为每条会话启动浏览器进程或独立 Electron 渲染器。
- 终端和 PTY 在会话关闭后释放，缓存按 LRU 限制。

WP0.5 已记录当前 Hub/浏览器/Agent connector 的合成基线，详见 `docs/resource-baseline.md`。结果不能替代 Tauri/WebView2、真实 Provider 推理或服务预览测量；上述数值继续作为待校准的初始目标，不视为当前实现已达标。后续验收需同时记录 Working Set 与 Private Bytes，并明确目标适用的进程范围。

## 8. 数据模型与 API

建议新增或收敛以下对象：

```text
users
hosts             id, name, kind, route, status, capabilities
agents            id, token_hash, last_seen, hosts
sessions          provider, host_id, native_id, title, project, cwd, owner, status
session_links     parent_id, child_id, kind, created_by
services          host_id, port, label, token, public_url
profiles          provider, name, model_defaults, config_json, version
secret_refs       profile_id, host_id, kind, locator
delegations       parent_id, target_host, provider, state, result_ref
operations        id, kind, target, state, receipt
```

API 分三层：

1. `/api/hosts`、`/api/agents`：控制面注册与健康。
2. `/api/sessions`、`/api/sessions/:id/stream`：统一会话索引和 SSE。
3. `/api/services`、`/svc/:id/*` 或子域名：服务映射。

统一会话 API 应允许：

```text
GET  /api/sessions?provider=&host=&project=&status=&q=
GET  /api/sessions/:ref
POST /api/sessions/:ref/messages
POST /api/sessions/:ref/interrupt
POST /api/sessions/:ref/archive
POST /api/mentions/resolve
POST /api/delegations
```

Provider 特有字段放进 `capabilities`，不要为每个 CLI 复制一套路由。

## 9. 实施边界与参考组合

### 9.1 四路组合

| 来源 | 角色 | 具体借鉴 | 不直接搬 |
| --- | --- | --- | --- |
| `codex-hub` | 控制面主干 | Hub、Agent、单主机 SSH Gateway、SSE、真实 Codex/AGY 会话、HTTP/WebSocket 服务映射、移动抽屉 | 不替换成 Codeg 的 server 模型，不把 ACP 当跨主机传输 |
| cc-gui | Rust Provider Adapter 与 PTY 参考 | `src-tauri/src/engine/` 的按引擎分模块、原生 session history 扫描、PTY 终端、`slash_commands.rs`、`web.rs` 局域网桥 | 不整包复制桌面 UI，不继承单机假设 |
| Codeg | 会话导入、`@` 委派、Worktree 产品参考 | `parsers/` 的原生会话解析、`acp/delegation/` 的异步委派语义、`work_task/` 的 Worktree 队列、`config_sync/` 的快照思路 | 不搬 ACP 核心、`codeg-mcp` companion、单 token server 模型 |
| Herdr | 后台 PTY 运行时参考 | 客户端与后台服务器分离、pane 状态机、socket API、session snapshot、SSH 多机重连 | 不搬 TUI，不做纯终端产品 |

结论：控制面留在 `codex-hub`，执行层逐步 Rust 化，Codeg 和 cc-gui 提供模块级参考，Herdr 提供运行时模型。

### 9.2 工程边界与代码映射

| 现有代码或参考 | 目标模块 | 处理方式 |
| --- | --- | --- |
| `codex-hub/server/src/index.ts` | Hub API | 保留 Express/SSE，先稳定 API 契约 |
| `codex-hub/server/src/agents.ts` | Host Agent | 第一阶段保留，后续迁到 Rust `host-agent` |
| `codex-hub/server/src/sessions.ts` | Session Index | 抽出统一 Provider 接口，后续落 SQLite |
| `codex-hub/server/src/agy.ts` | AGY Adapter | 保留原生会话 ID 和 stream-json |
| `codex-hub/server/src/services.ts` | Service Proxy | 保留 HTTP/WS 路径映射，补子域名 |
| `codex-hub/agent/codex-hub-agent.mjs` | Gateway Agent | 保留轮询与 SSH 转发，逐步替换为 Rust 常驻 Agent |
| 新建 `desktop/` 或 `src-tauri/` | Desktop Shell | Tauri 2，托盘、单实例、快捷键、更新 |
| cc-gui `src-tauri/src/engine/` | Provider Adapters | 按引擎分模块，统一事件、历史、发送、打断 |
| cc-gui `src-tauri/src/terminal.rs` | PTY Runtime | portable-pty，PTY 生命周期和释放 |
| cc-gui `slash_commands.rs` | Slash Catalog | 扫描原生 commands/skills，不重写语义 |
| Codeg `parsers/` | Native Session Parsers | 只读解析各 CLI 原生历史，不抢写锁 |
| Codeg `acp/delegation/` | Mentions/Delegation | 借鉴异步委派、父子关系、结果回收，自己实现传输 |
| Codeg `work_task/` | Worktree Orchestrator | 借鉴任务队列、Worktree、合并和清理状态机 |
| Herdr 后台服务器 | PTY Server | 借鉴客户端分离、pane 状态、session snapshot |

硬性约束：

1. 不把 ACP 作为跨主机传输。ACP 先只用于本机 Agent，跨主机由自己的 Host Agent 负责。
2. 不复制 Codeg 的 ACP 核心和 `codeg-mcp` companion。它们与 Codeg 的数据库、MCP 注入和进程生命周期强绑定。
3. 不复制整个 `~/.codex`、`~/.claude` 做认证同步。SecretBundle 只同步显式选择的凭据。
4. 不让 Web 客户端持有 SSH 私钥。SSH 只存在于 Gateway 或 Host Agent。
5. 不为每条会话启动独立 app-server 或浏览器进程。终端和 PTY 必须按会话生命周期释放。

### 9.3 与开发文档的分工

- 本文件定义用户需求、架构边界、权限语义和产品取舍，是实现时的产品规范。
- `docs/development-plan.md` 是唯一的工作包、任务清单、依赖和验收标准来源。
- `docs/progress.md` 记录当前里程碑、进行中任务、已完成项、阻塞和下一步。
- `docs/development-master-prompt.md` 是启动新开发会话时使用的完整提示词。
- `docs/adr/` 记录影响架构或用户体验的后续决策；参考工具资料只提供实现线索，不构成需求。
  - 原生项目管理（Markdown / GitHub `gh` CLI 双模、`plan` 一级域与工作区/Worktree 耦合）见 [ADR 0029](adr/0029-native-project-management-and-worktree-coupling.md)。
  - 第二轮项目管理升级（稳定引用、字段唯一写入方、OKR / Run / Artifact、无损 Markdown、版本兼容与回滚）见 [ADR 0030](adr/0030-second-wave-project-management-contract.md)。

项目管理第二轮的稳定身份与事实源边界：

- 逻辑 `projectId` 始终是创建时生成的不透明 UUID，不从名称、路径、Git remote 或 GitHub 仓库推导。`.sovrel/project.yaml` v2 保存可迁移的项目目标、领域与文档路径，SQLite 只保存运行配置和绑定。
- WorkItem 的正文、DoD 与生命周期状态只由当前 Tracker 写入；GitHub Projects 只拥有排期/看板字段，不得回写 Issue 正文。Markdown 晋升到 GitHub 只写一次本地 `githubIssue` 映射。
- WorkItem 引用只在项目内唯一；跨项目依赖必须使用包含 `projectId` 的版本化 JSON tuple。任务状态、运行状态、KR 测量和人工验收是四类独立事实。
- v1 `.sovrel/pm.json` 与旧六状态保持可读。旧项目打开零写入；升级、外部修改冲突和回退都必须显式预览与确认，不发隐式写入或自动重放。

### 9.4 第一阶段不做什么

- 不做自由群聊式多 Agent 拓扑。
- 不做云端模型代理或 token 转售。
- 不做每台开发机的完整安装器，单主机 Gateway 优先。
- 不做通用 SSH 终端管理器，终端只作为会话附属能力。
- 不做 Codeg 式 ACP 全量兼容，首批只做三个 Provider。
- 不把浏览器开发环境当作桌面系统能力的完整验收。
- 不以“支持更多 CLI”替代项目、会话生命周期和 Gateway 的基础体验。

## 10. 风险与已确认决策

### 风险

1. Provider 协议和 CLI 行为变化快，统一能力必须允许只读或部分控制，不能假设所有 CLI 一致。
2. 原生写锁和 owner 冲突仍由 Provider 决定；工作台必须显式显示 owner，不能伪称可控。
3. Claude 等交互式 CLI 的 PTY 控制需要实机验证，不能把屏幕输出误当成结构化会话协议。
4. ACP 能改善结构化适配，但不解决跨主机传输、权限收敛和任务调度；它只能是可选 Adapter。
5. Node Hub 与 Rust 核心并存期间会增加进程和内存，需要明确每个模块的迁移退出条件。
6. Gateway 持有 SSH 能力；云端控制面、桌面 App 和 Gateway 的身份及网络边界必须在部署前明确。
7. 跨 CLI 写权限必须由独立工作区和执行层限制，不可仅依赖短期令牌或 UI 状态。
8. Tauri 的 Linux/macOS WebView、媒体、字体和终端行为存在平台差异。
9. 服务映射的 Cookie 域、CSP、WebSocket 与同源风险需要逐应用验证。
10. 长会话、视频和终端会放大内存；目标值需在明确硬件基线下测量，不凭空作为承诺。

### 已确认（截至 2026-11-28）

1. 部署形态：单主机 Gateway。一台常驻主机持有 SSH 配置，串联所有开发机，手机只连这台主机。
2. 首批 Provider：Codex、Antigravity AGY、Claude Code 三个。Codex 和 AGY 做完整读写，Claude 先只读发现再接 PTY 控制。
3. 配置同步：包含凭据。使用 SecretBundle，端到端加密，Hub 只存密文，按 Provider 和 Host 单独授权，不复制整个 home。
4. `@` 权限：默认只读。只有用户显式发起委派时，才生成短期写令牌，范围限定在被委派的会话或子任务。
5. 外壳方向：Tauri 2 + Rust 核心，Node sidecar 只作为第一阶段过渡。
6. 迁移策略：首版复用 Node Hub/Agent；Rust 模块迁移必须由性能、可靠性或系统集成证据驱动，逐模块进行并保持 API 契约，不按固定 WP 序号重写。
7. 左侧导航：项目优先；Host 与 Provider 作为会话属性、筛选和执行位置。
8. 跨 CLI fork：创建附带来源链接的上下文分支；原生 fork 只用于同一 Provider 支持的场景。
9. Windows App：负责启动和管理单主机 Gateway，Gateway 生命周期不绑定窗口是否打开。
10. 开发体验：共享 React UI；浏览器与 Tauri 开发模式热更新，安装包只做里程碑验收。

### 后续需要确认

1. 手机入口是否需要可安装 PWA；首版先保证响应式网页访问。
2. 服务映射是否强制子域名，还是保留路径前缀作为本地兜底。
3. 凭据同步默认关闭还是每个 Host 首次使用时显式开启；设计建议显式授权。
4. Gateway 与当前腾讯云 Hub 的首版部署关系，以及远程入口使用直连、用户自管隧道还是 Relay。

## 11. 一句话总结

把“远程监控 Codex”升级成“多 CLI 原生会话的统一工作台”：桌面端聚合执行，网页端负责远程，Hub 只做索引和路由，原生工具继续拥有会话和认证。T3 Code 的能力值得借鉴，但它暴露的会话生命周期问题必须在第一版架构里解决。
