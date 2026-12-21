# ADR 0038: 移动远程协议、能力协商与写安全

- Status: Accepted
- Date: 2026-12-19
- Work package: M13.2 / Issue #388
- Related ADRs: [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md),
  [ADR 0018](0018-remote-entry-security-posture.md),
  [ADR 0022](0022-task-retry-boundary.md),
  [ADR 0026](0026-rust-core-migration-metrics-and-pilot-criteria.md),
  ADR 0039（移动设备信任与传输）

## Context

Sovrel 现有控制面是 Express HTTP/JSON、用户态 Cookie 与按资源拆分的 SSE。它适合桌面和浏览器开发，但不能直接作为移动协议：

1. 手机将通过 SSH 固定隧道或端到端加密 Relay 连接 Windows Gateway，两者都需要同一条可靠、可多路复用的应用通道，而不能依赖任意 HTTP 反向代理。
2. 现有 HTTP `Idempotency-Key` 中间件只覆盖部分 JSON 路由，并把成功响应 JSON 存入账本供原样回放。该机制不适用于秘密响应、无界响应、流式结果和任意新域，也不能让手机在断线后仅凭“没收到响应”判断失败。
3. 会话 SSE 的 `Last-Event-ID` 只重放内存中的有限热缓冲；审批和用户输入是当前连接上的短期句柄，不能重放旧决策。不同 Provider 还有轮询快照、连接 epoch 和各自的重置规则。
4. 任务中心是不可变投影，不是执行句柄。ADR 0022 已禁止通用任务重试：断线、重启、`outcome_unknown` 或 `offline` 都不能触发重放。
5. 手机长期处于后台、弱网和频繁切换连接路由的环境。协议必须能区分“连接断开”“读取失败”“操作仍在执行”“操作已被接受”和“副作用未知”。
6. 如果手机直接调用现有 REST 路由或 Provider 原生协议，会造成业务规则双写、等待移动协议去理解 SSH/SSE/HTTP 细节，并可能把原始路径、标准输出和凭据暴露给客户端。

本 ADR 冻结 `mobile-protocol-v1` 的应用层合同。SSH、E2EE Relay、设备身份与授权如何建立连接，由 ADR 0039 定义；本 ADR 假设传输层已经向协议提供一个经过双向认证的 `AuthContext`。

## Decision

### 1. 一个传输无关的应用协议

1. SSH、Relay 和将来的其他已认证传输都承载同一个 `mobile-protocol-v1`。传输层负责机密性、完整性与可靠有序交付，不解释订阅、操作或业务事件。
2. 协议不是 HTTP 隧道、SSE 代理或任意 RPC。它只接受显式注册、带 schema 和写安全分类的移动方法，不接受 `http.request`、任意 URL、通用 JSON-RPC 透传、CLI stdin/stdout 或原始 Provider 方法。
3. Gateway 内的 `server/src/mobile/protocol/` 是适配层。它调用现有域服务或从路由处理器抽出的共享应用服务，不通过回环 HTTP 调自己的路由，也不复制会话、任务、审批或模型状态机。现有 Web/桌面 HTTP 与 SSE 保持兼容。
4. 协议资源使用稳定的领域引用，如 `hostId`、`workspaceId`、`conversationId`、`requestId`、`taskKey` 和不透明媒体引用。客户端不提交任意绝对路径、command、cwd、环境变量、SSH 参数或 Provider 原生配置。
5. 所有授权仍在 Gateway 服务端按 `AuthContext`、所有权、路径映射、能力 Grant 和当前资源状态重新检查。能力声明只驱动 UI，不能授予权限。

### 2. 帧、编码与连接

1. 一条已认证传输上只建立一个协议连接。连接内通过 `requestId`、`subscriptionId` 和操作身份多路复用，不建立每会话独立连接。
2. 控制消息使用严格 UTF-8 JSON，禁止 BOM、重复键、孤立代理项和超出上限的嵌套。用于请求指纹的规范化 JSON 采用 RFC 8785 的可复现语义，但客户端不自行计算服务端操作哈希。
3. 传输若提供消息边界，一个协议消息占一个消息；若提供可靠字节流，规范适配帧为 `u32be length || payload`，接收方必须在分配内存前检查长度上限。该帧位于 SSH 或 E2EE 加密层内部。
4. v1 的默认与硬上限由 `welcome.limits` 公布，客户端不得请求更高值：

| 项目 | 默认上限 |
| --- | ---: |
| 普通 JSON 控制消息 | 64 KiB |
| Snapshot 页 JSON | 256 KiB |
| 单个附件二进制块 | 512 KiB |
| 单连接在途请求 | 32 |
| 单连接活动订阅 | 16 |
| 单订阅未确认事件窗口 | 128 |
| 单订阅热重放缓存 | 200 个事件或 4 MiB，先到者限制 |

5. 任一 `request`、`response`、`event` 都带协议版本 `v: 1`。`snapshot` 和普通控制消息同样执行大小、深度和字段长度校验；超限返回 `message_too_large` 或关闭畸形连接，不能截断后假装完整。
6. 协议连接使用单调连接的 `connectionEpoch`。Epoch 每次重新认证都新生成，不复用旧值。连接关闭不会使已经由领域层接受的任务失败。

### 3. 握手与版本协商

协议层只在 ADR 0039 完成传输双向认证之后运行。`hello` 不承担登录、配对或密钥交换。

```ts
type Hello = {
  v: 1;
  type: "hello";
  clientRequestId: UUID;
  protocolVersions: [1];
  client: {
    platform: "ios" | "android";
    appVersion: string;
    locale?: string;
  };
};

type Welcome = {
  v: 1;
  type: "welcome";
  replyTo: UUID;
  protocolVersion: 1;
  connectionId: UUID;
  connectionEpoch: string;
  gatewayVersion: string;
  protocolFeatures: string[];
  capabilitySetDigest: string;
  limits: ProtocolLimits;
};

type UUID = string;
type EpochMs = number;
type OpaqueResourceRef = { kind: string; id: string };
type ResyncReason =
  | "epoch_changed"
  | "cursor_expired"
  | "cursor_ahead"
  | "buffer_overrun"
  | "schema_changed"
  | "server_reset";

type ProtocolLimits = {
  maxControlBytes: number;
  maxSnapshotPageBytes: number;
  maxBinaryFrameBytes: number;
  maxInFlightRequests: number;
  maxSubscriptions: number;
  maxUnackedEvents: number;
  maxReplayEvents: number;
  maxReplayBytes: number;
};
```

1. Gateway 必须从 ADR 0039 的认证结果派生 `userId`、`deviceId`、Grant revision 和允许的传输能力。协议消息中的身份字段不具权威性，也不提供“以某用户身份连接”的参数。
2. Gateway 选择双方唯一的共同主版本。没有共同版本时返回 `protocol_unsupported` 并关闭连接；不猜测兼容，不回退到旧版或非移动协议。
3. 握手成功后，客户端必须读取能力清单才能展示领域入口。`welcome` 的 `capabilitySetDigest` 在该连接生命周期内不变；能力集合改变时必须新建连接。
4. `hello` 之前的消息、重复 `hello`、错误协议版本或对未就绪连接发请求，分别返回 `protocol_violation`、`unexpected_message` 或 `not_ready`。
5. `gatewayVersion` 只用于诊断和最低版本提示，不能替代能力协商。

### 4. 能力协商

能力名是稳定、带命名空间的标识，例如 `core.sessions`、`core.inbox`、`core.models`、`core.attachments`、`core.usage`。能力与 Provider capability 是两层概念：前者描述 Gateway 是否向该设备公开某组协议方法，后者描述某 Host 的 Provider 实际支持哪些动作。

```ts
type CapabilitySupport = "supported" | "unsupported" | "unknown";
type MethodSafety = "read" | "stream" | "operation";

type CapabilityDescriptor = {
  id: string;
  revision: number;
  support: CapabilitySupport;
  methods: Array<{
    name: string;
    revision: number;
    safety: MethodSafety;
  }>;
};
```

1. `capability.list` 返回带摘要、可分页的只读清单。客户端只能调用清单中 `support: "supported"` 且自身理解对应 revision 的方法。
2. `unsupported` 表示该 Gateway/配置明确不提供；`unknown` 表示证据不足。二者都不能被 UI 猜成可用，更不能授权写入。Provider 级 `unknown` 继续遵守既有 fail-closed 规则。
3. 方法名采用 `domain.action`，operation 参数必须是对象。新增可选字段提升能力 revision；移除、改名、改变默认值、错误语义或写安全分类需要新 revision，breaking wire change 需要 `mobile-protocol-v2`。
4. 接收方严格校验已知核心 envelope。未知扩展只能放在命名空间化的 `extensions` 中并被忽略；未知命令永不派发。未知事件不会被解释为成功，客户端可保留当前只读状态并要求 resync。
5. Grant 变更不是普通能力变更。授权被撤销时 Gateway 返回 `authorization_revoked` 并在有界时间内关闭连接；已经发生但结果未知的写操作仍保留其操作账本状态。

### 5. 请求、响应与关联

```ts
type Request = {
  v: 1;
  type: "request";
  requestId: UUID;       // 只负责本次连接内请求与响应关联
  method: string;
  params: Record<string, unknown>;
  operationId?: UUID;    // safety === "operation" 时必填
};

type SuccessResponse = {
  v: 1;
  type: "response";
  replyTo: UUID;
  ok: true;
  result: unknown;
};

type ErrorResponse = {
  v: 1;
  type: "response";
  replyTo: UUID;
  ok: false;
  error: ProtocolError;
};
```

1. `requestId` 在一条连接内唯一，只关联响应，不提供幂等性。连接关闭后客户端不得依赖旧 `requestId` 查询结果。
2. `read` 方法必须无业务副作用，可重复或取消。`stream` 的启动请求只创建只读订阅。所有可能改变持久状态、派发执行、写入文件、调用模型、提交表单或审批的方法都必须是 `operation` 并带客户端生成的 `operationId`。
3. 读取超时返回 `deadline_exceeded`。写请求一旦进入派发，客户端超时、传输断开或连接被替代都不能推导为“失败”；必须通过同一 `operationId` 恢复其结果。
4. 协议不提供并行执行同一 `operationId` 的机制。仍在处理中的重复请求返回同一操作的非终态回执，不再次调用领域服务。
5. 服务端在入站队列超限时，在派发前返回 `busy` 或 `rate_limited`。确定性拒绝不会调用业务服务，也不能生成伪造的成功回执。

### 6. 操作账本与写安全

核心保证不是“恰好一次”，而是：**同一个 `operationId` 在账本保留期内至多被派发一次；未知结果永不自动重放。**

```ts
type OperationState =
  | "in_progress"
  | "accepted"
  | "completed"
  | "rejected"
  | "outcome_unknown";

type OperationReceipt = {
  operationId: UUID;
  method: string;
  state: OperationState;
  fingerprintMatched: boolean;
  safeToResendSameOperationId: false;
  resultRef?: OpaqueResourceRef;
  error?: ProtocolError;
  settledAt?: EpochMs;
};

type OperationLookup =
  | {
      operationId: UUID;
      state: "not_seen";
      safeToResendSameOperationId: true;
    }
  | OperationReceipt;
```

状态语义：

- `in_progress`：首请求已持久登记且尚未产生终态；重复查询可得到，不得再次派发。
- `accepted`：领域层已创建持久执行身份并接受异步工作；操作回执本身终态，实际进度从对应任务/会话投影读取。
- `completed`：同步领域调用返回了已知结果；`resultRef` 指向后续可授权读取的资源，不保证保存完整响应正文。
- `rejected`：Gateway 在证明未产生副作用后完成确定性拒绝。
- `outcome_unknown`：请求可能已经到达目标，但缺少足以判定结果的证据；该操作永久不可自动重发。

约束：

1. `operationId` 由客户端在用户明确发起一次新意图时生成 UUID。形成
   `outcome_unknown` 前，重连恢复和只读结果查询引用同一个 ID，只有规则 5 的
   `not_seen` 可按原 ID 派发一次。形成 `outcome_unknown` 后，旧 ID 仅保留为只读
   `operation.status` 核对键，永远不得再次派发；任何新的用户写意图，包括会写入
   证据或改变领域状态的显式 reconcile，必须生成新 ID。
2. Gateway 在调用任何领域服务之前，以 SQLite 事务或等价耐久存储写入 user、device、operationId、方法、目标引用、请求指纹和 `in_progress`。仅内存登记不合格。
   协议版本、认证、能力、schema、长度和明显参数错误在登记前拒绝，不派发领域调用，也不是可恢复的“已提交操作”；用户修改参数后重新发起时必须生成新 `operationId`。
3. 请求指纹覆盖协议版本、能力/方法 revision、规范化目标和参数。相同 ID 但指纹不同返回 `operation_id_reused`，既不覆盖旧记录，也不派发新请求。
4. 进程在 `in_progress` 时重启、原处理连接被替代或失去执行协作证据，都不自动重派。只有领域合同明确证明调用尚未离开 Gateway 时可回到 `rejected`；一旦可能触达目标就必须 CAS 为 `outcome_unknown`。
5. `operation.status` 是只读查询。账本中没有记录且未过期时返回 `not_seen`；由于必须先持久登记再派发，`not_seen` 允许客户端在重连后只发送一次同一 `operationId`。历史已过期返回 `operation_history_expired`，客户端不得重新使用旧 ID，也不得把“过期”当作失败。
6. 通用移动账本不保存秘密、完整 Prompt、模型输出、终端输出或大文件。成功结果只存稳定资源引用和有界安全元数据。涉及一次性秘密的接口不能通过移动协议回传秘密值。
7. 已有持久操作账本的域，例如输入控制、委派取消/运行、任务操作和模型任务，直接复用该域的状态与 CAS fence。协议层增加 `operationId` 映射或统一回执投影，不建立第二个互相竞争的真源。
8. 现有可能回放 HTTP 响应的中间件不直接暴露给移动协议。需要接入时，应抽出服务层操作包装器，使手机只得到回执并通过授权 read model 读取结果。
9. 账本保留期、清理和查询响应不得早于相应领域执行记录；默认至少 30 天，高风险域沿用其更长保留规则。清理后不得把旧操作 ID 当成新操作接受。
10. 用户手工核对未知结果属于显式领域操作，必须携带新 `operationId` 和独立证据。它不能把旧操作改成成功，也不能重放旧请求。任务中心仍没有通用 retry。

客户端本地写状态机：

```text
idle
  -> sending(operationId)
  -> waiting_receipt
       -> accepted | completed | rejected
       -> disconnected_uncertain
            -> reconnect
            -> operation.status(operationId)
                 not_seen     -> resend same operationId once
                 in_progress  -> wait / query again
                 accepted     -> success-of-submission
                 completed    -> known result
                 rejected     -> known no-op
                 outcome_unknown -> manual reconciliation only
```

`disconnected_uncertain` 不能被 UI 显示成失败、草稿已发送或成功。

客户端查询原 `operationId` 只用于读取旧账本，不创建新操作；因此“允许旧 ID 做
只读核对”和“所有新写操作使用新 ID”不是例外关系。客户端不得把
`safeToResendSameOperationId`、历史 UI 状态或人工核对入口解释为未知写操作的
自动或手动重放许可。

### 7. Snapshot、增量订阅与恢复

列表和实时页面使用显式 read model。订阅只传递只读投影，不能触发 Provider、模型或任务。

```ts
type StreamCursor = {
  streamId: string;
  epoch: string;
  seq: number; // 从 1 开始，连续递增
};

type SubscribeParams = {
  topic: string;             // 如 session.transcript / inbox.attention
  target?: OpaqueResourceRef;
  fromCursor?: StreamCursor;
  pageLimit?: number;
};

type SubscribeResult = {
  subscriptionId: UUID;
  topic: string;
  mode: "snapshot_first" | "replay_then_live";
  cursor?: StreamCursor;
};

type StreamEvent = {
  v: 1;
  type: "stream";
  subscriptionId: UUID;
  topic: string;
  event:
    | { kind: "snapshot"; page: unknown; final: boolean; cursor: StreamCursor }
    | { kind: "delta"; delta: unknown; cursor: StreamCursor }
    | { kind: "resync_required"; reason: ResyncReason; nextCursor?: StreamCursor }
    | { kind: "closed"; reason: string };
  ackRequired: boolean;
};

type StreamAck = {
  v: 1;
  type: "stream.ack";
  subscriptionId: UUID;
  cursor: StreamCursor;
};
```

1. Snapshot 是权威起点，增量只能是相对精确 snapshot 或前一个连续 cursor 的变更。Gateway 必须原子处理“建立订阅、读取 snapshot、开始缓冲增量”，避免 snapshot 与后续事件之间出现空洞或重复。
2. 每条 stream 的 `epoch` 在生产者实例创建或重建时改变，`seq` 严格连续。客户端仅在 `epoch` 相同且 `seq === last.seq + 1` 时应用增量；其他情况停止应用并要求 resync。
3. Gateway 每个订阅提供有界热缓冲，默认 200 项或 4 MiB。`fromCursor` 命中和连续 replay 可以使用；epoch 改变、cursor 过期、越过当前尾或缓冲淘汰时返回 `resync_required`，随后从新 snapshot 开始。重放容量不是持久历史，也不是离线变更日志。
4. Snapshot 可分页，每页 `final: false` 直到最后；客户端在整份 snapshot 收齐并验证 cursor 前不应用后续 delta。分页 token 和 stream cursor 是不同合同，不能互换。
5. 客户端对每个已应用的 snapshot/delta 发送 `stream.ack`，ack 是幂等的流控控制，不创建写操作回执。Gateway 最多允许 128 个未确认事件，达到窗口时暂停该订阅而不丢弃事件；持续过慢可返回 `slow_consumer` 并关闭订阅。内存队列不得随后台手机无限增长。
6. 重连并继续只读显示可以按 cursor replay；无法证明连续时必须重新 snapshot。恢复快照不重发任何写操作。
7. 审批、user-input、一次性授权句柄和命令回执不作为历史事件重放。新订阅先得到当前权威 pending 状态的 snapshot，再得到新变化；旧连接上的 handle 在新连接中默认失效，当前 pending 项生成新 handle。提交已失效 handle 返回 `not_found` 或 `conflict`，不能猜测原请求。
8. 长 transcript 采用“最新窗口 snapshot + 向前分页 + live tail”。初始不返回全量历史；向前读取使用独立 `pageToken`，实时更新只使用 `StreamCursor`。
9. `resync_required` 的原因固定为 `epoch_changed`、`cursor_expired`、`cursor_ahead`、`buffer_overrun`、`schema_changed` 或 `server_reset`。客户端丢弃不完整增量，显示恢复状态，不把旧数据伪装成最新。

### 8. 分页、附件与大对象

1. 普通列表分页使用不透明 `pageToken`，绑定用户、设备、资源、筛选条件和过期时间；token 不是登录凭据，不泄露 SQL 或绝对偏移。默认 50 项、最大 200 项，过期返回 `page_token_expired` 并从头读取。
2. 大文件不塞进 JSON/base64，也不让客户端提交 Windows 路径。附件采用 staged upload：

```text
attachment.upload.begin
  -> { uploadId, chunkSize, expiresAt }
attachment.upload.chunk(uploadId, offset, sha256, bytes)
  -> { committedBytes, ranges }
attachment.upload.status(uploadId)
  -> { ranges }
attachment.upload.complete(uploadId, totalBytes, sha256)
  -> { attachmentId, metadata }
```

3. 上传块以 `(uploadId, offset, sha256)` 确定重放：相同块重复只确认，不重复写；同 offset 不同内容返回 `conflict`。断线可按 committed ranges 续传。完成时验证大小、摘要、媒体魔数和现有服务端限制，产生租户/设备/授权范围绑定的不透明 `attachmentId`。
4. 上传完成不自动授权业务动作。发送、审批或模型请求必须显式引用 `attachmentId`，由领域服务再次检查。临时对象有过期清理；取消日志不记录文件名中的敏感信息。
5. 下载通过 `attachment.open` 取得有界 `transferId` 和范围读取能力，按 offset 流式传输并校验摘要。不得返回任意文件 URL、未脱敏路径或长期 bearer URL。
6. 二进制块复用协议连接，格式固定为：

```text
u8 version=1
u8 transferKind (1=upload, 2=download)
u16 reserved=0
16-byte UUID transferId
u64be offset
u32be payloadLength
32-byte SHA-256(payload)
payloadLength bytes payload
```

   接收方必须先验证长度、transfer 授权和摘要再消费；附件失败只影响所属传输/操作，不能把半截文件提交为完整对象。

### 9. 取消、超时与模型调用

1. 通用 `cancel` 只能取消尚未派发的读取、等待中的只读请求或 subscription。它不撤销已经派发的写操作，也不恢复旧操作。
2. 会话打断、审批拒绝、任务取消、模型停止等是各自领域显式 operation，具有自己的权限、回执和未知结果语义。通用协议层不能把它们改写成“取消原请求”。
3. `assistant.chat.start` 接受异步操作：Gateway 持久创建 Windows 侧 turn 后返回 `accepted + resultRef`，模型调用与流式事件由 Windows 持有。手机断线不取消调用，重连通过订阅 cursor 或新 snapshot 恢复；不得为了恢复 UI 再次调用模型。
4. 模型停止是新 operation，可能回执 `accepted | rejected | outcome_unknown`。模型供应商已开始计费但连接中断不能推定未调用。
5. 协议不提供通用重试。只读请求和连接可按退避重试；写操作只能按上述 `operation.status` 规则恢复。

### 10. 错误模型

```ts
type ProtocolError = {
  code: ProtocolErrorCode;
  messageKey: string;              // 客户端本地化键，不直接展示上游原文
  detail?: string;                 // 有界、已脱敏诊断
  operationId?: UUID;
  resource?: OpaqueResourceRef;
  safeToRetrySameOperation: boolean;
  retryAfterMs?: number;
};
```

v1 稳定错误码至少包括：

- 协议与能力：`protocol_unsupported`、`protocol_violation`、`unexpected_message`、`not_ready`、`message_too_large`、`unsupported_capability`、`invalid_params`。
- 认证与资源：`unauthenticated`、`authorization_revoked`、`forbidden`、`not_found`、`conflict`、`rate_limited`、`busy`、`slow_consumer`。
- 订阅与分页：`resync_required`、`cursor_expired`、`page_token_expired`、`subscription_limit_reached`。
- 操作：`operation_id_reused`、`operation_in_progress`、`operation_outcome_unknown`、`operation_history_expired`。
- 传输与上游：`deadline_exceeded`、`transport_unavailable`、`upstream_failed`、`provider_unsupported`、`internal_error`。

规则：

1. `safeToRetrySameOperation` 只允许对确定性派发前错误或已证明可按同一操作安全重试的领域方法为 `true`；对任何 `outcome_unknown`、已派发写入和未知错误必须为 `false`。
2. 上游 stderr、HTTP body、堆栈、绝对路径、密钥和 Provider 原始 Prompt 不能直接进入 `detail`。使用固定 messageKey、稳定 error code 和有界脱敏文本。
3. 未知错误码按 `internal_error` 的保守语义展示，不得当成成功或自动重试写操作。

### 11. Gateway 域映射

协议不要求一 HTTP 路由对应一个方法。建议首批能力边界如下：

| 移动能力 | 复用的现有域 | 首批 read model / operation |
| --- | --- | --- |
| `core.workspace` | Projects、Workspaces、Hosts | 工作空间树与已验证能力 |
| `core.sessions` | Session index、Provider adapters、transcript | list、snapshot、subscribe、history.page、send、interrupt、fork |
| `core.inbox` | pending requests、user input、attention | inbox subscribe、审批/拒绝、表单提交、reconcile |
| `core.runs` | Task Center、delegations、Swarm | 只读任务/委派/Swarm 投影与已有显式取消 operation |
| `core.models` | ADR 0040 Direct Model Gateway | Endpoint 公开投影、assistant chat start/cancel、模型 turn 订阅 |
| `core.attachments` | Media/path/media-token 边界 | staged upload、下载、删除过期临时对象 |
| `core.usage` | Usage ledger、quota | 只读概述、设置投影与明确受限写入 |

已有 HTTP 路由需要逐步抽出共享应用服务时，重构必须保持全部 API 合同测试。迁移中的一个域只能有一个 handler 真源；不得为移动端复制会话、审批、任务或模型状态机。

### 12. 兼容、发布和可观测性

1. 实现受 `SOVREL_MOBILE_PROTOCOL=0|1` 显式特性开关保护，初始默认 `0`。开关关闭时不开放移动协议监听或 Relay 注册，不改变 Web/桌面启动。ADR 0039 未完成身份边界前不得在公网开启。
2. 发布顺序固定为：schema 与假 Server 合同测试；经 SSH 的只读握手/订阅；通过 E2EE Relay 的只读恢复；写操作账本；附件与模型；最后才由适配器开放公共 Relay。每一阶段都能独立关闭。
3. Gateway 可以同时服务旧版桌面 HTTP 与 mobile v1。未来支持多个主版本时必须显式发布矩阵，不在连接内静默降级。
4. 指标只记录协议版本、方法、能力 revision、字节数、延迟、错误码、重连/resync 和操作终态计数。禁止记录 params、Prompt、正文、文件名、路径、token 或签名。
5. 每个客户端操作与服务端日志可以用随机 `operationId` 关联；它不是身份或授权凭据，日志保留仍受隐私期限约束。

## State Machines

### 连接状态机

```text
disconnected
  -> transport_authenticated
  -> hello_sent
  -> ready
  -> draining | closed
```

只有 `ready` 接受请求和订阅。传输认证失败不能进入 `hello_sent`；版本不匹配在 `hello_sent` 结束。连接断开不改变任何已接受领域任务的终态。

### 订阅状态机

```text
idle -> subscribing -> replaying_or_snapshot
     -> live -> paused_by_ack_window -> live
     -> resync_required -> snapshotting -> live
     -> closed
```

客户端只能在 snapshot 完整、cursor 连续时进入 `live`。`resync_required` 后丢弃不完整 delta 假设；ack 只能推进已应用到本地的连续 seq。

### 操作状态机

```text
not_seen
  -> in_progress
       -> accepted | completed | rejected
       -> outcome_unknown

in_progress + process/connection loss before proof of non-dispatch
  -> outcome_unknown
```

`accepted`、`completed` 和 `rejected` 是操作回执终态，领域资源仍可继续演化；`outcome_unknown` 不能由协议自动回到 `in_progress`。

## Non-Goals

- 不把任意 HTTP、SSE、WebSocket 或 Provider JSON-RPC 透传到手机。
- 不在协议层提供通用任务 retry、写入队列、自动重放或后台离线发送。
- 不把审批决定、敏感一次性响应、完整模型输出或终端输出存入通用幂等账本。
- 不承诺跨 Gateway 重启的会话事件持久重放；需要历史时重新读取权威 snapshot。
- 不在本 ADR 定义具体加密算法、配对码、SSH 通道或 Relay 路由凭据，这些属于 ADR 0039。
- 不让手机直接运行 Codex、Claude、AGY、Node Gateway 或模型推理。

## Consequences

- 正面：SSH 与 Relay 共用一套经过认证、能力协商、订阅恢复和写安全的合同；移动 UI 不依赖浏览器 Cookie/CSRF/SSE 细节；Windows 仍是业务与凭据的单一真源。
- 正面：手机断线后可以安全区分已知结果与未知结果，避免重复发送 Prompt、重复审批和重复模型计费。
- 成本：每个写域必须接入耐久操作账本或复用已有领域 fence；只返回回执再读取资源会增加一次网络往返，但避免回放秘密/无界响应。
- 成本：订阅需要 ack 窗口、epoch/seq、有界缓冲和 resync 测试；不能用简单“不断推整份 snapshot”冒充无限可靠历史。
- 约束：手机端首次实现比直接调用 REST 复杂，但长期可屏蔽 Provider 差异和移动网络故障。

## Acceptance Gates

1. **Schema 与帧**：所有核心消息有 JSON Schema/TypeScript 合同和 golden 正负例；重复键、非法 UTF-8、未知命令、超深度、超帧长和缺必填字段 fail closed。
2. **握手**：共同版本、无共同版本、重复 hello、未握手请求、能力 digest 改变和 Grant 撤销矩阵全部有确定性测试；认证前无任何业务方法可达。
3. **能力协商**：`unsupported` 与 `unknown` 均不能调用写入；客户端未知事件不会改变权威写状态；前后兼容规则有夹具。
4. **读订阅**：snapshot→delta 连续、乱序/缺口、cursor 过期、epoch 变化、缓冲淘汰、慢消费者、ack 暂停与恢复全部进入固定状态断言；恢复不丢、不伪造最新数据。
5. **写安全**：同一 `operationId` 并发、完成重放、参数冲突、进程重启、连接替代、账本过期分别得到规定状态；任何 `outcome_unknown` 路径的领域调用计数严格为 1，不能出现第二次派发。
6. **未知结果恢复**：传输在派发后断开，客户端重连查询只返回原回执；显式 reconcile 使用新 operation 且保留旧历史；ADR 0022 的 `offline`/`outcome_unknown` 无自动 retry。
7. **审批边界**：旧连接审批 handle 重连后失效，新 snapshot 重建当前 pending handle；旧 decision 不重放，重复/过期决定返回稳定错误。
8. **附件**：分段上传断点续传、重复块、冲突 offset、摘要失败、超限、过期和跨用户/设备访问负例通过；临时对象不能自动成为领域附件。
9. **模型恢复**：手机在 `assistant.chat.start` 已 accepted 后断线，Gateway 模型调用次数保持 1；重连只恢复流或 snapshot；stop 是独立 operation 且可返回 unknown。
10. **传输独立性**：同一协议测试向量分别经隔离 SSH 字节流适配器与 Relay 帧适配器运行结果一致；传输层看不到领域调用之外的明文解释能力。
11. **域一致性**：适配层复用的现有 sessions/requests/tasks/input-control/model 合同测试保持通过，没有复制第二套状态机；原有 HTTP/SSE 桌面回归为零。
12. **观测与隐私**：日志/指标审计确认不含 Prompt、对话正文、路径、模型 Key、Cookie、token 或签名；客户端错误必须来自固定消息键和有界脱敏详情。

移动真机上的键盘、后台挂起、真实推送和商店构建属于独立 Acceptance Issue，不用协议单元测试代替。

## Rollout Plan

1. **M13.6/M13.7**：建立 `packages/mobile-contracts` 与 Gateway 协议核心，先用内存/临时 SQLite fake domain 完成握手、能力、只读 snapshot 和错误矩阵。
2. **M13.8/M13.9/M13.10**：接入真实授权上下文、Relay/E2EE 或 SSH 适配器和 durable operation store，保持开关默认关闭。
3. **M13.17-M13.24**：移动端只消费能力清单；读取、审批、发送、模型和路由恢复逐域开放，所有写操作先过操作状态机。
4. **M13.29/M13.30**：自托管与公共 Relay 只有在协议写安全、附件和隐私审计全绿后启用；公共部署额外接受限流与隔离审查。

## References

- [docs/API.md](../API.md): Errors, ownership, operation IDs, SSE conventions
- [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md): Provider/Worker 边界
- [ADR 0018](0018-remote-entry-security-posture.md): 远程入口安全姿态
- [ADR 0022](0022-task-retry-boundary.md): Task retry boundary
- [server/src/idempotency.ts](../../server/src/idempotency.ts)
- [server/src/routes/sessions/stream.ts](../../server/src/routes/sessions/stream.ts)
