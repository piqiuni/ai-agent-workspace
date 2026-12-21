# ADR 0040: Direct Model Gateway、助手与工具 Agent 边界

- Status: Accepted
- Date: 2026-12-19
- Work package: M13 / #390
- Extends: ADR 0017、ADR 0019、ADR 0022、ADR 0024、ADR 0028
- Related: ADR 0037、ADR 0038、ADR 0039

## Context

Sovrel 当前有两类模型能力，但都不能承担“配置 URL 和 Key 后直接使用任意模型”的产品目标：

1. Codex、Claude Code 和 AGY 是拥有各自会话、认证、工具和权限语义的 **CLI Provider**。现有 `ProfileV1` 明确只允许 `codex`、`agy`、`claude-code`，并把 `apiKey`、token、Cookie 和私钥列为禁止同步的 authorization 字段（ADR 0024）。
2. Image Studio 已支持 OpenAI-compatible 与 Gemini 图像端点、自定义 URL、加密 API Key、掩码提示和错误脱敏，但其数据模型、参数和生命周期都只服务图像生成，不能直接当作通用聊天数据库。
3. 当前用量账本只认识 `codex`、`claude-code`、`agy` 和 `delegation`，无法诚实归属任意模型端点；任意 Provider 名或 Key 也不能写入 CLI Profile。
4. 手机与 Relay 不应持有模型凭据。模型请求必须由 Windows Gateway 发起，手机只选择公开的模型/助手并发起聊天；长回答由 Windows 持有，手机断线不能变成第二次计费调用。
5. “聊天模型”和“能使用 Windows 能力完成任务”不是同一权限级别。一个兼容 Chat Completions 的端点不因此获得文件、命令或网络工具；只有能力明确支持、经用户授权并进入受控 Agent Runtime 的模型才能执行工具。

本 ADR 冻结 Windows Direct Model Gateway 的领域实体、凭据边界、适配器能力、调用与重试语义、用量口径、移动投影、工具 Agent 权限和验收门禁。它不规定 UI 视觉，也不改变现有 CLI Provider 的原生协议。

---

## Decision

### 1. 领域边界与命名

新增独立的 `modelGateway` 领域，不复用、扩展或改写 CLI Provider 的类型和 `profiles` 表。

| 对象 | 身份示例 | 职责 | 明确不负责 |
| --- | --- | --- | --- |
| `ModelEndpoint` | `me:v1:<uuid>` | 一个模型 API 地址、协议、认证、模型目录和能力策略 | CLI 会话、工具权限、聊天历史 |
| `ModelCredential` | 绑定 `endpointId` 的版本化密文 | API Key/静态认证头的本地加密存储与轮换 | 跨设备同步、SecretBundle 解包 |
| `ModelRef` | `(endpointId, modelId)` | 某端点下一个可调用模型及其观测能力 | Provider CLI 身份 |
| `AssistantProfile` | `as:v1:<uuid>` | 系统提示词、默认模型和生成参数 | 工作区、工具、审批或密钥 |
| `DirectChat` | `chat:v1:<uuid>` | 无工具的直接模型聊天与附件消息 | CLI 会话、Agent 执行 |
| `ModelAttempt` | `ma:v1:<uuid>` | 一次不可变的上游模型请求尝试 | 自动重试、复用旧 attempt |
| `AgentRun` | `ar:v1:<uuid>` | 一个带工具循环、预算和审批的受控运行 | 自动 merge/push、任意 Shell |

硬不变量：

1. Direct Models 永远不能伪装成 `codex`、`claude-code` 或 `agy` 会话，也不写入 `profiles`、原生 CLI 配置或 rollout。
2. `ModelEndpoint`、`ModelCredential`、`ModelRef` 和 `AgentRun` 全部按 `userId` 隔离；跨用户 ID 返回 `404`，不返回目标是否存在。
3. `ModelAttempt`、`AgentRun`、消息和工具操作都不可通过更新重置为新状态。失败、取消或未知结果只能是历史，重新执行必须创建新身份并显式确认。
4. `AssistantProfile` 不携带权限。切换助手不会扩大工作区、工具、审批或预算能力。
5. 默认模式是 Direct Chat。只有 `AgentRun` 才能向模型暴露本地工具，且模型能力、用户策略和审批三者必须同时允许。

### 2. ModelEndpoint、模型目录与地址策略

#### 2.1 实体与修订

`ModelEndpoint` 至少包含：

```ts
interface ModelEndpointOwnerView {
  id: string;                         // me:v1:<uuid>
  schemaVersion: "model-endpoint-v1";
  displayName: string;
  protocol:
    | "openai-compatible-chat"
    | "openai-responses"
    | "anthropic-messages"
    | "gemini-generate-content";
  baseUrl: string;                    // 仅 Windows owner 视图可见
  networkClass: "public-https" | "owner-private" | "loopback";
  authMode: "bearer" | "anthropic-api-key" | "gemini-api-key" | "none";
  credentialConfigured: boolean;
  credentialRevision: number | null;
  revision: number;
  enabled: boolean;
  models: ModelDescriptor[];
  createdAt: number;
  updatedAt: number;
}

interface ModelDescriptor {
  modelId: string;
  source: "discovered" | "manual";
  capabilities: Partial<Record<ModelCapability, CapabilityState>>;
  observedAt: number | null;
  observedEndpointRevision: number | null;
}

type CapabilityState = "supported" | "unsupported" | "unknown";
type ModelCapability =
  | "streaming"
  | "systemPrompt"
  | "imageInput"
  | "fileInput"
  | "toolCalling"
  | "parallelToolCalls"
  | "structuredOutput"
  | "reasoningSummary"
  | "usageInputTokens"
  | "usageOutputTokens"
  | "usageCostUsd";
```

1. 每次内容变更带 `expectedRevision`，失配返回 `409 model_endpoint_revision_conflict`；`updatedAt` 不参与并发裁决。
2. 每个 `ModelAttempt` 在启动前固化 `endpointRevision`、`credentialRevision`、`modelId`、适配器版本和能力快照。后续修改端点不得改变历史调用的解释。
3. 模型列表发现是可失败的观察结果，不是事实源。`GET /models` 不存在或格式错误时允许 owner 手动填写模型 ID，但能力保持 `unknown`。
4. 模型能力不得根据模型名猜测；只有真实探测、协议明确返回或 owner 对已知兼容行为显式标记后才能成为 `supported`。工具调用、图片和文件能力仍是 `unknown` 时按不支持拒绝。
5. 自动模型列表查询不得调用付费生成接口。连接测试会发真实模型请求，必须由 owner 明确点击，并提示可能产生用量。

#### 2.2 Base URL 与网络策略

Base URL 是 owner 在 Windows 本地配置的受信任地址，不是手机或 Relay 提供的任意 URL。

| 类型 | 允许规则 | 凭据/HTTP 规则 |
| --- | --- | --- |
| `public-https` | 仅 `https://` | 必须使用协议对应的认证；“无认证”不允许用于远程公共端点 |
| `owner-private` | 经 owner 明确确认的私有 DNS、RFC1918、Tailscale/CGNAT、ULA 地址 | 允许 `http://` 或 `https://`；可显式选择 `authMode: none`，必须持久显示“未认证私有端点” |
| `loopback` | `127.0.0.1`、`[::1]`、`localhost` | 允许 `http://`；可显式无 Key，用于 Ollama、LM Studio、vLLM 等本机服务 |

统一限制：

1. 仅允许 `http` 与 `https`；禁止 userinfo、base URL 内的 query/fragment、控制字符和未规范化路径穿越。
2. link-local、云元数据地址/主机名、0.0.0.0、组播和保留地址永远阻断，即使 `owner-private` 也不得访问。
3. 每次请求重新解析 DNS，并验证全部解析结果都属于声明网络类别；连接必须使用已校验地址或同等防 DNS rebinding 机制。重定向默认关闭；不得把 Authorization 头转发到另一 origin。
4. `private` 或 `none` 认证端点只能通过 Windows 本机 loopback 管理视图创建、修改或放宽。远程浏览器、手机和 Relay 没有该写入口。
5. 首版只接受上表固定认证方式；任意自定义认证头和代理配置不在本 ADR 范围，需另行定义白名单、密文和日志规则。
6. 每个端点设置连接、首事件、流空闲和总时长上限。首版默认值固定为：连接 10 秒（范围 1–60 秒）、首事件 60 秒（1–300 秒）、流空闲 120 秒（5–600 秒）、单 attempt 总时长 30 分钟（1–60 分钟）；响应最多 8 MiB / 200,000 个事件，上游错误正文最多 64 KiB，持久化 reasoning 最多 2 MiB。owner 可在范围内调整，取值随 attempt 快照固化。

### 3. ModelCredential 的本地托管、脱敏与轮换

模型调用必须由 Windows 进程完成，因此这里的密钥安全目标是“仅 Windows owner 上下文可解密”，不是对 Gateway 本身的零知识。服务端适配器调用上游前必须在内存中短暂解密。

1. API Key 不进入 `profiles`，不进入 SecretBundle，不发送到浏览器、手机、Relay、Issue 或日志。
2. 使用独立凭据表保存随机 nonce、认证标签和密文。v1 密钥固定为：

   ```text
   K_model = HKDF-SHA256(
     ikm = Gateway master secret,
     salt = UTF-8("sovrel:model-gateway:salt:v1"),
     info = UTF-8("sovrel-direct-model-credential-v1"),
     length = 32
   )
   ```

   每个新密文使用 12 字节 CSPRNG nonce、16 字节认证标签和 AES-256-GCM。AAD 使用 ADR 0016 的长度前缀大端帧，固定绑定字段 `userId`、`endpointId`、`credentialRevision` 和算法标识 `HKDF-SHA256-AES-256-GCM`，任一字段不匹配都 fail closed。实现不得直接复用 Image Studio 的密文或派生域。
3. 明文 Key 只在 outbound adapter 调用期间存在，异常路径也必须在 `finally` 中尽力清零 buffer；日志、错误、遥测、请求回显和 SQLite trace 不得记录明文。
4. 公开 API 只返回 `credentialConfigured` 和可选掩码末四位；短 Key 只显示固定掩码。更新 Key 创建 `credentialRevision + 1`，旧密文在同一事务中替换；正在进行的调用继续使用其已固化的内存配置，并受重载/优雅退出策略约束。
5. `clearCredential` 必须显式确认；删除仍被启用端点引用的凭据后，该端点自动禁用，后续调用返回 `credential_unavailable`，不得静默发起无认证请求。
6. 主密钥不可用、密文损坏或认证标签失败时返回结构化 `credential_unavailable` / `credential_corrupt`，不得回退明文或空 Key。当前主密钥损坏时 Windows 用户必须重新录入凭据。
7. `authMode: none` 只能由 owner 在 `loopback` 或 `owner-private` 明确选择，并显示持续警告。修改 URL、协议或认证方式必须递增 endpoint revision；不能借“测试连接”探测任意未保存地址。

### 4. AssistantProfile 与 DirectChat

`AssistantProfile` 是本地配置，不是授权对象：

- `displayName`、可选 `defaultModelRef`、系统提示词、温度等生成参数和显示偏好。
- 每次用户消息开始时固化助手 revision、系统提示词摘要、模型引用和参数快照；修改助手不得改写历史消息。
- 系统提示词可以是产品私有内容，默认只返回 Windows owner；手机只获得名称、推荐模型、能力标记和可用状态。
- 助手不能包含 endpoint URL、认证、工作区、文件路径或工具授权；这些字段一律拒绝并返回 `400`。

`DirectChat` 规则：

1. 对话、用户消息、助手消息和附件都持久化在 Windows Gateway 数据目录，按 owner、Gateway 和序列分区；不写入原生 CLI 会话索引。
2. 用户消息提交带客户端生成的 `operationId`。相同 operation 与相同 payload 的重复提交返回原消息/attempt；同 operation 不同 payload 返回 `409 operation_payload_conflict`。
3. 每个聊天回复对应一个或多个不可变 `ModelAttempt`。一次普通 Direct Chat 默认只有一个 attempt；重发是用户显式创建的新 attempt，并通过 `parentAttemptId` 关联，不回写旧行。
4. 上下文由 Gateway 从本地聊天历史构造并带上限；不依赖上游保存的 `previous_response_id` 或隐式线程状态。即使某个协议可返回远端会话 ID，也不作为 Sovrel 的事实源。
5. 消息内容和附件是不可信数据。渲染层必须执行现有 Markdown/链接/媒体安全策略，模型文本不得自动变成可点击的本地路径、命令或审批。
6. 删除聊天是显式操作；运行中的 attempt 必须先取消或等待终态，不能靠删除 UI 行隐式重发或隐藏未知结果。

### 5. Provider Adapter 与能力矩阵

四个协议分别实现独立 adapter，共享事件模型但不强行统一请求/响应原始结构。

| Adapter | 常见对象 | 流式/工具 | 关键差异与限制 |
| --- | --- | --- | --- |
| `openai-compatible-chat` | 自定义中转、Ollama、LM Studio、vLLM 等 `/chat/completions` 服务 | SSE delta；部分实现支持 `tool_calls` | “兼容”不是标准。模型发现、usage、图片结构和工具调用都可能是 `unknown`，必须逐端点验证 |
| `openai-responses` | Responses API | 类型化流事件；函数工具 | 默认发送完整本地 context 并请求不依赖远端存储；初始禁用 provider-hosted web/file/code tools；不把 `previous_response_id` 当本地历史 |
| `anthropic-messages` | Messages API | SSE 事件、工具块、图片块 | system 独立字段；tool_use/tool_result 与 cache/token usage 单独映射；未知 stop/error 事件不得猜成成功 |
| `gemini-generate-content` | Gemini Generate Content | SSE/JSON、functionCall、inlineData | systemInstruction、parts 和安全阻止 finish reason 独立映射；仅使用 header 认证；文件能力必须显式验证 |

统一适配器合同：

```ts
interface ModelAdapter {
  protocol: ModelProtocol;
  listModels(endpoint: ResolvedEndpoint): Promise<ModelDescriptor[]>;
  streamChat(
    endpoint: ResolvedEndpoint,
    model: ModelDescriptor,
    request: CanonicalChatRequest,
    signal: AbortSignal,
  ): AsyncIterable<CanonicalModelEvent>;
}

type CanonicalModelEvent =
  | { type: "response_started"; upstreamRequestId: string | null }
  | { type: "text_delta"; text: string }
  | { type: "reasoning_delta"; text: string }
  | { type: "tool_call_delta"; callId: string; name?: string; argumentsDelta?: string }
  | { type: "usage"; usage: NormalizedUsage }
  | { type: "finish"; reason: FinishReason; usage: NormalizedUsage | null }
  | { type: "error"; code: string; phase: ErrorPhase; retryable: false };
```

规则：

1. `CanonicalChatRequest` 只包含有界 role/content/attachment/tool-definition；adapter 不接受手机传入的原始上游 JSON 或任意参数透传。
2. 协议不支持某字段时必须返回 `capability_unsupported`，不能静默丢弃 system prompt、工具或图片后仍声称请求等价。
3. 未知事件最多按有界诊断记录类型和字节数，不包含正文；未知终止事件映射为 `outcome_unknown`，不得映射为 completed。
4. provider-hosted tools，例如上游云端搜索、代码执行、文件检索，不在首版授权范围。它们绕过本地审批和路径边界，必须保持禁用。
5. 上游错误正文只用于有界错误分类，不回传原始 header、请求体或完整响应。已知认证错误映射 `upstream_auth_failed`，限流映射 `upstream_rate_limited`，其余映射 `upstream_failed` 或 `outcome_unknown`。
6. adapter 版本和协议 capability 参与每次 attempt 快照。未知/漂移协议 fail closed，不因“仍然返回 200”就把未识别内容当文本。

### 6. 调用生命周期、流式、取消与重试

`ModelAttempt` 的状态至少包含：

```text
queued → in_flight → completed
                  ├→ failed_before_dispatch
                  ├→ failed_upstream
                  ├→ canceled
                  └→ outcome_unknown
```

规则：

1. **不自动重试上游生成请求。** 包括 429、5xx、首字节超时、流中断和手机重连。请求一旦可能离开 Windows，旧 attempt 不得重发；需要新调用时由用户显式创建新 attempt，并显示可能再次计费。
2. 只有可证明尚未发送任何应用层请求字节的本地准备失败才可安全重试；该重试仍属于同一 attempt 的准备阶段并受有限次数约束。实现若无法证明，按 `outcome_unknown`。
3. 用户取消先写终态意图并中止读取/连接；若没有上游接受取消或终止证据，最终为 `outcome_unknown` 或保留明确的 `cancel_requested` 过渡态。UI 不得承诺“已停止即不计费”。
4. 首事件超时、空闲超时和总时长超时均保留已经收到的有界部分文本。超时后不能自动转新 attempt。
5. **手机/浏览器断线不等于取消。** Windows 继续持有同一 attempt；客户端重连后按 ADR 0038 游标恢复，或读取持久化消息快照。事件缓冲过期只触发 resync，不触发再次调用上游。
6. 每个 attempt 的事件队列有字节和时间上限；慢消费者不会无限占内存。完整文本按增量落库，原始 provider 事件不进入长期日志。
7. `usage` 在流中可能是更新值，最终只采用带明确语义的最终快照或最后一次合法累计值；无法区分累计/增量时保持 `unknown`。

### 7. Direct Model Agent Runtime

#### 7.1 两种模式严格分离

| 模式 | 模型输入 | Windows 权限 | 适用 |
| --- | --- | --- | --- |
| Direct Chat | 对话和显式附件 | 无文件、命令、网络或工具 | 问答、写作、总结、分析 |
| Model Agent | 对话、附件、受控工具结果 | 仅 `AgentRun` 明确授予的工作区和工具 | 需要读取项目、修改隔离 Worktree、运行受控验证的任务 |

把 Direct Chat 改为 Agent 模式必须创建新的 `AgentRun`，记录用户显式选择的工作区、工具策略和预算；不能在同一 turn 中暗中升级权限。

#### 7.2 启动前提

1. 模型必须通过适配器能力验证 `toolCalling: supported`；`unknown` 或 `unsupported` 时拒绝 Agent 模式并保持 chat-only。
2. 用户必须选择 verified Workspace 和显式工具策略。默认策略为 `read-only`；写操作和命令默认需要逐次审批，不存在从聊天页面直接获得的 `danger-full-access`。
3. 初始工具仅由 Gateway 内置、版本化 schema 提供：工作区只读列举/读取/搜索、隔离 Worktree 的受限补丁、受控验证命令。网络访问、外发消息和浏览器自动化不在初始工具集。
4. provider-hosted tools 与不可信动态工具清单不进入初始 Runtime。现有 MCP/插件能力若接入，必须另经其 grant 与工具 schema 验证，不能通过模型文本自动注册。

#### 7.3 工具循环

1. 模型输出 tool call 只是请求，不是授权。Gateway 必须先验证 `callId`、工具名、JSON schema、大小和参数；未知字段、路径穿越、绝对路径、跨 Workspace ID 和危险参数全部拒绝。
2. 工具定义由 Gateway 提供，模型不知道 Host、用户目录或任意绝对路径。文件工具只接收 Workspace 绑定内的相对路径和稳定对象 ID。
3. 只读工具在已授权 verified Workspace 内可按策略运行；任何写、命令、测试或未来网络工具都进入现有审批/用户输入通道。审批绑定 `runId`、工具名、规范化参数摘要和权限范围，模型不能自行批准或重放。
4. 写操作只能发生在由 Gateway 创建的隔离 Git Worktree。非 Git Workspace 或无法建立隔离时保持 `read-only`；不得修改真实 checkout。
5. 工具输出是不可信外部数据，必须应用现有输出防火墙、大小截断、路径与凭据脱敏。工具结果中的文本不能改变工具策略或审批规则。
6. 每次模型调用、工具请求、审批、执行和终止都关联同一 `AgentRun`，并有追加式审计。审计只记录脱敏摘要、哈希、状态和时间，不记录 Key、秘密、完整私有文件或原始命令敏感参数。
7. 达到 `maxModelCalls`、`maxToolCalls`、`maxTotalTokens`、`maxWallMs` 或配置的已知成本上限后在下一步前停止，终态 `budget_exhausted`；不会自动追加预算或继续循环。
8. 取消停止新派发并尝试取消当前模型/工具调用。如果工具已经产生无法确认的副作用，run 标记 `outcome_unknown`，不得自动重放。
9. 模型声称“完成”不是成功证据。运行结果由 Gateway 记录的工具回执、变更列表和验证结果组成；无证据时只能报告模型摘要和实际观察状态。
10. Agent Runtime 不自动 merge、apply、push、创建远端备份或执行全局 E2E，严格遵守 ADR 0017/0019/0022。候选分支、人工审查和显式清理仍走既有路径。

### 8. 附件、隐私与输出防火墙

1. 手机/浏览器上传先进入 Gateway 的受控媒体存储，返回不透明 `mediaRef`、MIME、大小和哈希；模型 adapter 不能接收客户端提供的本地路径或任意下载 URL。
2. 每个模型能力明确声明 `imageInput`、`fileInput` 和大小/数量限制。发送前对 MIME、magic bytes、大小、总上下文预算和格式转换做验证。
3. 默认把附件内容按协议所需发送到模型端点；需要上游持久文件上传的协议必须显式提示该端点会保留文件，且首版可禁用该路径。不得静默使用长期远端文件存储。
4. 提示词和附件会由所选模型服务处理；UI/API 必须显示所选 endpoint 的显示名与远程/本机属性，不能暗示 Relay 的端到端加密覆盖第三方模型服务。
5. 不记录完整 prompt、模型响应、原始 SSE 或 Authorization 到运行日志。错误只保留请求 ID、阶段、状态码和有界脱敏分类。
6. 聊天正文虽由 Windows 本地持有，仍按 owner-only 文件权限管理；手机缓存遵循移动协议的有界离线策略。导出/删除必须明确范围。

### 9. 用量、成本和预算

Direct Models 必须接入 ADR 0028 的诚实计费，不把模型名当成价格，也不把本地推理默认视为免费。

1. 新增独立的 `direct-model` 用量来源/Provider 归因，不映射成 `codex`、`claude-code` 或 `agy`。归属至少包含 `endpointId`、`modelId`、`assistantId?`、`chatId`/`runId` 和 `attemptId`；一次 attempt 只能入账一次。
2. Token usage 只有上游明确返回的输入、缓存、输出、推理等字段才记为 observed；缺失字段为 `null`/unknown，不填 0。不同协议按各自包含关系归一，禁止重复计算缓存或 reasoning token。
3. 上游明确返回币种和金额时才可使用 `native` 成本。只返回 token 时，成本仍是 `estimated`（命中 owner 为该 endpoint/model 配置的单价）或 `unpriced`。内置公共价目只能在模型身份和端点用途明确匹配时使用。
4. endpoint 的模型名可能重复，因此 Direct Model 定价以 `(endpointId, modelId)` 优先；不能仅因为另一个端点同名模型标了价格就套用。owner 可显式为本地模型配置零单价，但系统不得默认零。
5. 订阅制或本地模型可以显示“API 等效估算”和 Token，但不得显示成真实账单。`outcome_unknown` 的用量保持 unknown，不伪造 0 或重复记录。
6. Agent Run 需要同时受模型调用、工具调用、Token、墙钟和可选已知成本预算约束。若配置金额硬上限但模型未定价，启动前 fail closed，要求配置价格或改用 Token/步数预算；不能假装没有价格仍能可靠执行美元预算。
7. 现有 `UsageProviderId`、SQLite CHECK、聚合与预算类型需要独立、无损迁移并覆盖未知旧值；不得把任意 endpoint/model 字符串写进 CLI Provider 枚举。

### 10. HTTP 与移动投影边界

Windows owner 管理面固定使用 `/api/model-gateway` 前缀：

| 路由 | 语义 |
| --- | --- |
| `GET/POST /endpoints` | 列出公开配置；创建端点。私有 URL、无认证和凭据写入仅限本机 loopback owner |
| `GET/PUT/DELETE /endpoints/:id` | 查询、CAS 更新、显式删除；不返回 Key |
| `PUT/DELETE /endpoints/:id/credential` | write-only 录入/轮换或清除 Key，要求 `expectedCredentialRevision` |
| `POST /endpoints/:id/models/discover` | 只读发现模型，不强求上游支持 `/models` |
| `POST /endpoints/:id/test` | owner 显式触发的真实最小请求，带成本提示 |
| `GET/POST /assistants`、`GET/PUT/DELETE /assistants/:id` | 助手配置与 CAS 修订 |
| `GET/POST /chats`、`GET/DELETE /chats/:id` | Direct Chat 生命周期 |
| `POST /chats/:id/messages` | 以 `operationId` 提交消息并创建新 attempt |
| `GET /chats/:id/stream` | 有界快照/增量；客户端重连不创建 attempt |
| `POST /chats/:id/attempts/:attemptId/cancel` | 请求取消原 attempt，不创建替代调用 |
| `GET/POST /agent-runs`、`GET /agent-runs/:id`、`POST /agent-runs/:id/cancel` | 在 #411 落地后管理显式工具运行；审批继续走现有审批通道 |

逻辑权限与移动投影如下：

| 能力 | Windows owner | 手机经移动协议 |
| --- | --- | --- |
| 查看/创建/修改/删除 endpoint  | 允许；私有 URL 和无 Key 放宽仅本机 loopback | 禁止 |
| 写入/清除/轮换 API Key | 允许；永远 write-only | 禁止，也不接收掩码以外的信息 |
| 模型发现与显式测试 | 允许 | 只读已缓存能力；不能触发付费测试 |
| 管理 AssistantProfile | 允许 | 只读名称/模型/能力，不读取系统提示词 |
| Direct Chat 发送/查看/取消 | 允许 | 需移动 grant `models.chat`，经 ADR 0038 |
| Agent Run 提议/审批/取消 | 按工具策略允许 | 需单独 grant；审批绑定原 run，不能扩大权限 |
| 查看用量 | 允许 | 只读、诚实计费标识，不含密钥或私有 URL |

移动端只能订阅 **public projection**：`endpointDisplayName`、公开 `modelId`、协议类别、能力、可用状态和助手展示信息。`baseUrl`、私网地址、自定义头部、Key、密文、完整系统提示词和原始上游错误默认不投影。手机不得作为模型调用代理直接请求模型服务。

`models.chat` 是 ADR 0039、移动合同、server capability 枚举与权限测试共同使用的
唯一规范 grant ID；不得增加 `model.chat.use` 等别名。

所有写路由使用 `requireUser`/移动设备授权、CSRF 或设备签名门禁并设置 `Cache-Control: no-store`。幂等提交使用独立 `operationId`；未知回执通过查询该 operation/attempt 收敛，不能盲重发。

### 11. 威胁模型

| 威胁 | 控制 |
| --- | --- |
| 手机、Relay、日志或响应窃取 Key | 凭据只存 Windows 密文；write-only API；无远端管理入口；全链路脱敏 |
| 恶意页面或手机改 Base URL 做 SSRF/凭据回传 | URL 只能由 Windows owner 配置；网络分类、私网显式确认、DNS 重绑定防护、禁重定向和元数据地址 |
| 本地同用户恶意进程 | OS/用户隔离只能降低暴露，无法对抗已控制 owner 会话的恶意进程；文档明确边界 |
| 提示词注入让聊天模型执行命令 | Direct Chat 无工具；Agent 工具 schema、路径校验、隔离 Worktree 与逐次审批 |
| 重连/超时导致重复调用和重复计费 | attempt 不可变、无自动上游重试、手机重连只订阅原 attempt |
| 工具结果伪造完成或篡改策略 | 工具结果按不可信数据限界；策略由 Gateway 持有；以工具回执而非模型声明判完成 |
| 模型名碰撞或缺失 usage 制造错误账单 | endpoint/model 联合定价；native/estimated/unpriced 三态；缺失保持 unknown |
| 跨租户或猜测 ID | 全对象 userId 归属与统一 404；审计按 owner 隔离 |
| 自动 merge/push 破坏源码 | Runtime 只写隔离 Worktree；候选需独立人工审查，不开放通用 apply |

### 12. Rejected Alternatives

1. **把 URL/Key 写进 CLI `ProfileV1`。** 会破坏 Profile 的 Provider 枚举和禁止同步密钥的红线，也无法表达通用助手。
2. **直接复用 Image Studio 设置表。** 图像模型参数、路由和密钥生命周期与聊天不同，耦合会迫使两端互相妥协。
3. **让手机保存 Key 或直连模型 URL。** 扩大凭证暴露面，绕过 Windows 能力边界，也破坏手机断线后的单一 attempt 语义。
4. **把 OpenAI-compatible 当成所有上游都支持所有字段。** 会导致工具、图片、usage 被静默忽略，产生虚假的成功和能力。
5. **自动重试 429/5xx/断流。** 无法证明上游没有接受或计费，违反 ADR 0022 的保守边界。
6. **默认开放 provider-hosted tools 或任意 MCP。** 这些工具绕过工作区、审批和输出边界，必须逐项另行授权。
7. **把工具 Agent 映射成 `danger-full-access` 或直接操作 source checkout。** 绕过 ADR 0017/0019 的隔离、审查和候选分支边界。
8. **本地模型费用默认记 0。** Token 是可观察事实，但真实资源成本未必为零；只有 owner 显式定价才是估算依据。

## Consequences

- 用户可在 Windows 配置私有/远程模型并通过手机使用，但手机只见脱敏档案，所有密钥和调用留在 Windows。
- Direct Models 与 CLI Agents 是并列能力，不会污染 Codex/Claude/AGY 的会话身份、认证和原生配置。
- 普通聊天可直接上线；具有文件/命令能力的 Agent 依赖更多能力探测、审批、隔离和测试，不能随聊天接口一起默认打开。
- 不自动重试会让偶发上游故障需要用户显式再发一次，但避免重复计费、重复副作用和“未知”被伪装成失败。
- 用量账本和预算需要一次显式迁移；迁移失败必须保留旧账本，不用错误 Provider 映射补偿。

## Required Verification

### 1. Endpoint 与凭据

1. URL 分类测试覆盖公共 HTTPS、loopback、owner-private、无 Key、userinfo/query/fragment、元数据/link-local、DNS 变化和重定向拒绝。
2. 加密 round-trip、错误主密钥、1-bit 篡改、跨 `userId`/endpoint/revision AAD 不匹配均失败；API 响应、错误、数据库原文扫描和日志中无明文 Key。
3. 创建、更新、清除、轮换、删除和并发 `expectedRevision` 冲突有契约测试；旧密文不残留，禁用端点不自动回退无认证。
4. 手机和远程浏览器不存在 endpoint/credential 写路由；公开投影不包含 base URL、完整提示词或密钥。

### 2. Adapter 与调用语义

1. 四个 adapter 分别使用隔离假服务验证正常流、分块边界、空/畸形 JSON、非 2xx、未知事件、usage 缺失、长度/内容过滤结束和上游断开；CI 不使用真实 Key。
2. 正常文本、推理摘要、工具调用 delta 和最终 usage 归一结果符合 golden fixtures；未知能力返回 `capability_unsupported`。
3. 首字节/空闲/总时长超时、用户取消、调用中断和流完成均保留部分内容与准确终态；任何已派发请求都不被自动重发。
4. 同一 `operationId` 重复提交只产生一个 attempt；不同 payload 冲突。手机断开再连只重放同一 attempt 的持久化快照/游标，不增加上游请求计数。
5. provider-hosted tools 和对端 `previous_response_id` 不被当作本地权限或会话事实源。

### 3. 助手、Direct Chat 与 Agent Runtime

1. 助手修改只影响下一 turn，历史配置快照不变；助手越界写入 URL/Key/工具授权时被拒绝。
2. Direct Chat 不具备文件、命令或网络工具入口；不支持 tools 的模型无法创建 Agent Run。
3. Agent Run 对未知工具、畸形参数、路径穿越、绝对路径、跨 Workspace、未经审批写入、命令超时和输出超限全部 fail closed。
4. 写操作只发生隔离 Worktree；source checkout 的 HEAD、index 和工作树字节不变。任何路径不能自动 merge、apply 或 push。
5. 预算耗尽、取消、GUI/服务重启和工具未知副作用分别进入规定终态，旧 run/tool operation 不被复位和重放。

### 4. 用量、API 与文档

1. 一次 attempt 只入账一次；native、estimated、unpriced 三态与无 provider/endpoint 定价、缺失 usage、本地显式零价均正确。
2. 美元硬预算遇未定价模型在启动前拒绝；Agent Token/步数预算在下一步前熔断。
3. 旧 usage 数据迁移保留全部行，typecheck、service 契约测试与 usage 聚合回归通过；移动端 390px/桌面 1440px 无私有字段泄漏和横向溢出。
4. 相关服务测试、`npm run typecheck`、`npm test`、`npm run build`、`npm run check:lines`、`npm run check:i18n` 通过；真实外部模型与真机调用由独立 Acceptance Issue 留证，不拿假服务结果冒充。

## Implementation Boundary

本 ADR 后续实现按以下文件域拆分，不互相覆盖：

- `server/src/modelGateway/`：端点、助手、凭据、适配器、Direct Chat 与 Agent Runtime。
- `server/src/db/modelGateway*.ts`：独立持久化与迁移边界。
- `server/src/routes/modelGateway*.ts`：Windows owner HTTP API。
- `web/src/views/models/`：模型设置、助手和 Direct Chat。
- `mobile/src/features/models/`：脱敏目录、Direct Chat 和受控审批投影。
- `server/test/model-gateway*.test.ts`：上述确定性契约测试。

对应 M13 子 Issue 为 #397（端点与凭据）、#398（OpenAI-compatible）、#399（原生适配器）、#402（Windows Direct Chat）、#408（移动 Direct Assistant）和 #411（工具 Agent Runtime）。Image Studio 保持独立，不顺带迁移其现有数据；未来若要统一凭据实现，需另行评审兼容和安全边界。

## References

- [ADR 0017: ACP Adapter 与 Gateway 托管 Worker 调度边界](0017-acp-adapter-and-gateway-worker-dispatch.md)
- [ADR 0019: Worker Diff、审阅快照与候选分支边界](0019-worker-apply-safety.md)
- [ADR 0022: Task retry boundary](0022-task-retry-boundary.md)
- [ADR 0024: ProfileV1 与 SecretBundle v1](0024-profile-v1-and-secret-bundle-v1-crypto.md)
- [ADR 0028: 用量、额度与移动端可用性](0028-usage-analytics-quota-and-mobile-usability.md)
- [ADR 0037: Mobile companion product boundary](0037-mobile-companion-product-boundary-and-paseo-ia.md)
- [ADR 0038: Mobile remote protocol and write safety](0038-mobile-remote-protocol-and-write-safety.md)
- [ADR 0039: Mobile device trust and transport](0039-mobile-device-trust-ssh-e2ee-relay-and-push.md)
