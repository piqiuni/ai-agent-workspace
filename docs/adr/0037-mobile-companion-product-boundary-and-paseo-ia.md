# ADR 0037: Sovrel Mobile 产品边界与 Paseo 式信息架构

- Status: Accepted
- Date: 2026-12-19
- Work package: M13 / Issue #387
- Related ADRs: [0017](0017-acp-adapter-and-gateway-worker-dispatch.md)、[0018](0018-remote-entry-security-posture.md)、[0019](0019-worker-apply-safety.md)、[0022](0022-task-retry-boundary.md)、[0023](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md)、[0028](0028-usage-analytics-quota-and-mobile-usability.md)
- 后续合同：[ADR 0038](0038-mobile-remote-protocol-and-write-safety.md)、[ADR 0039](0039-mobile-device-trust-ssh-e2ee-relay-and-push.md)、[ADR 0040](0040-direct-model-gateway-and-agent-tool-boundary.md)

## Context

当前 `web/` 是桌面、浏览器和 PWA 共用的 React UI。移动端通过断点隐藏
Activity Bar、显示底部 `会话 / 编排 / 节点 / 审批 / 更多` 五键导航，并补充
安全区、软键盘和触控尺寸适配。它证明现有控制面能够被手机访问，但其本质仍是
桌面信息架构的响应式版本：

1. `编排`、`节点`等桌面配置域占据手机一级导航，而移动使用最频繁的
   “正在运行什么、哪里需要我处理、继续一个会话”没有成为首要组织方式。
2. 桌面分栏、Inspector 和复杂表单需要压缩进手机窄屏，容易形成多层抽屉和
   高密度工具栏。
3. PWA 无法稳定提供后台推送、原生安全存储、系统分享、相机/文件选择和完整
   的后台唤醒体验；浏览器存活轮询不能替代原生推送。
4. M13 已确认要交付独立的 iOS/Android 原生 App，同时支持 SSH 直连和
   Relay，并让 Windows 通过自定义 URL/Key 提供 Direct Model 能力。

桌面端的 Paseo 式工作空间导航值得保留：用户先选择 Host 下的工作空间或
Worktree，再在单一会话舞台处理 Transcript、Composer 和 Inspector。移动端
应继承这种“工作空间优先、会话为舞台”的结构，而不是复制桌面的全部入口、
双分屏或配置表单。

Paseo 的另一个有效边界是客户端与执行环境分离。Sovrel Mobile 不是新的
Agent Runtime，不在手机上执行 CLI、项目代码或模型进程；它连接 Windows
Sovrel Gateway，再由 Gateway 使用其本机 Provider、SSH Host、工作区和
Direct Model 能力完成任务。

本 ADR 只冻结产品定位、移动信息架构、功能分层和可测状态。移动线协议由
ADR 0038 定义，设备身份/SSH/E2EE/Relay/推送安全由 ADR 0039 定义，模型端点
与工具 Agent 边界由 ADR 0040 定义。

## Decision

### 1. 产品定位：原生远程伴侣，不是桌面缩小版

Sovrel Mobile 的正式定位是：

> 连接到已配对 Windows Sovrel Gateway 的原生移动伴侣，用于随时发起工作、
> 处理需要注意力的请求、查看运行状态、继续会话，并在授权边界内批准或停止
> 操作。

移动端遵守以下边界：

1. **Gateway 是权威控制面。** 会话、审批、任务、模型调用、文件、服务、SSH
   Host 和项目状态均由 Gateway 及其负责的 Host 持有。
2. **手机不执行任务。** 手机不运行 Codex、Claude、AGY、Node Gateway、
   开发服务或模型权重；即使 Gateway 不可达，手机也只能读取明确标记的缓存
   或保存本地草稿。
3. **手机不直接连接开发机。** SSH/Relay 是手机到 Windows Gateway 的路由，
   不是替代 Windows 的现有 Host 管理。Gateway 继续决定如何通过本机或 SSH
   Host 执行任务。
4. **原生 App 与 PWA 并存。** 现有 PWA 继续作为无需安装的网页入口和桌面
   Web UI 的响应式验证载体；微信内或临时浏览器访问也可落入现有网页。新
   App 不要求现有 PWA 模拟原生导航，也不把 PWA 作为原生页面的 WebView 壳。
5. **数据模型不以显示名称作为身份。** Gateway、Host、Workspace、Session、
   Run 和 Attention Item 都使用 Gateway 暴露的不透明稳定 ID。名称、路径
   基名和模型名只作展示，可由 Gateway 本地化或脱敏。
6. **配置模型允许多个已配对 Gateway，但每次浏览只属于一个选中的 Gateway。**
   不同 Gateway 的会话、任务和未读不能被静默合并。MVP 可以一次只显示一个
   Gateway 的完整工作区，但状态和路由从第一天按 Gateway 身份分区。

### 2. 领域术语

| 术语 | 含义 | 手机端关系 |
| --- | --- | --- |
| Paired Gateway | 已通过显式配对获得能力和设备授权的 Windows Sovrel Gateway | 手机选择一个 Gateway；身份来自密钥和稳定 ID，不来自地址或名称 |
| Execution Host | Gateway 背后真正运行工作的本机或远程 Host | 在 Workspace/会话中作为来源展示；手机不直接连接它 |
| Route | 手机到 Gateway 的数据通道，如 SSH Direct 或 Relay | 独立于 Execution Host；当前数据连接同一时刻只使用一个 Route |
| Push Route | 系统后台唤醒手机的通知路径，可选依赖 Relay | 可以与当前数据 Route 不同；通知只携带不透明意图 |
| Workspace | Host 上被管理的工作空间或 Worktree | 手机展示安全标签和状态；不把原始绝对路径当作稳定身份或主文案 |
| CLI Session | 由 Codex、Claude、AGY 等原生 CLI/Provider 拥有或控制的会话 | 手机按 Provider capability 读取、发送、打断或审批；不得伪造 Provider 能力 |
| Direct Assistant | Gateway 管理的通用模型聊天会话，不等同于编码 Agent | 手机选择 Windows 上配置好的模型/助手并聊天；模型 Key 和 URL 不下发手机 |
| Run | 正在执行、等待审批、排队、失败或未知的任务/委派投影 | 手机以只读状态和明确允许的操作呈现，不成为运行时句柄 |
| Attention Item | 审批、用户输入、失败、完成或其它需要用户注意力的项目 | 由 `Inbox` 统一消费；状态和可执行动作来自 Gateway |

尤其不能把 `Route`、`Host` 和 `Provider` 混为一谈：

```text
Phone
  └─ Route: SSH Direct / Relay ──► Paired Windows Gateway
                                      ├─ Local Host ── Codex / Claude / AGY
                                      ├─ SSH Host A  ── native sessions
                                      └─ Direct Model endpoint
```

### 3. 产品原则

1. **先回答“发生什么”，再提供管理。** 首页默认突出运行中、等待审批、
   未读和失败，不用节点遥测或插件配置抢占手机一级导航。
2. **会话是单焦点舞台。** 一个手机屏同一时刻只有一个主任务表面；不发散为
   桌面式嵌套分栏。
3. **能力驱动 UI。** Gateway 通过版本化 capability inventory 声明可用域和
   动作。App 不根据版本号、URL、Provider 名或本地猜测推断能力。
4. **原生优先。** 使用系统导航栈、返回手势、动态字体、无障碍标签、系统
   分享/文件选择、安全区、原生推送和平台安全存储，不把网页控件装进壳中。
5. **失败诚实。** `offline`、`empty`、`unknown`、`unsupported`、
   `permission-denied` 和 `stale` 是不同状态，不能合并成一个空列表或错误
   Toast。
6. **写操作不做乐观结论。** 可以显示“提交中”，但接受、拒绝、过期或未知必须
   由 Gateway 回执确定。按 ADR 0022，失败或未知操作不提供通用重试。
7. **高敏信息留在 Gateway。** 手机不配置模型 API Key、SSH 私钥、Host 凭据、
   SecretBundle 或任意本地路径；Direct Assistant 只展示安全模型名称、能力和
   是否已配置。
8. **移动端不是另一个业务实现。** 移动协议适配 Gateway 现有域服务；不能为
   App 复制一套会话、审批或 Provider 语义。

### 4. 应用壳与导航

#### 4.1 一级导航

手机主壳使用四个长期目的地：

| 顺序 | 目的地 | 职责 | 不负责 |
| --- | --- | --- | --- |
| 1 | **Work（工作）** | 默认首页；Gateway 状态、搜索、Paseo 式 Host/Workspace 树、会话和工作入口 | 全局配置、遥测详情 |
| 2 | **Inbox（收件箱）** | 审批、用户输入、失败、完成等 Attention Item | 全局运行控制台 |
| 3 | **Runs（运行）** | 运行中任务、排队、委派与 Swarm 的状态投影 | 通用任务重试、复杂编排编辑 |
| 4 | **More（更多）** | 用量、模板、服务/产物入口、外观语言、配对 Gateway 与诊断 | 密钥、SSH、模型端点或插件安装配置 |

底部导航只表达长期目的地。**新建任务**是突出显示的主要动作，不作为一个
持久 Tab：它在 Work 顶栏提供明确按钮，并通过模态/半屏路由打开；进入会话后
也可在目标工作区内新建任务。该动作不改变当前四个 Tab 的选中状态。

`Nodes`、`Orchestrate` 和 `Extensions` 不原样成为手机一级 Tab。节点遥测、
适合移动端查看的编排摘要和插件投影按下列规则进入：运行状态进入 `Runs`，
只读用量/服务/模板进入 `More`，轨道会话进入 `Work`；复杂配置留在 Windows。

#### 4.2 导航栈和恢复

每个 Tab 拥有独立导航栈并恢复上次选择，但跨 Tab 切换不能偷偷转入另一个
Tab 的深层栈。系统返回手势先关闭最上层模态/Sheet，再弹出当前 Tab 栈；栈根
再返回才把 App 切到后台。外部 Deep Link 可以显式选择目标 Tab 和对象。

App 启动顺序为：

1. 读取本地 Gateway 索引、设备身份存在性和非敏感 UI 偏好；
2. 恢复上次 Gateway 和 Route 偏好，但不恢复任何“已提交”本地写操作；
3. 完成认证、协议握手和 capability 协商；
4. 拉取根导航所需的权威摘要；
5. 只有 `ConnectionPhase=ready` 后才开放已存在会话的写入口。

无已配对 Gateway 时进入连接向导，不展示伪造空工作区。有已配对 Gateway 但
当前离线时，可进入相应 Tab 查看明确标注 `cached at` 的只读快照；“新建任务”
只允许保存本地草稿，不自动排队发送。

#### 4.3 可测路由

实现可以采用 Expo Router 或等价原生路由，但语义路由必须稳定：

| 语义路由 | 内容 | 进入约束 |
| --- | --- | --- |
| `connect` | 添加、选择、诊断已配对 Gateway | 任意未连接状态可用 |
| `work` | 工作首页 | 已选 Gateway；可离线读缓存 |
| `workspace/:workspaceId` | 一个 Workspace/Worktree 的会话与新建入口 | ID 必须属于当前 Gateway |
| `session/:sessionId` | CLI 或 Direct Assistant 的单焦点会话舞台 | ID 与类型来自 Gateway，不由 App 猜 |
| `session/:sessionId/changes` | 变更 Inspector Sheet | capability 和对象权限允许 |
| `session/:sessionId/terminal` | 终端 Inspector | 仅显式开放；MVP 不假定可写 |
| `session/:sessionId/preview` | 产物/服务预览 | 使用 Gateway 授权引用，不接受任意 URL |
| `session/:sessionId/orchestration` | 委派/Worker/Swarm 摘要 | 只读投影或显式 allowed action |
| `inbox` | 注意力列表 | 已选 Gateway；可读缓存 |
| `runs` | 运行/任务投影 | 已选 Gateway |
| `more` | 低风险设置与辅助入口 | 已选 Gateway |
| `compose` | 新建任务或 Direct Assistant 会话 | 已连接时可发送；离线只保存草稿 |

URL/Universal Link 中只允许 Gateway 选择提示和不透明对象 ID，不携带密码、
token、模型 Key、文件绝对路径或审批正文。目标不存在、已过期或不属于当前
Gateway 时显示明确失效页并回到对应根页，不向错误 Gateway 发送请求。

### 5. Paseo 式 Work 页面

Work 继承桌面 Paseo Rail 的“Host → Workspace/Worktree → Sessions”心智，
但按手机宽度压缩为可搜索的分层列表：

```text
[ Gateway ] [ Route/health ]                  [Search] [+ New]

Needs attention
  ⚠ Approval needed · workspace label · session title
  ● Running · workspace label · session title

Projects / Hosts
  Host or Project label                  online · 2 running
    Workspace / Worktree              1 running · 1 pending
      Session title                    AGY · waiting approval · 2m
```

规则：

1. Work 顶部显示当前 Gateway 和 Route 健康摘要。`SSH`/`Relay` 是连接属性，
   不要求用户每次选择或手工输入路径。
2. Host/Workspace 分组是可折叠的。先显示显式纳管且有活动的工作空间；归档、
   子 Agent、未纳管目录按需展开，避免把派生和离线条目灌进主列表。
3. 每个会话行最多呈现安全的标题、Provider 标识、生命周期和必要注意力状态。
   计数按实际可见行聚合，不能用旧快照构造“假运行数”。
4. 搜索默认在当前 Gateway 范围内；过滤条件由服务端 capability 支持。搜索
   失败与“零结果”分开显示。
5. 点击 Workspace 进入工作空间栈，点击 Session 直接进入会话舞台。没有
   “打开历史中所有子代理并在手机平铺”的默认行为。
6. 活动/待审批项可在顶部 `Needs attention` 区置顶，但它们仍链接到唯一权威
   对象，不能复制成第二个可操作条目。

### 6. 会话舞台

#### 6.1 结构

会话页是手机端最高优先级的工作表面，保持单焦点：

```text
[Back] [Workspace / session title] [Provider] [Route]
────────────────────────────────────────────────────────
Transcript
  用户/助手/推理/工具调用/Diff/媒体
  Approval banner（如有）
────────────────────────────────────────────────────────
Composer / Send / Stop / Attachments
```

顶部只保留会话识别、状态和进入 Inspector 的必要入口。Provider 模型、权限
级别、推理强度等会变化且低频的设置放在 Composer 的紧凑选择 Sheet，不在
顶栏横向堆满 chips。

#### 6.2 Transcript 和 Composer

1. Transcript 支持流式更新、长会话按需加载、跳到最新和失败后受控重连；
   不能在每次增量时重绘整段历史或不断改写用户滚动位置。
2. 工具调用、命令输出和推理采用折叠摘要，展开后局部滚动。代码、表格和
   Diff 可以在自身容器横向滚动，不能扩大整个页面宽度。
3. Composer 贴近软键盘和安全区，维持发送/停止主操作、附件与语音等已完成
   capability；失败发送保留新输入，不能静默清空。
4. `send`、`steer`、`interrupt`、附件上传和权限变更只能显示 Gateway 明确
   允许的动作。`linked-readonly`、外部 owner、过期审批或离线会话不能因有
   一个同名按钮而变得可写。
5. 写操作进入 `submitting` 后保留在原来的会话上下文。重连、切 Route 或
   重启 App 不自动重发；如果回执丢失，展示 `outcome-unknown` 和“检查原始
   会话/新建任务”的人工路径。

#### 6.3 移动 Inspector

桌面四合一 Inspector 仍保持语义一致，但在手机端改为一次只显示一个的
`Sheet` 或独立子路由，不压缩为并排栏：

- **Changes**：变更摘要、Diff 和产物；MVP 之外的复杂对比仍可留在桌面。
- **Terminal**：先支持只读运行输出或明确受限的附属视图；完整 PTY 输入只在
  专门的安全、键盘和无障碍验收后开放，不能因为协议可复用就默认暴露。
- **Preview**：图片、文档、媒体和授权服务预览；不接受任意 URL。
- **Orchestration**：当前会话相关委派、Worker 或 AGY Swarm 的只读摘要和
  Gateway 声明的安全动作；完整编排编辑留在桌面。

打开 Inspector 不改变会话所有权，也不隐式启动 Provider RPC。关闭 Sheet
回到原滚动位置和 Composer 草稿。

### 7. Inbox：注意力优先

Inbox 只呈现 Gateway 生成的 Attention Item，不把原始事件流直接变成用户任务：

| 项目类型 | 列表重点 | 可用动作 |
| --- | --- | --- |
| Approval | Host/会话、命令/变更摘要、风险、创建时间、过期状态 | 仅显示 `allowedActions` 中的 approve/deny 等显式动作 |
| User Input | 请求类型、所有必填字段、是否可取消 | 提交表单、显式取消或返回原会话 |
| Failure | 失败阶段、用户可理解的错误和可执行出口 | 打开原会话/新建任务；不提供通用重试 |
| Completion | 完成对象、来源和摘要 | 打开原会话或标记已处理（如服务端支持） |
| Unknown | 结果未知的原因和影响 | 检查原会话、查看操作回执；绝不自动重放 |

审批和用户输入必须重新读取服务端最新状态；重复或过期提交以最新回执替换
本地 pending，不伪装成功。高风险动作可以要求应用内确认或平台生物验证，
但生物验证是本地提升门槛，不替代 Gateway 授权。MVP 不在系统通知按钮中
直接批准或拒绝；通知点击只打开 App 并定位到可重新核对的 Inbox 项。

### 8. Runs：状态投影而不是移动编排器

Runs 聚合 Gateway 已拥有的运行与任务投影：运行中、排队、等待审批、失败、
`outcome_unknown`、离线 Host、委派和只读 Swarm 摘要。每行必须能区分
“任务状态”和“Host/Route 可达性”。

- 可点击进入原会话或任务详情；操作只来自服务端 `allowedActions`。
- 不提供通用 Retry，不重置旧执行身份，不把离线 Host 变成可重试任务。
- 完成、失败和未知是非终态/终态的不同语义，不能共用绿色完成样式。
- 手机不承担多 Agent 编排图的完整创建和编辑；高级配置、依赖编辑和批量
  调度留在桌面。

### 9. More：低风险辅助入口

More 收纳不需要常驻底部导航的内容：

- 用量与额度摘要、诚实计费来源和未定价提醒；
- Prompt 模板、已保存输入和可在手机安全使用的小型偏好；
- 经授权打开的服务/产物入口及其状态；
- 已配对 Gateway 列表、Route 诊断、版本兼容信息、设备指纹；
- 主题、语言、字号、触觉反馈、崩溃与诊断信息和“本机解除配对”。

以下项目保持 Windows 端 authority，不在手机编辑：模型 Base URL/API Key、
SSH Host/私钥/known_hosts、SecretBundle/Profile 原值、Provider 登录凭据、
插件安装/权限、任意文件路径、完整终端默认设置、Worktree merge/apply/push
以及可导致不可逆外部副作用的系统配置。

手机可以查看模型档案的安全名称、来源和 capability，但不能取得端点 Key；
Direct Assistant 的工具能力必须先由 Windows 配置并在会话创建前明确展示。

### 10. 新建任务与 Direct Assistant

主要动作 `New` 打开相同的创建流程，先选择目标，再选择执行类型：

1. 选择当前 Gateway 下已纳管 Workspace；没有工作区时只显示 Windows 端建议
   的受控入口，不提供任意路径输入。
2. 选择 **CLI Session**（Gateway 已探测的 Codex/Claude/AGY）或 **Direct
   Assistant**（Windows 已配置的模型/助手）。
3. 只展示 Gateway 声明的 provider/model/权限/工具 capability。普通模型档案
   显示 chat-only 或 tool-capable 徽章；不支持工具的模型不能被描述为可
   修改项目的 Agent。
4. 输入提示词和允许的附件，确认目标后由一个带操作 ID 的请求提交。
5. 离线时只提供“保存草稿”。草稿恢复后仍需用户明确提交；发送失败保留
   输入，不建立自动离线发送队列。

CLI Session 与 Direct Assistant 可以在 Work/Transcript 中共享阅读和 Composer
体验，但拥有不同类型、所有权和能力；UI 不能把 Direct Assistant 的本地聊天
记录伪装成原生 CLI 会话，也不能把普通聊天默认升级为拥有 Windows 工具的
Agent。

### 11. 功能分层

| 能力 | Native MVP | 后续原生扩展 | 仅桌面端 |
| --- | --- | --- | --- |
| 二维码配对、Gateway/Route 选择、重连和诊断 | ✓ | | |
| Work 工作空间树、CLI 会话列表与实时 Transcript | ✓ | | |
| 会话发送、停止/打断、附件与语音输入 | ✓ | | |
| Inbox 审批、用户输入、失败/完成/未知 | ✓ | | |
| Direct Assistant 选择模型、流式聊天、取消与恢复 | ✓ | | |
| 原生推送、安全 Deep Link、有限离线只读与草稿 | ✓ | | |
| 变更摘要、Diff、媒体产物和服务预览 | | ✓ | |
| Runs、任务中心、委派与 Swarm 只读投影 | | ✓ | |
| 用量/额度、模板、轻量设置 | | ✓ | |
| 只读终端监视；经验证后的受限终端输入 | | ✓ | |
| 模型端点 URL/Key、SSH/Key、Profile/SecretBundle、插件安装 | | | ✓ |
| 完整多 Agent 编排编辑、Worktree merge/apply/push | | | ✓ |
| 任意文件系统浏览、系统级 Host/服务配置、不可逆管理操作 | | | ✓ |

“后续”不是空缺承诺：每个单元仍须由能力合同、后端安全边界和独立 Issue
授权后才能进入 App。“仅桌面端”不是禁用远程查看，而是其修改权威和高风险
配置不在手机执行。

### 12. 状态模型

#### 12.1 连接状态

`ConnectionPhase` 至少包含：

`no-gateway | unpaired | connecting | authenticating | ready |
reconnecting | offline | auth-rejected | revoked | incompatible |
suspended`

Route 列表、当前 Route 和 Push Route 分开建模。App 不能仅凭“最后一次 HTTP
请求成功”显示 `ready`。SSH/Relay 可切换，但只有完成新的认证、协议握手、
capability 协商和核心快照后，工作页才恢复写能力。存在进行中或未知写操作时
禁止自动换 Route，详见 ADR 0038/0039。

“Gateway 离线”“某个 Host 离线”“Provider 不可用”是三个不同事实，必须分别
显示其影响范围。

#### 12.2 内容状态

每个域/对象显示：

`loading | ready | empty | stale-cache | resync-required | error |
permission-denied | unsupported`

- `empty` 只在已成功得到权威空结果时出现。
- `stale-cache` 必须带缓存时间并禁用依赖新状态的写操作。
- `resync-required` 表示游标已失效，先拉取新快照再继续订阅，不补猜丢失事件。
- `unsupported` 表示 Gateway/Provider 明确没有该 capability。
- 整域不支持时不生成虚假导航；对象级动作不允许时使用禁用及原因，而不是
  隐藏到用户无法理解为何不能操作。

#### 12.3 操作状态

写操作至少区分：

`idle | submitting | accepted | rejected | stale | outcome-unknown`

`accepted` 只表示 Gateway 接受了请求，不自动等于后台任务完成。
`rejected` 显示稳定错误原因。`stale` 重新读取对象。`outcome-unknown` 不提供
通用重试，也不通过刷新把状态改成成功；原 operation ID 只可作为只读
`operation.status` 的核对键，任何新的用户写意图都必须创建新 operation ID。

#### 12.4 后台与恢复

App 在后台不承诺保持 SSH、WebSocket 或 SSE 常驻。手机挂起后由 Push Route
唤醒，前台恢复时重新认证、核对 capability、恢复游标或执行 resync。所有
通知副文本使用不透明摘要，完整正文只在认证后的 App 内读取。

### 13. 平台、无障碍与资源约束

1. iOS 与 Android 同时维护同一信息架构和业务合同，但使用各自导航、返回
   手势、权限弹窗、文件选择器、分享面板和推送交互，不强迫一个皮肤完全
   相同。
2. 触控主目标遵循至少 44×44 pt/CSS px 的基线，Android 可遵循更宽裕的
   Material 建议；系统安全区、刘海、键盘和横竖屏不能遮挡 Composer 或主
   操作。
3. 文本支持系统动态字体并在极端字号下换行或重排；标题、chip 和按钮不得
   以截断掩盖核心状态。所有图标按钮具有可读名称，状态除颜色外还有文字或
   图形，满足 VoiceOver/TalkBack 与 WCAG AA 对比度基线。
4. 减少动态效果设置生效；流式文本、展开/收起和 Sheet 不以高成本动画阻塞
   输入。
5. 前台只为当前可见会话和用户明确保持的对象订阅高成本流；切到后台不靠
   轮询伪装常驻。图片/媒体有大小上限、缩略图和按需加载，搜索/列表对长
   会话和大量 Workspace 使用虚拟化或有界分页。
6. 手机缓存只保存完成该屏幕需要的脱敏投影，不保存模型 Key、Provider
   凭据、任意绝对路径或完整敏感日志，并提供清除入口。

### 14. 可测验收合同

后续工程与真机 Issue 至少验证：

1. **主流程：** 已配对 Gateway 可从 Work 在两跳内打开一个活动会话；根 Tab
   可在一跳内到达 Inbox 与 Runs；新建入口从任一主根页进入不超过两跳。
2. **唯一权威：** 离线、缓存、重连或无障碍朗读都不会生成本地审批结果、
   “已完成”会话或可重试的未知操作。
3. **能力与权限：** Gateway 移除 capability 后，不支持域不生成假入口；
   对象级权限变化后旧按钮立即按新快照降级，服务端仍为最终裁决者。
4. **状态矩阵：** Work、会话、Inbox、Runs 和 More 在 loading、empty、
   stale、unsupported、permission-denied、offline 与错误下均有一致、可操作
   且不误导的呈现。
5. **移动可用性：** 在 iOS 与 Android 手机尺寸、最小/最大动态字体、软键盘
   打开、浅/深主题及横竖屏下无关键控件遮挡、无根级横向溢出、主要目标满足
   触控和无障碍要求。
6. **通知安全：** 推送正文不包含提示词、文件、路径或审批 payload；点击通知
   只打开已认证并重新核对的 Inbox/会话目标；过期或跨 Gateway 目标安全回落。
7. **原生边界：** 首版核心流程不依赖内嵌桌面 Web UI；PWA 继续工作，但不是
   原生页面或原生验收的替代品。
8. **真机分离：** 自动化测试证明路由/状态/无障碍合同；真实后台挂起、推送、
   相机/文件、安全存储、TestFlight/App Store 与 APK/Google Play 由独立
   Acceptance Issue 验证。

### 15. 非目标与拒绝方案

- **拒绝 WebView 外壳。** 把现有 PWA 装入 Capacitor/Tauri WebView 虽能较快
  打包，但仍保留桌面缩窄布局和 Web 生命周期，不能解决本 ADR 的手机信息
  架构问题。
- **拒绝桌面等比缩小。** 不在手机复制 48px Activity Bar、双分屏、四列
  Inspector 或全量设置表单。
- **拒绝手机直接执行 Agent。** 不把模型 Key、项目凭据或 CLI 进程迁移进
  App，避免形成第二个执行事实源。
- **拒绝自动离线队列与通用重试。** 和 ADR 0022 一致，自己的写操作可能未知
  时只能检查或显式发起新任务。
- **拒绝通知按钮直接批准。** 通知内容可能已过期或被转发；MVP 必须先进入
  App 重新读取权威状态。
- **拒绝以 PWA capability 清单替代原生目标。** PWA 是兼容入口，不作为
  Native MVP 必须“逐像素一致”的约束。

## Consequences

### 正收益

- 手机端围绕“工作空间、会话、注意力、运行”形成简单而稳定的单焦点模型，
  不把桌面每个管理页面搬进 App。
- 所有平台共享同一 Gateway 权威和协议；CLI Session、Direct Assistant、
  Approval 与 Push 可复用安全、恢复和权限语义。
- 明确区分 Native MVP、后续能力与桌面专属配置，控制 iOS/Android 双平台
  首版范围，同时不关闭功能演进。
- 对离线、未知、不支持、权限不足和后台恢复的诚实建模，减少假成功、重复
  写操作与用户误判。

### 代价与约束

- 原生 App 与 Web 可以共享类型、DTO、校验和纯模型，但不共享 DOM/CSS 组件；
  iOS/Android 仍是新的 UI 和交付表面。
- Gateway 必须补充 capability、面向移动阅读的投影与状态摘要；移动端不能
  靠抓取桌面 HTML 或拼接 `/api` 路径生存。
- 为了保持手机轻量，一些用户熟悉的桌面入口要迁入 More 或继续留在 Windows；
  产品文案必须说明“在哪里可做”，而不是在手机提供无效按钮。
- 推送、SSH/E2EE Relay、Direct Models 与后台生命周期需要 ADR 0038–0040
  的独立安全合同，本 ADR 不替代它们。

## 后续决策边界

1. 最低 iOS/Android 系统版本和具体 Expo/native build 约束由移动技术与发布
   Issue 决定，不改变本 ADR 的页面合同。
2. 平板双栏只可在不改变四个目的地、单 Gateway 范围和状态语义的前提下演进；
   不作为首版手机流程前置条件。
3. 终端是否允许手机写入、哪些 Snapshot/Artifact 可在手机长期缓存，以及
   Direct Assistant 的完整工具 Agent 权限，均由后续 ADR、安全审查和真机
   验收决定。
4. 首个实现 PR 可以先把页面做成 Paseo 式原生壳和受控模拟状态；真实连接、
   推送和写操作必须等待 ADR 0038–0040 与对应基础 Issue 完成。
