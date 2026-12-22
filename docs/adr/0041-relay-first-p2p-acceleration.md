# ADR 0041: Relay 优先与后台自动 P2P 直连加速

- Status: Accepted
- Date: 2026-12-23
- Work package: M14 / Issue #462
- Parent: #460（零配置 Relay 优先与自动 P2P 直连加速）
- Related ADRs:
  [ADR 0018](0018-remote-entry-security-posture.md)、
  [ADR 0022](0022-task-retry-boundary.md)、
  [ADR 0037](0037-mobile-companion-product-boundary-and-paseo-ia.md)、
  [ADR 0038](0038-mobile-remote-protocol-and-write-safety.md)、
  [ADR 0039](0039-mobile-device-trust-ssh-e2ee-relay-and-push.md)、
  [ADR 0040](0040-direct-model-gateway-and-agent-tool-boundary.md)
- Runtime evidence: [移动端与 Windows Gateway P2P 运行时可行性评估](../mobile/p2p-runtime-evaluation.md)
- Implementation issues: #463–#472

## Context

移动用户完成配对后必须立即获得可用连接。家庭 NAT、运营商 CGNAT、公司网络、
手机代理和系统 VPN 会阻止 UDP 打洞；即使打洞成功，WebRTC 路径也不一定比
现有 Relay 更快。因此，产品不能把“发现候选”“建立 DataChannel”或“理论距离更近”
当成连接成功。

现有 M13 合同已经规定：

1. Relay 始终是可用性兜底和当前主要跨公网路径，`mobile-protocol-v1` 在其上执行
   设备授权、Noise_IK 端到端保护、能力协商、写操作账本和订阅恢复。
2. 每个写操作具有 `operationId`；已派发但结果未知的写操作不能换路重放。
3. 每个 Route 连接必须经过 Gateway 对已配对设备、key epoch 和 grant 的实时认证。
4. Relay、STUN 与任何辅助服务都不能取得业务明文或设备长期私钥。

本 ADR 继承 M14 已经锁定的两个基线：`#447` 的真实 Windows Gateway 数据源、
设备授权和能力接线是唯一权威，P2P 不能另建业务入口；`#453` 的断线、切路、
未知写结果恢复规则是安全切换基线，P2P 不能降低其保证。现有 Cloudflare HTTP/2
Relay 继续是不透明兜底数据面，本 ADR 不修改其协议、Tunnel、域名或部署方式。

#461 的可行性评估进一步证明：

- 主运行时锁定为 `react-native-webrtc@155.0.2` 与
  `node-datachannel@0.33.7`（底层
  `libdatachannel v0.24.6`）；`werift@0.29.4` 只能在主运行时触发供应链、签名、
  ABI 或生命周期门禁时作为隔离备选，不能静默替换。
- 本机 Windows 环回测得 `node-datachannel` 的可靠有序二进制 DataChannel
  `maxMessageSize` 为 262,144 字节，`werift` 为 65,536 字节；这些数值和约
  20.63 MiB/s 的环回吞吐都不是蜂窝网络、Noise 双重加密或用户可用吞吐。
- 当前 Noise 分帧存在实际边界不一致：Rust 允许 65,507 字节应用载荷并生成
  65,539 字节外层帧，而 TypeScript `open()` 只接收最多 65,535 字节外层帧，
  实际只容纳 65,503 字节载荷。
- 没有安装包、真实 iPhone/Android、自建 STUN、跨 NAT 或前后台证据；MuMu 和
  Expo Go 都不能替代真机直连验收。

本 ADR 冻结 Relay 首连、后台自动尝试 P2P、实测更优后才切换的统一产品、协议、
安全、状态机和后续实现边界。它不实现生产代码、信令、STUN、移动/Gateway
适配器、部署、DNS 或发布开关；这些分别由 #463–#472 按本 ADR 实施。

## Decision

### 1. 产品路径：Relay 先接通，P2P 只在后台争取加速

1. **默认策略固定为 `relay-first + background-p2p`。** 配对或恢复连接时先建立
   Relay 认证和 `mobile-protocol-v1` 可用连接，再在上述连接保持可用的前提下
   后台尝试 P2P。首次可用、根快照、读取、写入和恢复均不等待候选收集、ICE、
   STUN 或直连质量。
2. **不提供 P2P 用户开关、网络模式、服务器地址、端口或候选选择。** 用户只完成
   配对；应用自动决定实际路径。现有 ADR 0039 中明确保留的 SSH/Relay 严格
   Route 偏好继续有效，P2P 不得绕过 `ssh-only`、`relay-only` 或已生效的失败
   冷却；本 ADR 不新增任何 P2P 模式选择器。
3. **用户状态只陈述已经生效的路径。** 当前业务路径为 Relay 时显示
   “正在通过中继连接”；只有完成身份认证、质量验证和切路提交后，才显示
   “已直连加速”。候选可用、ICE 检查中、认证中和质量采样中都不是“已直连”。
   UI 不显示 IP、端口、NAT 类型、候选类型、ICE/DTLS 状态或内部错误详情。
4. **Relay 是可用性合同，不是失败弹窗。** 没有自建 STUN、UDP 被阻断、对称 NAT、
   CGNAT、系统 VPN/代理接管、权限拒绝、后台挂起或质量不足时，自动保持或恢复
   Relay，不要求用户配置路由器、代理、VPN 或重试。
5. **直接模式不是新的业务实现。** 直连继续承载同一个 `mobile-protocol-v1`、
   同一个领域服务和同一套授权/写安全语义。P2P 只替换经过端到端认证的帧传输。
6. **初版不默认引入 TURN、VPN、Tailscale、Headscale、WireGuard、FRP 或公网
   STUN/TURN。** 这些方案不符合零配置边界，也不得成为 Relay 首连的前提。

### 2. 服务角色、可信职责与不可见信息

| 角色 | 可以处理的最小信息 | 明确不可获得或执行 |
| --- | --- | --- |
| Relay 数据面 | WSS 单跳身份、随机 route ID、帧长度/数量、流量时序、连接/限速/撤销控制、短期 IP 元数据 | 业务明文、Prompt、文件内容、完整令牌、设备长期私钥、P2P Noise_IK 帧或密钥 |
| Relay 认证的不透明信令交换 | 已认证 WSS route/role、帧长度/数量/时序、路由级带宽与连接配额；仅按原顺序转发密文 | 会话信封 ID/类型、候选地址/SDP/ICE 凭据/DTLS 指纹、业务载荷、密钥、可长期关联的用户身份 |
| 自建 STUN | UDP 源地址/端口、STUN transaction ID、短期映射地址及限流计数 | 设备/Gateway 身份、route ID、授权修订、业务帧、候选列表、令牌 |
| Windows Gateway | 已批准设备身份、授权、完整 P2P 状态和经 Noise 保护的协议内容 | 不能绕过本地授权；不能信任 Relay 或信令提供的身份/候选声明 |
| Mobile Device | 设备身份、本机候选/ICE 状态、经 Noise 保护的协议内容和不透明句柄 | 不能取得其他设备 grant、模型/SSH 密钥或 Relay 管理凭据 |

#### 2.1 认证的不透明信令

`p2p-signaling-v1` 只交换建立 P2P 会话所需的 Offer、Answer、候选、结束候选、
身份/绑定确认、关闭和重试控制。它不承载 `mobile-protocol-v1` 的业务请求或事件。

1. 信令只在已经通过 ADR 0039 认证的 Relay 路由上交换，并在设备与 Gateway 之间
   使用现有端到端 Noise 会话保护；不得新增公开明文信令 URL、未认证 WebSocket、
   UDP 信令端口或绕过 Relay 的地址交换。
2. Relay 只验证外层连接确实属于已批准且未撤销的 route、发送 role 正确并执行路由级
   速率/字节/连接配额；它按原顺序转发密文，不解析会话 ID、消息类型、TTL 或确认。
   会话级顺序、TTL、租约、重放和确认由端点及 Gateway 在 Noise 内验证。候选、
   ICE ufrag/password、DTLS 指纹和 SDP 摘要只有在端点 Noise 会话内才可见。
3. 端点收到信令后必须独立校验 ADR 0038/0039 的当前身份、`keyEpoch`、
   `grantRevision`、协议版本、能力摘要、route generation、会话 ID、序号、nonce、
   TTL 和候选票据。信令中的“已确认”不是授权或身份证明。
4. Gateway 为信令交换与 Relay 业务数据使用逻辑隔离的配额和日志字段，Relay 只
   执行聚合路由限额。信令失败、超时或暂时不可用不得关闭仍健康的 Relay 业务
   连接；只有认证撤销、租约/密钥失效或协议违规才关闭对应连接。
   Relay 可按已认证的 route role/逻辑子通道或控制面预约对信令分配独立配额，
   但该分类只能来自外层认证元数据，不能依赖解析密文。
5. 直连提交后，Relay 只保留低频控制、租约续期、远程关闭、撤销和兜底维护；
   Signaling 服务不得转发直连业务帧，也不得成为数据中继路径。

#### 2.2 STUN 的单一职责

1. STUN 只回答“该 UDP 端点在外网被观察到的地址是什么”。它不配对设备、不授权
   连接、不保存候选、不校验业务身份、不转发任何业务数据。
2. 初版只允许由部署配置显式指定的自建 STUN；公共 STUN、STUN over Cloudflare
   Tunnel 和 TURN 默认全部禁用。STUN 必须使用独立 UDP 入口；Cloudflare HTTP/2
   Relay 和共享 Tunnel 不能被假定可代理 UDP STUN。
3. STUN 响应只是未经认证的地址提示。端点不得仅凭响应切换，必须通过 ICE 检查、
   DTLS/DataChannel 和新的 Noise_IK 身份握手确认实际对端。
4. STUN 只记录聚合健康、速率和错误的短时指标；不得记录设备 ID、route ID、令牌、
   业务内容或长期原始 IP。地址映射信息只保留完成当前尝试所需的最短时间。

### 3. 不可变绑定与全新的 P2P Noise_IK 会话

每条 P2P 会话使用独立的 `p2p-binding-v1`，不得把 Relay 会话的 Noise 状态、
临时密钥、序号、连接 epoch 或订阅游标迁移到直连。

#### 3.1 两阶段 transcript 与最终绑定

Offerer 在创建初始 Offer 时还不知道 Answer 和最终协商的 transport profile，
因此 P2P 不能要求初始 Offer 携带最终 `p2pBindingDigest`。合同固定使用两阶段
摘要链：

1. **Session scope（Ticket 阶段）**：以下字段按长度前缀大端规范编码并计算
   `sessionScopeDigest`：

   | 字段 | 语义 |
   | --- | --- |
   | `bindingVersion` / `protocolVersion` / `transportVersion` | 分别固定为 `p2p-binding-v1`、`mobile-protocol-v1`、`p2p-transport-v1` |
   | `gatewayId` / `deviceId` | ADR 0039 的稳定不透明身份 |
   | `gatewayKeyEpoch` / `deviceKeyEpoch` | 当前已批准身份密钥代际 |
   | `grantRevision` | Gateway 当前移动授权修订；不是手机自报值 |
   | `capabilitySetDigest` | 当前 Relay 连接协商出的能力摘要 |
   | `p2pPolicyRevision` / `killGeneration` | 生效的 P2P 策略（含质量策略修订）和远程关闭代际 |
   | `routeGeneration` | Gateway 为该设备核心路由签发、单调递增的路由代际 |
   | `p2pSessionId` | Gateway 签发的随机、短时、单次 P2P 尝试/会话 ID |
   | `candidateTicketDigest` | 候选票据的领域分离 SHA-256 摘要 |
   | `bootstrapDigest` | 已批准配对 bootstrap 的摘要 |
   | `connectionNonce` | Gateway 在 Ticket 中生成的 32 字节非零 CSPRNG 随机数；每次尝试唯一且不重用 |

   `sessionScopeDigest` 的领域前缀固定为
   `sovrel-p2p-session-scope-v1\0`。

2. **Signaling binding（Offer 阶段）**：手机构造规范 Offer 后计算
   `offerDigest`。Offer/Answer 摘要覆盖完整规范 WebRTC description、ICE
   ufrag/password、DTLS 角色与证书指纹以及候选策略，但不覆盖后续 trickle
   candidate 行；候选信封由当前 Noise 会话认证并最终由 ICE/Noise 验证。
   `signalingBindingDigest` 只在此时形成：

   ```text
   signalingBindingDigest =
     SHA-256("sovrel-p2p-signaling-binding-v1\0"
             || sessionScopeDigest || offerDigest)
   ```

3. **Final P2P binding（Answer 阶段）**：Gateway 验证 Offer 与
   `signalingBindingDigest`，构造规范 Answer，协商出唯一
   `transportProfileDigest`（DataChannel 标签、可靠有序属性、分帧版本及最终
   最大消息/外框大小），然后计算：

   ```text
   p2pBindingDigest =
     SHA-256("sovrel-p2p-final-binding-v1\0"
             || sessionScopeDigest || offerDigest
             || answerDigest || transportProfileDigest)
   ```

   `p2p-binding-v1` 与 P2P Noise 只绑定这个最终
   `p2pBindingDigest`；`signalingBindingDigest` 只用于 Answer 生成前的信令。
   任何消息不得用占位符、`null` 或猜测值代替尚未形成的摘要。

`routeGeneration` 在以下任一事件发生时由 Gateway 在持久事务中递增，旧值立即失效：

1. 该设备建立新的已认证 Relay transport session，或 Gateway 恢复/重建该路由；
2. 配对 Route descriptor、Gateway/设备 key epoch、grant revision、能力摘要或
   P2P 策略修订改变；
3. 设备撤销、租约终止、远程关闭代际提高或 Gateway 升级/重启导致会话不可证明；
4. 移动端进入新的前后台周期或网络接口时先本地作废旧尝试；Gateway 在下一次已
   认证 Relay session 或显式 generation reset 事务中递增，即使尚未观察到断线。

同一代际内可以对一次 `p2pSessionId` 追加候选，但每次网络路径改变、ICE 失败、
后台恢复或重新尝试都必须取得新票据、新 `p2pSessionId` 和新 Noise 会话。不得对
旧连接执行“保留旧 Noise `SymmetricState`/会话密钥的 ICE restart”。

#### 3.2 新的 P2P 绑定 Noise 握手

1. 主角色固定为：**手机是 WebRTC Offerer 与 Noise_IK Initiator；Gateway 是
   Answerer 与 Responder。** Gateway 不主动向后台手机发起 Offer；它通过策略和
   ticket 控制是否响应，因此不需要双 Offer glare tie-break。
2. 在 DataChannel/DTLS 已连通后、任何 `mobile-protocol-v1` 消息之前，双方必须
   建立全新的 `Noise_IK_25519_ChaChaPoly_BLAKE2s` 会话。临时密钥、Noise 握手
   状态和记录密钥全部新生成，不能复用 Relay 会话、旧 P2P 会话或进程重启前状态。
3. P2P Noise 使用独立协议域 `SovrelMobileE2EE/p2p/v1\0` 和 Answer 阶段形成的
   最终 `p2pBindingDigest`；现有 `relay`/`ssh` 的 ADR 0039 线格式保持不变。
   双方从各自固定的 Ticket、Offer、Answer 和协商 profile 重新计算该摘要，不能
   信任对端单方面发送的值。握手必须校验对方已批准静态公钥、双方 key epoch、
   完整绑定以及最终摘要；任一字段缺失、过期或不匹配立即关闭直连。
4. DTLS 只保护当前 WebRTC 单跳，不是设备身份或最终授权依据。DTLS 证书指纹、
   ICE 凭据和候选策略必须进入 Offer/Answer 摘要，但 Gateway 仍只以 ADR 0039
   的已配对身份和实时数据库授权为准。
5. Gateway 在每个异步等待之后、Noise 完成时、首个协议消息前、质量通过后、
   切路提交前、每次租约续期和撤销事件中重新查询设备/grant/撤销状态。挂起的
   握手不能复活已撤销设备或旧授权修订。
6. 双方分别维护 Relay 与 P2P 的 Noise 序号、nonce 和关闭状态。打开 P2P 会话
   不能重置或重新使用 Relay Noise 密码状态。

### 4. 信令、候选票据与重放边界

#### 4.1 角色、消息和会话生命周期

1. 手机先通过已认证 Relay 通道请求 Gateway 为一个仍然有效的 `routeGeneration`
   签发 `p2pAttemptTicket`。Gateway 只有在设备已配对、未撤销、grant 可用、
   客户端/协议兼容、策略允许且 Relay 基线健康时才签发。
2. Ticket 至少包含 `p2pSessionId`、`routeGeneration`、协议/传输版本、允许的
   ICE/STUN profile、角色、最大候选/消息/字节数、签发时间、固定 `expiresAt`、
   策略修订、kill generation、计算 `sessionScopeDigest` 所需的全部字段，以及
   Gateway 签名/认证上下文。Ticket 不预填自己的摘要；双方从已签名规范 Ticket
   body 计算 `candidateTicketDigest`，再计算 `sessionScopeDigest`。
3. Ticket 从签发起固定有效 15 秒，不允许滚动续期。一个 Ticket
   只绑定一次 Offer/Answer 交换和该 `p2pSessionId` 内有限候选批次。Gateway
   签发新 Ticket 时，同一 `(gatewayId, deviceId)` 的上一个未完成 Ticket 和尝试
   立即作废，因此同一设备/Gateway 永不同时存在两个有效 Offer。
4. `p2p-signaling-v1` 至少区分 `offer`、`answer`、`candidate-batch`、
   `end-of-candidates`、`close`、`confirm`。每个信封都包含 `v`、
   `p2pSessionId`、发送 role、单调 `seq`、唯一 nonce、`sentAt`/`expiresAt` 和
   `sessionScopeDigest`；内容在端点 Noise 会话内保护。每个发送 role 的 `seq`
   从 1 开始独立递增，不允许回绕或复用。
5. 各阶段摘要引用必须精确匹配，不能提前填写未知摘要：
   - `offer` 包含 `offerDigest` 和刚由 `sessionScopeDigest + offerDigest`
     计算出的 `signalingBindingDigest`；禁止包含占位或猜测的最终
     `p2pBindingDigest`。
   - Answer 生成前的 `candidate-batch`、`end-of-candidates` 或 `close` 只引用
     `signalingBindingDigest`。
   - `answer` 是首个可携带最终摘要的信封：它必须同时包含
     `signalingBindingDigest`、`answerDigest`、`transportProfileDigest`、
     Gateway 计算出的 `p2pBindingDigest`，并与原 Offer 完全对应。
   - `answer` 之后的 `candidate-batch`、`end-of-candidates`、`close`、`confirm`
     必须同时引用 `signalingBindingDigest` 和最终 `p2pBindingDigest`。
6. Offerer 收到 `answer` 后必须从缓存的 Ticket/Offer/Answer 和协商 profile
   独立重算全部摘要；Gateway 收到后续信封时必须把它与已经 CAS 固化的
   Offer/Answer 记录逐字段比较。摘要缺失、阶段不对、引用不一致、Offer/Answer
   重复选择不同 profile 或算出的最终摘要不同均确定性拒绝并关闭该尝试。
7. 重复提交相同 `(sessionId, role, seq, nonce)` 且摘要引用与字节完全相同的封装
   是幂等确认，不得再次触发候选或状态迁移；同键不同内容、角色互换、过期
   Ticket、已消费 Ticket 或超出当前 `routeGeneration` 的输入均确定性拒绝并计数。
8. 一个尝试最多 32 个信令信封、每个信封最多 64 KiB、累计密文最多 256 KiB；
   单端最多 32 个有效候选条目。候选数量、速率、并发或租约耗尽后停止尝试并
   保持 Relay，不得不断重发。
9. Gateway 是 Ticket、会话、顺序、TTL 和确认状态的唯一语义权威。Relay 只在当前
   已认证 Relay/Noise 会话内按序转发不透明帧，不建立可按会话查询的候选缓存，
   也不提供跨连接拉取或跨租户枚举。Relay 不能根据密文内容决定切换、授权或重放
   业务 Noise 帧。

#### 4.2 会话状态与资源上限

候选、ICE、认证、质量和切路必须分别建模，不能压缩成一个 `connected` 布尔值：

```text
CandidateState = not_requested | gathering | complete | failed
IceState       = not_started | checking | connected | failed | closed
AuthState      = not_started | handshaking | authenticated | failed
QualityState   = not_started | sampling | passed | degraded | stale | failed
SwitchState    = blocked | preparing | barrier | committing | committed
                 | rolled_back | fallback_only
EffectivePath  = none | relay | direct
```

规则如下：

1. `CandidateState=complete` 或看到 `srflx` 候选只表示收到地址提示，不能推进
   `IceState`、`AuthState` 或 UI 的“已直连”。
2. `IceState=connected` 只在选定的 ICE pair 完成 WebRTC 连通检查且 DataChannel
   打开后成立；它仍不表示 Gateway/设备身份已认证。
3. `AuthState=authenticated` 只在新的绑定 Noise_IK 完成、静态身份匹配且双方
   重新计算出的最终 `p2pBindingDigest` 一致后成立；它仍不表示质量更优或允许切换。
4. `QualityState=passed` 只在完整 DTLS + SCTP/DataChannel + Noise 路径上的连续
   质量窗口满足生效策略后成立。
5. `SwitchState=committed` 且 `EffectivePath=direct` 后，UI 才显示已直连加速。
6. 任一阶段超时、关闭或收到无效/过期消息都取消该尝试的后续定时器并释放
   PeerConnection、DataChannel、原生 handle 和 P2P Noise session；Relay 基线
   连接始终保持可用。

#### 4.3 有界尝试与退避

1. 每台手机同一时刻只允许当前选中 Gateway 的 1 个 P2P 尝试；每个 Gateway
   每设备 1 个并发尝试，默认最多 4 个并发尝试和 8 个活动直连会话。达到上限时
   拒绝或排队前必须先驱逐过期会话，不能无限占用原生资源。
2. 尝试超时固定为上界：Ticket/信令 15 秒；从 Gateway 接受 Offer 到 ICE/DTLS
   15 秒；DataChannel 打开后的 Noise 握手 5 秒；切路准备和提交各自最多 5 秒。
   质量窗口长度和最低样本数由已验证的 `p2p-quality-policy-v1` 给出；缺少策略时
   不进入质量通过或切换。
3. 失败后按 10 秒起、2 倍增长、最大 5 分钟、±20% 抖动的退避重试；连续 6 次
   失败后停止自动尝试，直到 App 重新进入前台、网络接口变化、Relay 重新认证或
   策略修订改变。已撤销、策略关闭、协议不兼容和明确 UDP 不可用不进入重试循环。
4. 所有原生回调必须带 `attemptId`/本地 handle generation；旧 PeerConnection 的
   迟到 candidate、connected、message 或 error 回调不得推进新尝试。

### 5. DataChannel、Noise 记录与分片映射

#### 5.1 单一可靠有序 DataChannel

1. 每个 P2P 会话只打开一个名为 `sovrel-p2p-v1` 的**可靠、有序、二进制**
   DataChannel。不得使用无序/不可靠模式、部分可靠模式、媒体 Track 或额外数据通道。
2. **一条 DataChannel 二进制消息恰好送入一条完整的 Noise 外层帧。** 接收方不得
   把半条消息、多条消息或拼接后的字节交给 Noise `open()`。缺少外层长度、长度
   不等、超过本端协商上限或多条 Noise 帧合并在一条消息中都按协议违规关闭会话。
   握手阶段同样不得拼包：一条 DataChannel 二进制消息只含一条完整的 Noise 握手
   消息，最大为 `MAX_HANDSHAKE_FRAME_BYTES=4,096`；握手完成后才切换到上述外层
   记录格式。
3. 发送方在写入 DataChannel 前必须读取运行时实际协商的 `maxMessageSize`；
   只有双方共同支持且写入 `p2p-binding-v1` 的 `transportProfile` 才可使用。

#### 5.2 65,507 / 65,535 / 65,539 的固定边界

现有 Noise 记录是：

```text
Noise 明文 = 12-byte header + application payload
Noise 消息 = 12-byte header + application payload + 16-byte AEAD tag
外层传输帧 = 4-byte big-endian length + Noise 消息
```

因此共享合同冻结：

| 常量 | 字节数 | 说明 |
| --- | ---: | --- |
| `OUTER_LENGTH_BYTES` | 4 | 外层大端长度 |
| `RECORD_HEADER_BYTES` | 12 | ADR 0039 Noise 记录头 |
| `AEAD_TAG_BYTES` | 16 | ChaChaPoly 标签 |
| `MAX_NOISE_MESSAGE_BYTES` | 65,535 | 含记录头与 tag 的最大 Noise 消息 |
| `MAX_APPLICATION_PAYLOAD_BYTES` | 65,507 | `65,535 - 12 - 16` |
| `MAX_NOISE_OUTER_FRAME_BYTES` | 65,539 | `4 + 65,535` |

当前 TypeScript `RustNoiseSession.open()` 的 65,535 字节检查实际只容纳
65,503 字节应用载荷，却与 `seal()`/Rust 能产生的 65,539 字节帧不一致。
#465–#467 必须把共享常量、TypeScript/Rust 检查和测试向量统一到
`MAX_NOISE_OUTER_FRAME_BYTES = 65,539`；不得靠截断、拆分 Noise 外层帧或把
DTLS 当成 Noise 修复该错误。

`node-datachannel` 的 262,144 字节上限可以容纳 65,539 字节帧。
`werift` 的 65,536 字节上限比最大 Rust 外层帧少 3 字节，因此只有两种合法选择：

1. 主运行时继续使用完整 `maxNoiseApplicationPayload=65,507`；或
2. 切换备用运行时前，双方显式协商备用 transport profile
   `maxNoiseOuterFrame=65,536`、`maxNoiseApplicationPayload=65,504`，并把该值
   写入 `transportProfileDigest`、最终 `p2pBindingDigest` 和 Noise 绑定。

备用 profile 不得偷偷接收 65,539 字节帧或把 3 字节截掉；任一实现无法满足精确
边界时，该实现失败关闭而不是扩大上限。

#### 5.3 Noise 内的逻辑分片与重组

ADR 0038 的 snapshot 页可达 256 KiB、附件块可达 512 KiB，不能直接放入一条
Noise 记录。共享 `p2p-payload-v1` 必须在 **Noise 明文内部**分片，保持“一
DataChannel 消息 = 一整条 Noise 外层帧”的规则：

```text
logical mobile-protocol message
  -> p2p-payload-v1 fragments
  -> each fragment sealed as one Noise record
  -> one complete Noise outer frame
  -> one reliable ordered DataChannel binary message
```

1. 每个分片头至少包含：`version=1`、`kind`（JSON、二进制或内部 P2P 控制）、
   `messageSeq`、`fragmentIndex`、`fragmentCount`、`logicalLength` 和
   `fragmentOffset`。规范长度、字节序和摘要算法由 #465 固定 golden vectors；
   未知版本/kind/保留位必须拒绝。
2. `messageSeq` 从一个新的 P2P Noise 会话的 1 开始连续递增，一条完整
   `mobile-protocol-v1` JSON/二进制消息对应一个 `messageSeq`。不得把两个协议
   消息拼到一个逻辑消息，也不得让一个协议消息跨 P2P 会话继续。
3. 最大逻辑消息固定为 512 KiB，最多 16 个分片；分片不得交错，必须从索引 0 到
   `fragmentCount - 1` 连续到达，offset 等于此前分片长度之和，`logicalLength`
   与 `messageSeq` 在所有分片中一致，`logicalLength` 非零。接收方在分配重组
   缓冲前验证上限和累计长度。
4. 每条分片作为一个完整 Noise 记录的载荷，不改变 Noise 记录格式。接收方先对每条
   完整外层帧执行一次 Noise `open()`，再验证分片序号、长度和 offset。缺口、
   重复、乱序、超限或重组失败关闭 P2P 会话并要求重新认证，不能跳过坏帧继续业务。
5. 分片层对 `mobile-protocol-v1` 不可见。协议消息仍是完整 JSON/二进制块；
   `connectionEpoch`、订阅 cursor、request/response 和 operation ID 语义不变。
   `mobile-protocol-v1` 的 `2 MiB+` 对象不应传入此层，继续使用 ADR 0038 的
   分段或 transfer 合同。

#### 5.4 DTLS、SCTP 与 Noise 的双重成本

1. WebRTC 路径实际承载 `DTLS + SCTP/DataChannel + Noise`。DTLS 仍保护单跳，
   Noise 仍提供设备/Gateway 双方认证和端到端机密性；两者不可互相替代。
2. #466/#467 必须在目标 ARM 手机和 Windows Gateway 上测量完整栈的 1 KiB RTT、
   p50/p95、持续吞吐、CPU、内存、电量和断线率，并与同条件 Relay 基线比较。
   裸 DataChannel 或 Windows 环回 20.63 MiB/s 不能作为用户加速证据。
3. 当前 Gateway Noise sidecar 使用 stdio JSON-lines 和十六进制帧，每个二进制
   字节至少扩为两个十六进制字符，还包含 JSON 与管道开销。ADR 允许 #467 在保持
   `GatewayNoiseEngine` 语义和测试向量的前提下，按测量结果把 sidecar IPC 改为
   版本化二进制或受界批处理；这不构成新的安全边界，但必须先补完整栈对比数据。
4. 任何实现若只能通过关闭 Noise、跳过静态身份校验、把 DTLS 指纹当授权、降低
   分片边界或复用 Relay 密钥来提升吞吐，必须失败关闭，不能被列为合格替代。

### 6. 实测质量、阈值与迟滞

“理论更快”和“本轮可切换”是两个结论。只有同一网络状态下同时取得当前 Relay
基线和新路径完整栈样本，并满足版本化策略，才允许进入切路准备。

1. 质量探针只承载领域分离、无业务副作用的固定 Probe 帧，并在实际 Noise 会话内
   往返。至少测量真实端到端 p50/p95 RTT、持续吞吐、失败/超时比例和稳定性；
   不得把 ICE RTT、TCP/WebRTC 库统计或未加密环回数字直接带入用户结论。
2. 每个切换决定固定绑定 `p2p-quality-policy-v1` 的修订和完整参数。策略至少
   包含 relay/direct 的最低有效样本数、窗口时长、最小 RTT 改善、最小吞吐提升、
   最大 p95 退化、允许失败比例、连续通过窗口数、连续退化窗口数和再尝试冷却。
   **代码不得写死一个未经实测的全局百分比。** 缺少策略、策略过期、版本未知
   或安全域不匹配时，允许保留 Relay，不允许质量通过或自动切换。
3. 比较规则固定为：同一网络状态内的 Relay 与 Direct 样本均达到策略要求后，
   Direct 必须满足策略中的 RTT 或吞吐改善界，同时 p95 和失败率不得越过策略的
   退化界；仅一项 p50 瞬时更好不足以通过。阈值只由 #469/#471/#472 的测试与
   真机数据校准，并随策略修订回写。
4. 切换进入至少要求策略规定且不少于连续 3 个有效质量窗口；进入后持续抽样。
   离开 Direct 至少要求策略规定且不少于连续 3 个退化窗口，或立即响应 ICE/
   DataChannel/Noise 失败、网络变化、租约/策略/撤销失效。恢复后至少冷却策略
   规定且不少于 30 秒，禁止快速来回切换。
5. 策略由 Gateway 签名并随版本化 `p2p-quality-policy-v1` 下发；生产默认只接受
   经认证 Relay/Gateway 会话下发且与 `p2pPolicyRevision`、`killGeneration`
   校验通过的策略。收到更高 kill generation 后不得被旧缓存策略回滚。

### 7. 安全切换、旧路保温与写保护

本 ADR 显式修订 ADR 0039 第 8 节的 single-active-channel 规则：允许一个设备
同时保留 **一个当前活动 Relay 业务路径** 和一个 quarantined、只读、非派发的
staged P2P 准备连接。后者仅可执行 `hello/welcome`、影子 snapshot/resync 和
提交前校验，不能接收或派发业务 request/response、用户可见事件、approval handle
或写操作。任何一个时刻只有当前活动路径服务外部可见的 `mobile-protocol-v1`
协议操作；旧 Relay 在整个准备阶段持续可用并保持保温，直到安全提交完成才原子
退出业务派发并进入 standby/control。

正常直连加速切换只在以下条件全部成立时进入：

1. 当前 Relay 路径仍已认证、健康并有新鲜基线；
2. 新 DataChannel 已完成 ICE/DTLS，新的 P2P Noise_IK 已完成，质量通过；
3. `routeGeneration`、key epoch、grant revision、capability digest、策略修订、
   lease 和 kill generation 全部仍有效；
4. 旧路径和所有领域都没有 in-flight 写操作，也没有结果未知的写操作；
5. 新路径已经建立独立的 `mobile-protocol-v1` 连接、新的 `connectionEpoch`、
   `hello/welcome`、必要快照和订阅续接准备；旧连接 epoch 与 handle 不得复用；
6. `SwitchState` 不处于失败、回滚或 `fallback_only`。

#### 7.1 四步安全提交

1. **Prepare：** 手机在直连 Noise 会话上发起新协议连接，验证 `welcome`、能力
   digest、limits 和全新 `connectionEpoch`，预取必要快照和订阅窗口。此阶段
   连接保持 quarantined，只允许控制与影子只读 snapshot/resync，不得成为活动
   业务路径或接收业务操作；旧 Relay 继续服务全部外部协议操作并保持完整可用。
2. **Barrier：** 控制器进入短时写围栏并重新扫描操作账本。此时若仍有已知在途写，
   放弃本轮准备并继续使用 Relay；若用户又发起新写，则取消切换并在 Relay 上
   按原语义派发，不排队到新路径。
3. **Commit：** 双方通过直连发送带 `commitToken` 的 `prepare/ready/commit/
   committed` 控制握手。`commitToken` 绑定 `p2pSessionId`、新 `connectionEpoch`、
   `routeGeneration`、最终 `p2pBindingDigest` 和写围栏代次。任何超时、过期或
   状态变化回滚到 Relay。在双方都收到最终 `committed` 前，旧 Relay Noise/协议
   连接一直保持可用。
4. **Activate：** 最终确认后，`EffectivePath` 原子切换到 Direct，旧 Relay 协议
   业务连接进入 standby/control 状态，拒绝旧 `connectionEpoch` 的业务写；新路径
   从此独占业务帧。旧连接只在明确需要恢复时重新跑完整恢复流程，不能接收迟到
   的旧帧。

#### 7.2 退回与未知写

1. 直连质量退化时，只有通过安全边界才执行计划切换回 Relay；若此时有在途写，
   先阻止新写并等待已知回执。若出现硬失败，已经派发而未取得证据的写操作进入
   `outcome_unknown`，绝不因退回而重放。
2. 退回时 Relay 可以保持底层 Noise 热量，但 `mobile-protocol-v1` 必须生成新
   `connectionEpoch`（或重新认证后新建连接）、重新取得新快照、丢弃旧游标并重建
   当前订阅/审批 handle。旧直连帧、重复帧、缺口、旧 epoch 与旧连接关闭原因按
   ADR 0038 拒绝或触发 resync。
3. `outcome_unknown` 只允许用原 `operationId` 查询 `operation.status`；查询是
   只读核对，不是新写。用户显式新意图必须创建新 ID。旧路径和直连路径不能同时
   派发同一业务 operation。
4. 任何切换/退回都必须保留用户可见的写结果：`submitting`、`accepted`、
   `rejected`、`outcome_unknown` 不能被 UI 折叠为失败或成功。

### 8. 撤销、租约、远程关闭、重放与滚动升级

#### 8.1 短租约与失效

1. Gateway 为每个活动 P2P 会话签发独立 `p2pLease`，绑定 `p2pSessionId`、
   `routeGeneration`、`grantRevision`、策略修订和绝对到期时间。默认租约 60 秒，
   至少每 20 秒通过仍认证的 Relay 低频控制路径续期，绝对上限 8 小时；绝对到期
   必须重新取得 Ticket 和新的 Noise 会话。
2. 续期时 Gateway 重新读取实时设备、grant、撤销、key epoch、策略和 kill
   generation。租约过期、续期被拒、Relay 控制丢失超过到期时间或任何代际变化
   都立即停止新直连写，进入 Relay 恢复/只读核对流程。
3. 候选 Ticket 过期不恢复；P2P Noise 会话不能借“续租”延长 Ticket，必须用新
   Ticket 和新 `connectionNonce`。

#### 8.2 撤销与远程关闭

1. Gateway 的设备撤销/密钥轮换/grant 收缩事务必须原子地关闭 Relay 与 P2P
   会话、取消 Ticket、拒绝续租、清除本地 P2P handle 并向对端发送撤销事件。
   Relay 对已撤销设备的下一次 JOIN 或其路由上的任何信令立即拒绝。
2. `killGeneration` 是单调递增的远程关闭代际，优先级高于所有缓存策略。收到
   新代际后手机停止新 Ticket/候选/重试，直连只能在没有 in-flight/未知写时于安全
   边界回到 Relay。已经派发而未确认的写继续保持 `outcome_unknown`，不能通过
   强制切路重试。若安全边界到达前直连硬失败或绝对租约到期，直连必须关闭；
   未决写保留 `outcome_unknown`，Relay 仅进入只读恢复核对，禁止重放。
3. 协议/策略缺失、解析失败、过期或版本不兼容时，按保守行为不开始或结束 P2P；
   有效 Relay 仍可使用。撤销和远程关闭不是用户提示或“稍后重试”的可选项。

#### 8.3 重放与旧候选复活

1. Ticket 的已签名规范字节先给出 `candidateTicketDigest`，并作为
   `sessionScopeDigest` 的输入；初始 Offer 和 Answer 前候选绑定
   `sessionScopeDigest` 与 `signalingBindingDigest`；Answer、后续候选和
   commitToken 再绑定最终 `p2pBindingDigest`。它们都具有 `p2pSessionId`、
   `routeGeneration`、角色、独立 nonce、顺序和短 TTL。重复合法信封只能幂等确认，
   不得产生第二次连接或 Answer。
2. Relay 短时密文队列、网络重放、旧手机缓存、旧 Gateway 日志或攻击者持有的旧 Offer
   即使字节完整，也会因 Ticket/租约/代际/握手随机数/Host 静态身份或 Noise 序号
   不匹配而失败。旧候选不能把已撤销设备或旧 grant 带入新会话。
3. Noise_IK 双方都验证已批准静态公钥、key epoch、P2P 绑定和新随机数。攻击者
   不能仅凭 DTLS 证书、Relay WSS TLS 或可重放的信令伪装端点。

#### 8.4 滚动升级

1. Ticket 和绑定同时声明 `p2p-signaling-v1`、`p2p-transport-v1`、绑定版本和
   Gateway/移动端支持矩阵。双方必须选择明确共同版本；没有共同版本时只保留
   Relay。禁止静默降级、忽略关键字段或把未知版本当 v1。
2. 不改变语义的字段必须作为向后兼容可选扩展处理；移除/修改字段或错误语义需要
   新主版本。Relay 滚动升级可以暂时不支持新信令，但不能破坏现有 Relay 数据面；
   新尝试失败后保持 Relay 而不产生重连风暴。
3. Gateway 重启、证书/身份轮换或新协议版本进入都会提高 `routeGeneration` 或
   作废旧会话。客户端不得在升级后恢复旧候选、旧 Noise handle 或旧直连订阅游标。
   旧客户端只看到稳定的不兼容/不可用原因并继续使用 Relay。

### 9. 威胁模型与失败关闭

#### 9.1 威胁模型

| 攻击者/条件 | 主要威胁 | 强制控制 | 剩余风险 |
| --- | --- | --- | --- |
| 被攻陷或恶意 Relay/信令服务 | 读取候选/业务、替换 Offer/Answer、伪造就绪、重放旧信令、诱导降级 | 信令与数据均在端点 Noise 内保护；P2P 绑定摘要；角色固定；Ticket/TTL/代际校验；不能转发业务或密钥 | 可丢包、延迟、连接失败并观测流量大小/时序 |
| 恶意或伪造 STUN 响应 | 地址投毒、放大攻击、地址观测 | STUN 仅作未认证提示；ICE 凭据/DTLS 指纹进入已认证摘要；ICE+Noise 才可认证；独立 UDP 限速/无秘密日志 | 仍可见源 IP 和服务流量，不保证打洞成功 |
| 网络 MITM 或参数降级 | 把直连交给错误端点、关闭 Noise、复用 Relay 密钥 | DTLS 不替代身份；全新 P2P 域 Noise_IK 绑定全部字段与随机数；无共同版本即回 Relay | 端点设备本身被攻陷不在可恢复范围 |
| 重放旧 Ticket/Offer/候选/帧 | 复活已过期或已撤销直连 | 单次 Ticket/random session、nonce、单调 seq、短 TTL、routeGeneration、Noise 序号与 AEAD、新临时密钥 | 攻击者可制造被拒绝的探测流量，受速率/配额限制 |
| 跨设备、角色互换、候选混用 | 用另一手机/会话绑定到目标 Gateway | Gateway 从真实认证结果派生 device/grant，分阶段绑定双方 ID/epoch/revision/session、Offer/Answer 和最终 profile；手机仅 Offerer | 同账号下已授权设备仍受各自 grant 隔离 |
| 已撤销设备或旧 grant | 经直连继续读写、候选复活 | Gateway 实时撤销、租约/代际递增、Relay JOIN/信令拒绝、P2P handle 清理 | 无法擦除设备本地已读缓存 |
| 恶意/畸形信令和分片 | 内存耗尽、解析混淆、越界读取、跨消息拼接 | 严格长度/版本/字段/数量上限；先查逻辑长度再分配；一 DataChannel 消息对应一完整 Noise 帧；失败即关会话 | 合法端点仍可消耗其配额，由并发/速率限制约束 |
| 日志、诊断和真机证据泄漏 | 暴露 IP、SDP、令牌、密钥、业务内容或设备关联 | 白名单字段、聚合分桶、短保留、输出脱敏、无原始 IP/候选/密钥 | 服务和网络运营者仍可见必要连接元数据 |

#### 9.2 失败关闭矩阵

| 条件 | 必须结果 | 禁止行为 |
| --- | --- | --- |
| 策略缺失、损坏、过期或版本未知 | 不开始新尝试，继续 Relay | 使用猜测阈值、旧缓存 kill 或静默降级 |
| Android target API 37 拒绝 `ACCESS_LOCAL_NETWORK` | 移除 LAN/host 候选并继续 Relay；target API 36 保持 implicit Internet 行为 | 把拒绝当崩溃、循环弹窗或请求 VPN/特殊权限 |
| 候选已收但 ICE/DTLS 未连通 | 保持 Relay，尝试可超时结束 | 把候选完成或环回测试显示为已直连 |
| NAT/CGNAT、UDP 封禁、系统代理/VPN 拒绝 | 无感保持/返回 Relay | 修改系统路由、要求端口转发或无限重试 |
| Noise_IK 绑定/身份/key epoch/grant 任一不符 | 立即关闭该 P2P 尝试 | 接受 DTLS 证书、复用 Relay Noise 密钥或 TOFU |
| 存在 in-flight 或 `outcome_unknown` 写 | 不提交正常切路；未知写只读核对 | 换路自动重放、把未知显示为失败或成功 |
| 直连质量退化或切换失败 | 旧路保温直到安全回滚/退回；必要时 Relay 恢复 | 先断 Relay 再连直连、双路并发派发同一写 |
| Ticket/租约过期、撤销、远程关闭 | 直连停止、状态失效并回 Relay 恢复 | 延长旧票据、恢复旧代际或继续旧会话 |
| 无法释放旧 PC/DC/原生 handle | 不继续创建新尝试，记录有界错误且保留 Relay | 用强制进程退出来掩盖资源泄漏 |

### 10. 平台、网络与生命周期边界

1. **只在前台后台尝试。** App 进入后台时立即取消新候选、ICE、认证、质量采样和
   定时器，关闭其 PeerConnection/DataChannel 与 P2P Noise handle；系统挂起前
   不保留等待中的 UDP。回到前台时先重新认证 Relay、取得新 `routeGeneration`
   和快照/resync，再创建全新尝试，复用后台前候选或密钥一律禁止。
2. **系统 VPN/代理不绕过。** Android `VpnService`、iOS Network Extension、企业
   防火墙或强制代理可以捕获/阻断 UDP；普通 PAC/HTTP 代理又未必代理 UDP。应用
   不请求系统 VPN、不修改代理、不安装 Tailscale/WireGuard/FRP、不申请 root 或
   专用网络特权；检测到失败就保持 Relay。
3. **NAT 不保证。** STUN 只能帮助发现 `srflx`；对称 NAT、CGNAT、UDP 封禁、
   IPv6/IPv4 不对称和运营商策略都可让打洞失败。失败是正常工作分支，不是错误
   弹窗，不得改路由器或要求端口转发。
4. **系统网络切换。** Wi-Fi/蜂窝切换、VPN 开关、网络丢失、代理接管或
   ConnectivityManager/NetInfo 变化立即作废旧尝试/旧直连并释放原生资源；即使
    OS 未给事件，ICE/Noise/租约超时也必须收敛到 Relay。
5. **Android 本地网络权限按 target SDK 分流。** target API 37 必须声明并在首次
   需要时请求运行时 `ACCESS_LOCAL_NETWORK`；用户拒绝或权限被撤销时，立即移除
   LAN/host 候选并停止本地候选收集，但保持 Relay，不循环弹窗。target API 36
   继续使用 Android 的 implicit Internet 行为，不请求该运行时权限。Android
   P2P 仍不默认请求 CAMERA/RECORD_AUDIO/BLUETOOTH/MODIFY_AUDIO_SETTINGS/
   overlay/wake-lock/存储。iOS 不保留未使用 camera/mic usage description，
   并真实声明本地网络权限；拒绝时同样不循环弹窗并保持 Relay。
6. **桌面/安装包边界。** Windows 侧不为 P2P 安装系统 VPN、修改防火墙或放宽
   监听端口；Gateway 只使用受控出站连接和受认证的 P2P 路径。原生依赖的许可、
   签名、ABI、更新和卸载清理必须在发布门禁中验证。
7. **iOS 后台事实。** 普通 iOS App 后台会被系统挂起，不能承诺常驻 P2P。Push
   只唤醒 App，详情仍需前台重新认证、重新获取 Relay 和必要时 resync；不得在
   通知中声明“已直连”。

#### 10.1 运行时、清理与供应链门禁

1. 主运行时固定为 `react-native-webrtc@155.0.2` 与
   `node-datachannel@0.33.7`/`libdatachannel v0.24.6`。Android Jitsi WebRTC
   Maven 依赖和 iOS `JitsiWebRTC` pod 必须分别写死 exact 版本并提交对应 lockfile
   记录；不能把动态 `155.+` 或 `~> 155.0.0` 当作发布锁定值。
2. 发布包必须包含 wrapper、Jitsi/WebRTC、`node-datachannel`/libdatachannel 和
   传递依赖的许可证、第三方 notices、SBOM 及 MPL-2.0 源码可得性记录；`npm audit`/
   OSV 与原生安全更新由 #466/#467/#470 建定期检查和责任人，不能把无已知漏洞当成
   免维护。
3. 仅在供应链、签名、AV/ABI、原生生命周期或实测结果触发时允许切换到
   `werift@0.29.4` 隔离备选；切换必须保持第 5 节的 65,536 字节备用 profile、
   安全向量和许可证要求，不能仅因 API 更容易而替换。
4. 每次 P2P 尝试必须局部关闭 PeerConnection 和 DataChannel；Windows
   `nodeDataChannel.cleanup()` 是进程级清理，只能在 Gateway 退出或受控重建
   runtime 时调用，不能用作每次尝试的“清理”。#466/#467 必须验证取消、失败、
   Gateway 重启和长周期反复建连后没有悬挂线程、socket 或 key handle。
5. ADR 0039 的 `snow` 独立密码学审查、测试向量、模糊测试和发布门禁继续有效；
   本 ADR 不因增加 P2P 绕过该门禁。

### 11. TURN、公共 STUN 与 VPN 类方案的开关条件

本 ADR 的无条件默认是 **只使用现有 Relay 与自建 STUN**。TURN 只有一个后续
开票条件，严格对齐 #460：**必须由可复现证据证明现有 Relay 本身不能满足已声明
的无缝恢复、可用性或兼容性要求。** 以下全部成立前不得新增 TURN：

1. 自建 STUN、ICE、Relay 信令、移动/Gateway 适配器和所有安全负向检查已通过；
2. 证据证明失败发生在“现有 Relay 无法履行已声明合同”的路径，而不是
   STUN-only 直连失败。对称 NAT、CGNAT、UDP 封禁或企业网络导致打洞失败，只要
   Relay 仍满足已声明的无缝恢复、可用性和兼容性要求，就**不得**因此授权 TURN；
3. 记录可复现环境、基线 SHA、失败合同条款、Relay 健康数据，并确认不是应用
   bug、权限拒绝、撤销或用户侧强制代理/VPN；
4. 另开单独安全/产品票，重新定义 TURN 的认证、配额、隐私、成本、元数据披露、
   默认禁用/按域启用和端到端加密边界。

如果现有 Relay 能稳定满足已声明要求，或者问题只是 STUN/NAT 打洞失败，应保持
Relay 兜底，不开 TURN 票。任何 TURN 实现都不得改写为“直连”状态，也不得让
公共 TURN 成为默认依赖。

### 12. 证据、验收与不可替代边界

1. 确定性合同/状态机测试必须覆盖候选已收但 ICE 未连、ICE 已连但 Noise 未认证、
   Noise 已认证但质量不足、质量通过却在写围栏/撤销/过期时不能切路、旧路关闭
   失败、两阶段摘要与 Offer/Answer/transport profile 不匹配、重复/缺口/乱序、
   旧代际、信令重放、绑定任一字段变化、Android target API 36/37 本地网络权限
   分流及拒绝路径和原生资源释放。
2. #466/#467 必须有移动端与 Gateway 的真实双端 DataChannel + Noise 互通证据；
   仅 Windows 本机两个实现互相 echo 不足以证明跨端、Noise 和生命周期正确。
3. 真机验收必须使用真实 iPhone 和 Android 自定义开发/候选构建、真实 Windows
   Gateway、自建 STUN、Relay，以及同一 Wi-Fi、家庭 NAT、蜂窝、至少两个运营商、
   代理/VPN/UDP 阻断和前后台矩阵，记录实际 p50/p95、持续吞吐、切换中断、退回
   成功、重复写检查和基线 SHA。没有这些证据不能报告直连成功率或“已加速”。
4. **MuMu 只能作为 UI、状态机和必要逻辑的补充证据。** 即使后续成功安装 APK，
   也不能证明真实蜂窝、CGNAT、运营商、VPN/代理、系统本地网络权限或后台挂起。
   Expo Go 也不能作为 P2P 证据。iOS 模拟器不能替代真机 Local Network 权限与
   前后台验证。
5. 诊断与测试输出只记录路由类型、状态迁移、版本、聚合质量分桶、字节数和
   稳定错误码；禁止记录 IP、SSID、完整令牌、候选 SDP、ICE 密码、密钥、Prompt、
   文件或 URL。所有真机报告必须脱敏并可复跑。
6. ADR 0039 的 `snow` 未审计原型和公网发布前独立密码学审查仍是硬门禁；P2P
   不能把本地互通、环回测试或 UI 状态当作该门禁已完成。

### 13. 后续 Issue 的明确边界

| Issue | 本 ADR 留下给该票的实现/证据，不得重新争论的安全结论 |
| --- | --- |
| #463 | 实现 Relay 路由上的认证不透明转发、路由级限速与审计，以及 Gateway/端点侧的提交、查询、确认、过期和重放控制；禁止读取/转发业务帧或降低绑定要求 |
| #464 | 选择 STUN 进程/部署方式、UDP 独立入口、健康检查、限速和 IPv4/IPv6 验证；不启用 TURN，不修改 DNS/Tunnel |
| #465 | 固化 `sessionScopeDigest`、`signalingBindingDigest`、最终 `p2pBindingDigest`、信令信封、分片/重组、质量报告 wire schema 和 golden vectors；必须统一 65,507/65,535/65,539 边界 |
| #466 | 在自定义开发构建接入 `react-native-webrtc@155.0.2`，实现 DataChannel/Noise 桥接、权限最小化、Android target API 36/37 本地网络权限分流、取消/清理和完整栈测量；Expo Go 报不支持 |
| #467 | 接入 `node-datachannel@0.33.7`、验证多设备隔离、撤销/并发上限、随包生命周期和标准性能；保留 `werift` 受控备选，不暗换 |
| #468 | 实现 Relay 首连、后台候选/尝试控制、有界退避、简单只读状态和诊断；在 #469 前不能发布自动生产切路 |
| #469 | 实现四步切换、写围栏、旧路保温、全新 connectionEpoch/快照恢复、未知写隔离、自动退回和资源关闭失败处理 |
| #470 | 独立复验威胁模型、恶意 Relay/STUN/信令、重放/撤销/跨设备/资源耗尽、日志隐私、SBOM/许可和真机安全边界；发现问题退回实现票 |
| #471 | 实现默认开启但缺失/损坏/不兼容时保守关闭的签名策略、单调 kill generation、灰度范围和最小聚合诊断；不新增用户开关 |
| #472 | 真机矩阵（含 Android target API 37 本地网络权限拒绝）测量与校准 `p2p-quality-policy-v1` 阈值，证明真实改善、切换/退回/无重复写；MuMu 仅补充，不能替代真机 |

### 14. 非目标与拒绝方案

- 不要求每个网络都打洞成功，不把 Relay 兜底当失败。
- 不在候选发现后提示或自动宣称直连；不提供用户网络模式选择。
- 不在现有 Relay Noise 会话上迁移密钥，不用 DTLS 替代 Noise 身份认证。
- 不把多个 Noise 记录拼在一条 DataChannel 消息中，不把一条 Noise 记录拆到多条
  DataChannel 消息，不截断 65,539 字节帧。
- 不在没有实测改善时按固定理论百分比切换，不在写操作不确定时自动重放。
- 不默认部署 TURN、公共 STUN、VPN、Tailscale、WireGuard、FRP 或路由器配置。
- 不部署生产、不更改 DNS、不发布安装包、不触碰真实用户数据。

## Consequences

- **正面：** 已配对用户始终先获得可用 Relay；P2P 只在实测更快且身份/质量/写安全
  全部满足时生效，失败对用户是无感兜底。
- **正面：** 信令、STUN 与 Relay 即使被攻陷也不能解密业务、冒充设备、重放旧候选
  或绕过撤销；切换有明确可测状态和失败关闭边界。
- **成本：** 需要维护两套独立 Noise 状态、严格原生资源生命周期、完整栈性能
  测量、短租约/信令重放缓存和更多确定性/真机测试。
- **约束：** 某些网络永远只能通过 Relay；在 #472 数据校准前不得虚构通用质量
  阈值，也不得把环回吞吐或 MuMu 结果宣传为真实直连加速。

## References

- [移动端与 Windows Gateway P2P 运行时可行性评估](../mobile/p2p-runtime-evaluation.md)
- [移动端原生连接运行时合同](../mobile/native-runtime-contract.md)
- [ADR 0022: Task retry boundary](0022-task-retry-boundary.md)
- [ADR 0037: Mobile companion product boundary](0037-mobile-companion-product-boundary-and-paseo-ia.md)
- [ADR 0038: Mobile remote protocol and write safety](0038-mobile-remote-protocol-and-write-safety.md)
- [ADR 0039: Mobile device trust and transport](0039-mobile-device-trust-ssh-e2ee-relay-and-push.md)
- [ADR 0040: Direct Model Gateway and agent tool boundary](0040-direct-model-gateway-and-agent-tool-boundary.md)
