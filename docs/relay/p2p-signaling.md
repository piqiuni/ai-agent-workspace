# Relay 认证不透明 P2P 信令合同（#463）

本文定义 ADR 0041 的 P2P 信令实现边界。它不新增公网明文信令 URL、UDP 信令
端口、TURN、VPN 或移动端路径选择器，也不修改现有 Cloudflare HTTP/2 Relay
数据面。

## 1. 信任边界

| 组件 | 可以处理 | 不可获得 |
| --- | --- | --- |
| `RelayServer` / `RelayP2PSignalingBridge` | 已认证 WSS route/role、固定外层帧头、帧长/数量/时序、按 route 聚合配额 | Noise 密文内容、会话 ID、消息类型、摘要、候选、令牌、原始载荷 |
| `P2PSignalingExchange` | 经 endpoint Noise 会话解密后的 #465 信令信封、摘要、序号、短时信令载荷 | 业务 `mobile-protocol-v1` 帧、设备长期私钥、Noise 密钥 |
| `PublicRelayControlPlane.authorizeP2PSignaling` | 当前账户/设备/route 状态、配对身份、设备 key epoch | 客户端自报的授权修订、route generation、证书或私钥 |
| Gateway 绑定回调 | 当前权威 `grantRevision` 与 `routeGeneration` | 其他设备 grant、业务正文 |

`RelayServer` 永远不解析 P2P 信令密文。会话级摘要、角色、顺序、TTL、重放和确认由
Gateway/端点侧的 `P2PSignalingExchange` 验证；Relay 只执行外层认证的角色检查、
固定大小上限和独立 route 配额。

## 2. Relay 逻辑子通道

现有数据面帧保持原样：有效 `mobile-protocol-v1` Noise 外框以 4 字节大端长度开头，
最大值 `65,539`，因此不会以 ASCII `SRP1`（`0x53525031`）开头。Relay 仅把以
`SRP1` 精确开头的帧识别为独立 P2P 信令子通道，不改变数据帧的透传语义。

所有整数均为无符号大端：

```text
0..3    ASCII "SRP1"
4       version = 1
5       type: 1 = opaque signaling envelope, 2 = relay reject
6       role: 1 = Gateway, 2 = Mobile
7       flags = 0
8..11   payloadLength
12..    payload
```

- `type=1` 的 `payloadLength` 必须为 `1..65,536`，`payload` 原样转发，不解析。
- `type=2` 的 `payloadLength` 固定为 1，负载是拒绝码：
  `1=invalid_frame`、`2=role_mismatch`、`3=frame_too_large`、
  `4=quota_exceeded`、`5=counterpart_offline`、`6=service_unavailable`。
- 帧头中的 role 必须等于该连接 JOIN 后认证的 role；角色互换被确定性拒绝。
- 信令载荷上限 `64 KiB`，独立于数据面 `maxFrameBytes`。
- 每 route 的独立令牌桶默认允许 `32` 个信封 / `256 KiB` / `15 s`。桶只按 route
  ID 计数，不保存会话、设备或载荷。令牌耗尽时发送 `quota_exceeded` 拒绝帧。
- 所有以 `SRP1` 开头的输入（包括截断、版本/长度错误、角色错误和超额帧）都在解码或
  拒绝前扣减该 route 的信令配额；即使单帧字节超过剩余/总字节额度，也会消耗一个
  frame token 并把剩余 byte token 清零，不会原样保留全部额度。每 route 还限制为每
  `15 s` 最多 `4` 个拒绝帧/审计事件；超过后静默丢弃信令，不再放大拒绝帧或日志，
  也不关闭健康数据面。
- `64 KiB` 信令上限独立于数据面 `maxFrameBytes`（例如 `4,096`）。启用子通道时
  WSS payload 上限取两者较大值，先分类再执行数据面限制；非 `SRP1` 数据帧超过
  `maxFrameBytes` 仍以 `1009 frame_too_large` 关闭。

拒绝或超额不会关闭仍健康的 Relay 数据连接；只有已有认证撤销（`4012`）、控制面
不可用（`4011`）、协议违规、慢消费者或心跳失败按原有规则关闭连接。
可用 `p2pSignaling: { enabled: false }` 禁用该子通道，此时所有帧仍按原数据面透传。

## 3. 端点/Gateway 信令交换

`P2PSignalingExchange` 是 Gateway/端点侧的唯一语义权威，不是 Relay 持久存储。
调用者必须从已认证 Relay 连接派生 `P2PSignalingPrincipal`
（`connectionId`、`routeId`、`role`），不能接受客户端直接填写这三个字段。

### 3.1 会话与票据绑定

`openSession` 只允许 Gateway role，并绑定以下严格字段：

```text
version, routeId, p2pSessionId, gatewayId, deviceId,
gatewayKeyEpoch, deviceKeyEpoch, grantRevision, routeGeneration,
capabilitySetDigest, p2pPolicyRevision, killGeneration,
bootstrapDigest, candidateTicketDigest, connectionNonce,
sessionScopeDigest, issuedAt, expiresAt
```

- `openSession` 只接受 Gateway 已经验证 #465 `CandidateTicket` 签名与字段后投影出的
  绑定；`candidateTicketDigest` 必须是该已验证票据正文的规范摘要。
- `openSession` 同时接收已验签票据投影 `ticket`：
  `allowedIceProfiles`、`candidatePolicy`、`limits`。投影必须保持 UDP-only、
  `turnEnabled=false`、`publicStunEnabled=false`、`gatherRelay=false`；
  `gatherSrflx=true` 要求存在 `self-hosted` STUN profile。`maxCandidatesPerEnd`、
  `maxSignalingEnvelopes`、`maxEnvelopeBytes`、`maxTotalCiphertextBytes` 同时受
  Exchange 全局硬上限与票据投影较小值约束。
- `p2pSessionId` 是小写 UUIDv4；`connectionNonce` 和所有摘要均为小写 64 位
  SHA-256/32 字节十六进制，nonce 不得全零。
- `sessionScopeDigest` 必须等于按 #465 `sessionScope` 规范字段顺序计算的 SHA-256；
  客户端不能单独修改其中任一绑定字段后保留旧摘要。
- 票据 TTL 固定为 `15,000 ms`，它也是当前信令会话的短租约；`issuedAt` 不得超前于
  服务端时间，租约到期不滚动续期（活动直连的 60 秒 `p2pLease` 续租属于后续切路实现）。
- Gateway 提交的 `routeId`/身份/key epoch 必须匹配控制面当前值；
  `grantRevision` 与 `routeGeneration` 必须匹配 Gateway 当前权威值。
- 同一 `(gatewayId, deviceId)` 只保留一个活动尝试；新票据会立即作废旧尝试。
  全局默认最多 `4` 个并发尝试、`8` 个活动会话；计数前先驱逐过期会话。

### 3.2 信封与阶段摘要

`submit` 接受 #465 `p2p-signaling-v1` 形状的严格对象（未知顶层字段拒绝，允许受限
`extensions`）：

```text
v=1, type, p2pSessionId, senderRole, seq, nonce,
sentAt, expiresAt, sessionScopeDigest, signalingBindingDigest
```

按 `type` / 阶段允许的附加字段：

| 类型 | 附加字段 | 阶段规则 |
| --- | --- | --- |
| `offer`（仅 Mobile，`seq=1`） | `offerDigest`, `webrtcDescription` | 不得出现最终摘要；重算 Offer 描述摘要并匹配 `signalingBindingDigest = SHA-256("sovrel-p2p-signaling-binding-v1\0" \|\| sessionScopeDigest \|\| offerDigest)` |
| Answer 前 `candidate-batch` / `end-of-candidates` / `close` | `candidates` / `candidateCount` / `reason` | 任一方可发；不得出现 `p2pBindingDigest` |
| `answer`（仅 Gateway） | `answerDigest`, `transportProfileDigest`, `p2pBindingDigest`, `webrtcDescription` | 重算 Answer 描述摘要并匹配最终 `p2pBindingDigest = SHA-256("sovrel-p2p-final-binding-v1\0" \|\| sessionScopeDigest \|\| offerDigest \|\| answerDigest \|\| transportProfileDigest)` |
| Answer 后 `candidate-batch` / `end-of-candidates` / `close` | 同上 | 必须同时引用并匹配已固化的 `signalingBindingDigest` 与 `p2pBindingDigest` |
| `confirm` | `p2pBindingDigest`, `connectionEpoch`, `commitTokenDigest` | 只能在 Answer 后；每个 role 至多一次 |

`candidate-batch` 携带 `1..32` 个候选，候选索引 `0..31` 在同一 role 全部批次中不得
复用；每个候选的会话、role、摘要、索引和字段都受 `candidateDigest` 约束并验证。
`end-of-candidates.candidateCount` 必须等于此前提交的候选总数；每个 role 累计最多
`32` 个候选。摘要缺失、占位、阶段错误、公式不一致或与原基础值不同均失败关闭。

`confirm` 不能只凭任意 64 位十六进制摘要或任意 `connectionEpoch` 推进状态。
调用者必须提供可信 `expectedCommitTokenDigest`，或提供当前 `writeFenceGeneration`
以便按 #465 计算并比较：
`SHA-256("sovrel-p2p-commit-token-v1\0" || p2pSessionId || connectionEpoch ||
routeGeneration || p2pBindingDigest || writeFenceGeneration)`（字段按 #465 的
canonical field encoding 编码，`p2pBindingDigest` 使用原始 32 字节）。缺失证明、
错误 epoch/generation 或摘要不符均拒绝。

Offer/Answer 的 `candidatePolicy` 必须与已验签票据投影**逐字段完全相等**（包括
`gatherHost`、`gatherSrflx`、`gatherRelay`、`trickle`、`maxCandidatesPerEnd`）；
候选批次在提交前逐项检查 UDP、profile、host/srflx 与 TURN-none 策略，并要求
`candidateIndex < min(Exchange per-role cap, ticket/policy maxCandidatesPerEnd)`。
`srflx` 需要
`gatherSrflx=true` 与 self-hosted STUN profile；`prflx` 只要求票据允许 UDP
profile，不额外要求 `gatherSrflx` 或 STUN。TCP、被禁止的 srflx、额外 profile、
越界 candidateIndex 或超额候选不会进入会话。
`extensions` 对齐 #465：仅允许受限命名空间的小写键、字符串/布尔/null/安全整数
（允许负数）；字符串禁止控制字符，并拒绝 `token`、`ssn`、`payload` 等敏感键名。

### 3.3 submit / query / confirm / expiry

- `submit(principal, envelope)`：验证角色、会话、主绑定、阶段、摘要、TTL、序号与全部
  上限后写入短时内存邮箱。每个 role 的 `seq` 从 1 连续递增，不回绕。
- `query(principal, {p2pSessionId})`：只返回**对方 role**尚未被当前调用者确认的信封，
  按原顺序返回；同一调用者不能枚举自己的外发信封或任何其他会话。
- `confirmReceipt(principal, receipt)`：调用者确认对方某个 `seq` 的
  `nonce + envelopeDigest`，其中 `envelopeDigest` 是规范排序 JSON 信封字节的
  SHA-256。确认必须从 1 连续递增；重复确认返回
  `duplicate_confirmation`，跳号返回 `confirmation_out_of_order`，摘要不符返回
  `tamper`。查询本身不推进确认游标。
- `expire(now?)`：把到期会话标为 `expired`、立即清空信令信封载荷并记录有限 tombstone。
  后续查询/提交/确认返回 `session_expired`，直到 tombstone 过期删除后返回
  `not_found`。

重复提交完全相同的 `(session, role, seq, nonce, 规范字节)` 返回
`duplicate=true`，不再次执行状态迁移。同键不同内容、重复 nonce、旧 seq、篡改摘要、
角色互换、跨会话或跨设备访问均拒绝；未知和跨会话访问统一得到 `not_found`，避免
枚举其他设备。nonce 去重集合是**会话级**而非按 role 分开，因此任一 role 复用对方
已用 nonce 也返回 `replay`。

### 3.4 上限与重试

默认硬上限：

| 项目 | 上限 |
| --- | ---: |
| 单票据 TTL | `15 s` |
| 单信封编码后大小 | `64 KiB` |
| 单会话信封数 | `32` |
| 单会话累计信封字节（Exchange）/ 密文字节（Relay） | `256 KiB` |
| 每 role 候选数 | `32` |
| 并发尝试 / 活动会话 | `4` / `8` |
| 每 `(route, role)` 操作令牌 | `32 / 15 s` |
| 连续失败重试 | `6` 次后阻断 |

未确认会话过期会累计失败计数；第 `n` 次失败后的服务端冷却为
`10 s * 2^(n-1)`，上限 `5 min`，第 6 次后返回 `retry_limit`。成功确认会清除计数；
App 回到前台、网络接口变化、Relay 重新认证或策略修订时显式调用
`resetRetryBudget`。抖动由客户端在服务端 `retryAfterMs` 上施加。

会话、tombstone、重试状态和限流 key 都有硬容量上限。会话过期或撤销后信封立即
清空；tombstone 最多保留 `5 min` / `4096` 条，不持久化、不跨进程提供离线队列。

## 4. 撤销与实时授权

`createControlPlaneP2PSignalingAuthorizer` 把
`PublicRelayControlPlane.authorizeP2PSignaling`（账户、配对设备、route、状态与
设备 key epoch）和 Gateway 当前 `grantRevision`/`routeGeneration` 回调组合为实时
授权器。每次 `openSession`、`submit`、`query`、`confirmReceipt` 都重新查询；不会
信任客户端自报值或上次缓存。

- 设备撤销、route 撤销、账户暂停/撤销或 key epoch 变化立即拒绝，并清空受影响会话。
- `grantRevision` 或 `routeGeneration` 变化会使旧会话进入 `stale_binding`。
- Relay 的 `disconnectRoutes` 继续以原 `4012` 同时关闭 Gateway/Mobile 连接及任何
  信令尝试；控制面不可用仍为 `4011`。
- 撤销后旧 Ticket、旧 Offer、旧候选和旧 nonce 不能复活。

## 5. 日志与审计边界

`P2PSignalingAuditEvent` 只有固定 7 个字段：
`timestamp`、`event`、`channel`、`role`、`outcome`、`code`、`bytes`。
它不包含 route ID、设备 ID、会话 ID、摘要、候选、IP、原始密文、令牌或业务内容。
`PublicRelayLogger` 的字段 allowlist 只新增 `channel`、`p2pSignalingBytes`、
`p2pSignalingFrames`、`p2pSignalingRejected`，并丢弃调用方传入的
`routeId`、`deviceId`、`p2pSessionId`、`remoteAddress`、`payload` 等字段。

Relay 聚合统计在 `RelayServer.stats()` 中与数据面分开：
`p2pSignalingFrames`、`p2pSignalingBytes`、`p2pSignalingRejected`。数据面
`forwardedFrames`/`forwardedBytes` 不包含信令流量。

## 6. 回归与故障边界

- `RelayServer` 继续无视未知业务帧内容，原有数据面、加入认证、`4011`/`4012`、
  心跳、慢消费者和 route 隔离语义不变。
- 信令格式错误、角色错误、超限、限速或对端离线只返回信令拒绝帧，不拆除仍然健康的
  Relay 数据连接。
- 信令服务失败、超时或暂时不可用时不触发业务重连风暴；端点保持 Relay 基础连接。
- 本实现不运行 WebRTC、STUN 发现、质量切换或真实设备验证；这些由 #464–#472
  继续实现和验收。

## 7. 验证入口

```powershell
npm --prefix relay run typecheck
npm --prefix relay run build
npm --prefix relay test
node --test relay/dist/test/p2p-signaling-exchange.test.js
node --test relay/dist/test/p2p-signaling-limits.test.js
node --test relay/dist/test/p2p-signaling-relay.test.js
node --test relay/dist/test/p2p-signaling-abuse.test.js
node --test relay/dist/test/p2p-signaling-contract.test.js
```

实现测试覆盖：完整 Offer/Answer/候选/确认生命周期、四段摘要绑定、角色互换、
重放、篡改、重复/乱序确认、过期、跨会话/跨设备、撤销与代际失效、大小/速率/并发/
候选/重试限制、commit token 证明、票据 ICE/profile/cap 拒绝、会话级 nonce 去重、
拒绝放大上限、64 KiB 与数据面限长解耦、扩展字段规则、确定性 fuzz、允许日志字段、
WSS 原样透传以及 `4011`/`4012` 保持。
