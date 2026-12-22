# ADR 0039: 移动设备信任、SSH 直连、端到端 Relay 与推送隐私

- Status: Accepted
- Date: 2026-12-19
- Work package: M13 · 原生移动伴侣、Relay 与 Direct Models
- Issue: #389
- Related ADRs:
  [0013](0013-remote-entry-security-modes.md)、
  [0016](0016-device-identity-pairing.md)、
  [0018](0018-remote-entry-security-posture.md)、
  [0020](0020-remote-deployment-entry-and-tls-boundary.md)、
  [0022](0022-task-retry-boundary.md)、
  [0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)、
  [0041](0041-relay-first-p2p-acceleration.md)
- Transport evidence: [移动原生传输、E2EE 与安全存储 Spike](../research/mobile-native-transport-spike.md)

## Context

Sovrel Mobile 只连接 Windows 上运行单主机 Gateway，再由 Gateway 使用本机的
Codex、Claude、AGY、Direct Model、项目、工作区和 SSH Host 能力。手机不是运行
Agent 的节点，也不直接连接每一台开发机。

当前实现已经具备三类基础，但都不能直接等同于完整的移动信任体系：

1. ADR 0016 定义了 `deviceId`、设备公钥包、配对 intent、owner 批准、grant、
   撤销和只追加审计。现有 `pairing_intents`、`device_grants` 和 Rust 密钥后端
   主要服务于对象级 Profile/Provider/Host 授权和 SecretBundle；当前可用后端为
   Windows DPAPI，尚未实现 iOS Secure Enclave/Keychain 与 Android
   Keystore/StrongBox 路径。
2. ADR 0013/0018/0020 保护浏览器和 HTTPS/隧道入口：session Cookie、CSRF、CSP
   与 `remote-secure` 继续有效，但手机原生客户端不应把长期 Cookie 当作设备身份。
3. 现有 Agent 路径由 Gateway 主动出站连接服务器；ADR 0020 仍明确产品内置
   Relay 尚未实现。新的 Relay 只能是受端到端保护的不透明帧路由器，不能变成
   保存提示词、文件、审批或模型密钥的中心。

项目现在要求同时交付：

- 手机到 Windows 的受限 SSH 直连和服务器 Relay；
- 自托管 Relay 与公共 Relay，二者共用同一协议；
- iOS 与 Android 原生 App，以及后台推送、Deep Link 和可靠断线恢复；
- 不自动重放未知写操作，不允许 Relay 管理员或推送服务看到业务正文。

本 ADR 冻结信任、传输、路由、推送与失败关闭边界。具体密码学和 SSH 原生库必须
由 #391 Spike 提供可复现证据后再选定，本 ADR 不虚构尚未验证的库能力。

## Decision

### 1. 身份与密钥分层

1. Windows Gateway 使用独立不透明身份
   `gatewayId = "gw:v1:<lowercase-uuid-v4>"`。它不从机器名、SSH target、安装
   路径或用户账号派生，重装身份必须生成新 `gatewayId`。
2. 手机使用扩展 ADR 0016 的 `deviceId = "dev:v1:<uuid>"`。一个物理安装实例
   拥有一个活动设备身份；重置身份创建新 ID，旧 ID 只能撤销。
3. Gateway 与手机各自发布版本化公钥包：
   - `gateway-public-bundle-v1`
   - `device-public-bundle-v1`

   公钥包至少包含稳定 ID、用途、算法标识、公钥、`keyEpoch` 和创建时间。
   `keyFingerprint` 必须由带固定 domain separation 的 canonical bytes 计算，
   展示给用户的短指纹只是完整 SHA-256 的截断展示，不能用于授权比较。
4. 设备身份签名密钥、通道握手密钥、SSH Route 凭据和 SecretBundle 密钥必须
   分用途派生或独立生成。禁止把同一私钥或同一会话密钥复用于签名、加密、SSH
   和 SecretBundle。
5. 私钥操作留在原生或受保护核心内，不把 seed、私钥、SSH passphrase、任意签名
   接口或未封装的派生结果暴露给 JavaScript、WebView、日志、剪贴板或崩溃报告。
6. 平台密钥存储：
   - Windows：DPAPI 或其他经验证的当前用户保护后端；
   - iOS：Secure Enclave 支持的身份操作优先，设备包装密钥存 Keychain；
   - Android：Keystore/StrongBox 支持的包装或签名密钥优先，禁止依赖外部存储；
   - 后端不可用、密钥损坏或硬件证明状态未知时，返回结构化错误并失败关闭。
7. 客户端必须报告真实的 `hardwareBacked` 与 `biometricRequired` 状态。用软件
   密钥加密后放入 Keychain/Keystore 时不得声明“私钥位于安全芯片内”。
8. 密钥轮换是显式动作。Gateway 或设备更换身份密钥、改变关键能力或扩大授权时
   必须重新经过 owner 确认。旧 key epoch 的会话、Route 凭证和离线访问立即失效，
   审计历史只追加。
9. #391 已确认 Apple Secure Enclave 只支持 P-256，不能导入现有
   Ed25519/X25519 seed。v1 保持与现有设备身份兼容的 Ed25519/X25519 软件身份，
   由原生安全核心从 Keychain/Keystore（可用时再以硬件包装钥保护）读取并执行
   签名/派生，seed 不进入 JavaScript；该模式只承诺静止保护和生物门禁，不冒称
   硬件不可导出签名。平台 P-256 硬件身份作为显式能力升级，必须新协议版本并
   重新配对。
10. SSH Route 使用与设备身份分离的专用密钥。实现优先提供平台 P-256 硬件
    signer；无法提供时只能使用原生模块保护、可由用户明确选择并能诚实报告
    `hardwareBacked=false` 的 fallback，不得把产品密钥明文字符串传给页面。

### 2. 角色分离与信任根

| 角色 | 可信职责 | 不可信或不可见的职责 |
| --- | --- | --- |
| Windows Owner | 创建配对、批准能力、撤销设备、审阅高风险操作 | 不能通过浏览器获得设备私钥 |
| Windows Gateway | 持有资源与 Provider、认证手机、执行授权、审计 | 不信任 Relay 提供的身份声明 |
| Mobile Device | 持有设备密钥、展示授权、发起受限操作 | 不能直接读取模型、SSH 或 Provider 密钥 |
| Relay Data Plane | 按不透明 route 转发加密帧、限制容量 | 不能解析业务帧、授权操作或保存历史 |
| Push Provider | 投递不含业务内容的系统通知 | 不能根据推送获得审批详情或文件 |

Relay 的连接认证只证明“这个外层连接可以占用该 route”；Gateway 仍必须对每个
E2EE 会话验证手机拥有已批准的 `deviceId`、key epoch 和能力 grant。任何 Relay
账户名、IP、连接 ID 都不是 Gateway 授权依据。

### 3. 二维码配对与能力授权

配对必须同时证明 owner 请求、设备持有私钥和 owner 最终批准，三步缺一不可。

#### 3.1 二维码 bootstrap

Windows 已登录 owner 在本地设置页创建一次性 `mobile_pairing_intent`。二维码
只包含版本化的公开 bootstrap 数据：

```text
mobile-pairing-v1
  gatewayId, gatewayDisplayName
  gatewayKeyFingerprint, gatewayPublicBundle
  optional route descriptors
  pairingCode, intentId, expiresAt
```

约束：

- `pairingCode` 是单次、高熵、短期随机值，服务端只保存带 domain separation 的
  hash；二维码截图或复制在消费、拒绝或过期后不能再次成功使用。
- Relay route descriptor 只含 Relay origin、随机 route ID 和短期 join 信息，
  不包含任何业务 token。SSH descriptor 只含主机、端口、用户名和期望的 Host Key
  指纹，不含 SSH 私钥。
- 二维码可被 owner 明示复制到同一可信桌面会话，但任何审批上的完整配对材料都
  必须经过一次新的 owner 确认。
- 手机扫描后在本机生成或读取 device identity，提交签名的配对请求；如果不支持
  安全密钥库或签名失败，必须在扫码阶段失败，不创建临时明文身份。

#### 3.2 Owner 确认

Windows 必须使用原生或可信的本机确认面展示：

- Gateway ID 与显示名；
- 手机的 `deviceId`、key fingerprint、平台和用户可编辑名称；
- 手机请求的 Relay/SSH routes；
- 每项能力的中英文语义与资源范围；
- 请求时间、过期时间和完整 intent 摘要。

确认页默认选择最小只读能力，不默认批准发送、审批、文件写入或打断。确认完成后
Gateway 在单个事务中创建设备、密钥、移动 grant 和审计，并撤销 intent。重复提交、
并发批准、过期或一方密钥变化必须返回稳定冲突码，不能产生部分授权。

#### 3.3 移动能力 grant

现有 `device_grants` 的对象级授权继续服务 SecretBundle；移动访问使用独立的
`mobile-grants-v1`，不得把前者扩展成通用访问票据。

每项授权包含：

```text
deviceId
capability        # 显式枚举，不接受 "*" 或隐式继承
resource          # gateway / host / workspace / conversation / task 等明确对象
constraints       # 可选，例如 readOnly、noShell、expiresAt、maxAttachmentBytes
grantRevision
createdAt, revokedAt
```

首期能力白名单至少区分：

- 只读：`gateway.status.read`、`hosts.read`、`projects.read`、
  `sessions.read`、`transcripts.read`、`approvals.read`、`tasks.read`、
  `models.read`、`usage.read`；
- 受控写入：`sessions.send`、`sessions.interrupt`、`approvals.decide`、
  `user_input.respond`、`tasks.cancel`、`models.chat`、`files.upload`、
  `attachments.read`、`services.open`；
- 高风险或后续能力：`files.write`、`terminal.attach`、`worktrees.manage`、
  `settings.write`。高风险项默认不随配对批准，必须单独选择并可在使用时要求
  生物识别确认。

未知 capability、过期 grant、撤销设备、跨 Host/Workspace 对象或变更后的资源都
必须拒绝。模型 API Key、SSH 配置、SecretBundle setup/rekey、插件安装与系统
管理接口不进入移动 grant。

`models.chat` 是 Direct Model 聊天的唯一规范移动 grant ID；ADR 0040、移动合同
和权限测试必须使用同一标识，不得定义 `model.chat.use` 等别名。未知或拼写不同的
capability 一律失败关闭。

#### 3.4 撤销与审计

撤销在一个事务中完成：设备置为 `revoked`、关闭全部 mobile grant、吊销
route join 能力、使现有 E2EE 会话失效、记录追加式审计。Relay 收到撤销通知后
立即拒绝该手机的新连接，并清理推送 token；Gateway 在手机未联网时也会在下一次
握手拒绝。

审计可记录 action、capability 摘要、资源 ID、fingerprint、结果、时间和操作 ID；
不得记录 pairing code、私钥、签名原文、SSH passphrase、正文、模型 Key 或完整
attachment URL。

### 4. 统一的端到端受保护通道

SSH 与 Relay 只负责承载字节，业务握手使用同一套端到端通道，使授权、重连和
写安全不取决于当前 Route。

#### 4.1 加密与握手合同

1. 两端的长期身份来自已批准公钥包；每次连接使用新的临时密钥，必须提供双方
   认证、前向保密、密钥确认、降级保护和会话后密钥销毁。
2. 握手 transcript 必须绑定协议版本、Gateway/device ID、双方 key epoch、
   所选 capability 集合、Route 类型、已认证的 Relay route ID（若存在）、随机数
   和完整 bootstrap 摘要。Relay 替换 route、端点或降级参数必须导致握手失败。
3. 记录层必须由选定库提供认证加密、双向独立序号、重放拒绝和重键策略。禁止在
   业务代码里自创 nonce、计数器、KDF 或自定义组合原语。
4. 每个加密帧有稳定格式版本、方向、序号、最大长度和 AEAD tag。序号缺口、跨
   会话重放、降级、未知算法和超过窗口的跳号均失败关闭，并触发显式重新握手；
   不能静默跳过或继续使用旧密钥。
5. 应用层每个请求必须有自己的 operation ID。通道层“收到帧”不等于业务操作
   已接受；业务授权和幂等完全由 Gateway 域层决定。
6. 连接关闭、切换 Route、重新配对、撤销和密钥轮换后旧会话不可恢复。需要恢复
   的是只读快照与未确定的业务结果，不是加密上下文。

#### 4.2 密码学库门禁

#391 选择 Noise Protocol Framework 作为候选，并以
`snow 0.10.3` 实现 `Noise_IK_25519_ChaChaPoly_BLAKE2s` 的隔离原型。握手
prologue 必须绑定 ADR 0038 协议、Gateway/device ID、双方 key epoch、Route
类型与 Relay route ID。`snow` 官方明确尚未经过正式审计，因此只能进入原型；
公共 Relay 发布前必须完成独立密码学审查、固定测试向量、模糊测试和依赖
供应链审查。若审查拒绝，只能换用完整协议实现或发布新协议版本，不能静默
退回自研组合或仅 TLS。

最终实现的库还必须满足：

- 是持续维护、被广泛使用且有公开安全评审或成熟审计记录的协议实现；
- 提供双方认证密钥交换、前向保密、AEAD 记录层和测试向量，而不是只提供零散
  hash/curve API；
- 支持 iOS、Android 与 Node Gateway 的互操作，版本可锁定，许可证和发布供应链
  可接受；
- 私钥运算和密钥材料可留在原生保护边界，JS 仅处理不透明句柄和公开结果；
- 有明确密钥销毁、错误行为、最大消息、重放窗口和协议降级处理；
- #391 Spike 给出可重复构建、互通向量、负面篡改测试和二进制体积证据。

如果候选方案只能满足其中一部分，必须更换方案或把相应能力标为不支持，不能
在 ADR 外悄悄降级为明文或仅 TLS 的单向加密。

### 5. SSH 直连 Windows

#### 5.1 目标拓扑

```text
Mobile App
  └─ native SSH client, key auth, pinned Windows host key
       └─ direct-tcpip only to dedicated Gateway mobile listener on Windows loopback
            └─ mobile-protocol-v1 + mutual E2EE channel
               (never the normal HTTP/UI/API listener)
```

手机不通过 SSH 登录普通开发机，也不获得 Windows Shell。开发机仍由 Windows
Gateway 管理。

#### 5.2 强制限制

1. Gateway 必须为 `mobile-protocol-v1` 提供独立监听器。它可以与 Gateway 同进程，
   但不得挂到现有 HTTP server、共享其端口或通过 HTTP upgrade 复用；它只绑定
   规范 loopback 地址上由部署配置固定的 `mobileProtocolPort`，不监听 LAN 或
   公网，只接受移动协议握手。默认 HTTP UI/API 端口 `8060` 永远不是移动监听端口。
   Gateway 在发布配对资料前校验 `mobileProtocolPort` 与有效 HTTP UI/API 端口
   不同；端口变更属于 Route 变更，必须随新 Route descriptor 重新确认。
2. 手机 SSH 客户端只实现 descriptor 声明的固定 `direct-tcpip` 目标
   `127.0.0.1:<mobileProtocolPort>`、转发尺寸限制、取消、断开和 Host Key 校验。
   产品 UI 不提供任意目标、动态转发、远程转发、SOCKS、PTY、SFTP、SCP、
   agent forwarding 或 X11。服务端 `PermitOpen` 或等价策略必须只允许同一个
   `127.0.0.1:<mobileProtocolPort>`，并显式拒绝 `8060` 及其他端口。
3. Windows 侧使用专用、非管理员、拒绝交互登录的 SSH 主体和专用授权公钥。
   授权条目、服务器策略与 Windows ACL 必须限制 shell/PTY、exec、端口转发目标和
   并发通道。具体 Windows OpenSSH 版本是否可靠支持所需限制由 #391 实测决定。
4. SSH Host Key 在配对或首次明确确认时固定。主机名改变但 key 相同可提示用户；
   key 改变而 Host Key 名相同必须阻断，不能只弹“继续连接”按钮。
5. SSH 只解决外层保密与网络可达。进入隧道后仍执行 mutual E2EE 握手与能力
   grant，防止错误 Gateway、错误端口或 Relay/SSH 路由被替换。
6. SSH Route 私钥是独立的 route credential，不进入 Relay。丢机撤销必须同时撤销
   SSH 授权公钥和移动设备 grant；只撤销其中一项都视为未完成撤销。
7. 如果目标 Windows OpenSSH 无法证明上述限制，SSH Direct 功能必须保持禁用并
   显示 `ssh_restricted_forward_unverified`，不能因为“能连上”就开放生产入口。
8. #391 仅允许固定版本 `@osuki-dev/react-native-ssh@0.3.1` 进入隔离原型。
   当前发布包会把 PEM 私钥字符串暴露给 JavaScript，并包含尚未完成来源重建
   审计的预编译二进制，不能直接成为生产依赖。生产实现必须扩展/替换为窄
   Nitro/Rust 接口，由原生 signer 使用密钥；原型结论不视为 S1–S6 真机门禁已
   通过。

Windows 部署说明必须给出隔离账号、`authorized_keys` 限制、OpenSSH 配置、Windows
防火墙、Gateway 回环端口验证和撤销步骤；不得在文档中暗示普通管理员账号可直接
安全使用。

### 6. Relay 数据面

#### 6.1 共用模型

自托管与公共 Relay 使用同一个协议和核心数据面。自托管控制面可由本机管理员
配置；公共部署额外负责账户、route 配额、限流、滥用防护和运营审计。两者都不能
取得应用正文密钥。

Relay 只处理：

- 随机、不可猜测且不编码用户身份或设备名的高熵 route ID；
- Gateway 与手机的 WSS 连接注册和成对转发；
- 外框长度、连接数、带宽、背压、心跳、断连、重连与限速；
- 经过认证的控制命令，如 route 撤销、推送 token 更新和服务健康。

Relay 不做 HTTP 反向代理、SSRF 跳板、模型代理、会话存储、离线命令队列或审批
服务。无法配对或一端离线时，错误就是 offline，不能假装消息已投递。

#### 6.2 外层连接与内层 E2EE

每个 Route 连接必须使用 TLS/WSS 保护单跳；外层凭证仅允许加入指定 route。
route join 凭证短期、可轮换，不写入 URL query 或日志。外层凭证泄露不能让
攻击者通过 Gateway 的 E2EE 身份检查，但必须能在 Relay 层吊销并限流。

Relay 可观测的最小元数据至少包括 IP、TLS 指纹、连接时长、帧长度/数量、route ID
和时间。它仍属于敏感元数据，需要保留上限、访问控制和文档披露；业务正文、
提示词、会话 ID、文件名、审批原因和用户输入的加密内容不得进入诊断日志。

#### 6.3 公共与自托管共同要求

- 单个坏连接不能阻塞同进程其他 route；读缓冲、写缓冲、队列和帧大小都有硬上限。
- 断线后不重放应用帧。手机重连后重新握手并由 Gateway 决定快照和订阅恢复。
- 跨租户 route ID 猜测、重复 join、陈旧 token、连接劫持、慢消费者和半开连接均
  有负向测试。
- Relay 升级保持传输协议向后兼容，并可通过能力声明拒绝过旧客户端。
- 公网部署强制 TLS、速率限制、连接配额、审计与监控；自托管也不得提供默认明文
  “兼容模式”。

#### 6.4 Relay JOIN credential 与数据面的原生边界

移动数据面的 Relay WebSocket 连接和 JOIN 帧由原生安全模块持有：
`relayOpen`、`relaySend`、`relayPoll`、`relayClose` 构成唯一的数据面桥接。
React Native JavaScript 不再接收 join credential 字节，也不构造或发送 JOIN 帧。

1. 原生模块使用配对码、`gatewayId` 与 `routeId` 通过 HKDF-SHA256 派生 32 字节
   短时 join credential，只绑定对应设备与 route；JOIN 临时缓冲必须在原生层
   发送或失败后立即零化。该值不是设备签名密钥、Noise 静态密钥或 Relay 管理凭据。
2. 原生安全存储只保留设备/route 绑定的加密状态。JavaScript 仅接收不透明句柄、
   连接 ID、帧大小限额以及 Noise 保护下的密文/明文应用帧。配对码、join
   credential 和原始 JOIN 帧不得进入 React 状态、日志、崩溃报告、导航参数或
   `ApprovedGatewayRecord`。
3. 配对决定必须由 Gateway Ed25519 密钥签名，并绑定 gateway、request、bootstrap
   摘要、device、key epoch、授权范围与路由。原生层必须先验签、再校验范围与
   单向状态迁移，最后才写入本地状态。拒绝、过期、撤销等终态必须清除配对码与
   缓存的 Relay credential。
4. Relay 必须校验 TLS、route、role、credential 长度与有效期，并执行配额和
   慢消费者限制。缺失、过期、撤销或非法 credential 必须失败关闭，不得回退到
   JavaScript WebSocket、明文或自动重新签发。
5. 独立 Relay 进程不得把静态哈希配置当作长期撤销机制。生产 `gatewayControl`
   模式在每次 JOIN 前携带签名 `keyId`、时间戳、nonce、route/role/connection 与
   凭据摘要的 SHA-256 向 Gateway 的 `/internal/mobile-relay/authorize` 发起 HMAC 请求；
   Gateway 校验签名、时钟窗口与重放缓存后，再按实时数据库检查 pending/approved
   credential、key epoch、设备状态、grant 与 route 过期。确定性拒绝为
   `invalid_credential`（Relay `4001`）；超时、网络、429/503 或控制面故障为
   `unavailable`（Relay `4011 control_unavailable`，手机可退避重试）。不提供静态
   回退；轮换或撤销因此在下一次 JOIN 立即可见。重放缓存为进程内有界状态，重启
   会清空且不跨副本共享；水平扩容前必须使用共享持久化 nonce 存储或固定单写者。

### 7. 推送与 Deep Link 隐私

1. 推送只由 Gateway 的业务事件 outbox 触发，至少覆盖审批、用户输入、失败和任务
   完成；每个 attention intent 具有稳定去重键、创建时间和有限 TTL。
2. Relay 的 APNs/FCM 适配器只接收和发送最小 envelope。推送 payload 不得包含
   Host、项目、会话标题、Provider、事件种类、审批原因、模型内容、工具命令、
   文件路径或可关联业务 ID 的明文；只包含版本、随机投递 ID 和不透明目标句柄。
   事件类型与具体点击原因都必须在 App 唤醒并完成 E2EE 认证后向 Gateway 查询。
3. Deep Link 只接受固定 scheme/Universal Link/App Link 白名单和不透明句柄。
   打开目标前必须完成当前设备、授权、撤销与目标存在性校验；失效时回退 Inbox，
   不自动审批、重试、发送或执行 Provider 写操作。
4. 推送 token 属于一次 App 安装或平台推送作用域，绑定设备/route 并支持轮换与
   失效清理。token 和 Relay 推送凭证不回传 Gateway UI 或日志。
5. 自托管 Relay 可以选择不配置 APNs/FCM，此时推送能力明确标为 unavailable；
   Windows 本地 Toast 与手机前台通知不能伪装成后台推送。
6. 推送服务商、APNs/FCM 和锁屏都只能看到通用通知。用户仍应控制是否在锁屏
   显示发送方名称，默认采用最小披露。

### 8. Route 偏好、切换与恢复

一个设备可以为同一 Gateway 保存多个已批准 Route descriptor。通常同一时刻只能
有一个活动业务数据通道；ADR 0041 为 Relay-first P2P 增加受控准备阶段：在保留
当前活动 Relay 业务路径的同时，可以存在一个已完成 P2P Noise 认证但 quarantined
的 staged 准备连接，仅用于 `hello/welcome`、影子 snapshot/resync 和提交前校验。
它不能派发业务 request、用户可见事件或写操作，也不能成为第二个活动业务路径；
旧 Relay 在安全提交前保持可用和保温。提交时原子切换唯一活动业务路径，之后
同一时刻仍只有一个路径服务外部协议操作。详见 ADR 0041 第 7 节。

1. 用户可选择 `ssh-first`、`relay-first` 或仅某一种 Route。自动选择只能尝试已
   配对且未吊销的 Route，有界超时后进入下一个；不得探测任意网段或自动开启
   明文 LAN HTTP。
2. Route 成功后执行相同顺序：外层认证、E2EE mutual handshake、检查 Gateway/
   device/key epoch、协商协议/能力、获取授权快照、建立订阅。
3. 如果存在已发送但结果未知的写操作，禁止自动换 Route 重发。客户端保留
   `outcome_unknown`，并可在原 Route 或新 Route 上仅以原 operation ID 做只读
   `operation.status` 核对；该查询不是新写操作。任何新的用户写意图，包括需要
   写入证据或改变领域状态的显式核对，都必须创建新的 operation ID，禁止重放旧请求。
4. 切换前若没有 in-flight 写操作，新通道从新快照恢复；服务端订阅 cursor 不属于
   安全身份，不能绕过重新认证。默认旧通道优雅关闭；ADR 0041 的 Relay-first P2P
   例外允许旧 Relay 在最终安全提交前继续服务活动路径，并在提交后保留为仅有低频
   控制能力的热 standby，但不得再派发业务协议操作。
5. 同一业务操作不能同时在 SSH 与 Relay 上并发发送。重复的请求 ID 由 Gateway
   幂等/冲突表裁决，结果未知保持可见。
6. 路由状态至少区分：`disconnected`、`connecting`、`authenticating`、
   `connected`、`degraded`、`blocked`、`revoked`。显示实际 Route，避免用户误以为
   自己仍走直连。
7. 后台系统挂起后不假定原连接仍有效。恢复必须重新认证和 resync；推送可在手机
   无活动数据通道时触发，但详情仍需恢复 E2EE 后读取。

### 9. 失败关闭矩阵

| 条件 | 必须结果 | 禁止降级 |
| --- | --- | --- |
| 平台密钥库不可用/损坏 | 阻止配对或连接，给结构化错误 | 写明文 key 文件、环境变量或 SQLite |
| Gateway/手机指纹或 key epoch 不匹配 | 中止握手，要求重新确认 | TOFU 后静默继续 |
| 配对过期、重复、被拒绝或 intent 已烧毁 | 403/409，零授权副作用 | 复用旧码或自动批准 |
| capability 未知、过期、超出资源范围 | 403，不执行领域操作 | 把未知当作只读或全局 |
| Relay route 被替换、降级或重放 | 终止通道并要求重新握手 | 仅凭 WSS/TLS 接受 |
| SSH Host Key 变化或转发超出固定目标 | 阻断并提供诊断 | 忽略 Host Key、开放任意转发 |
| Windows OpenSSH 限制无法验证 | 禁用 SSH Direct | 建议普通管理员账号继续使用 |
| 手机撤销/密钥轮换 | 立即关闭会话和新连接 | 仅从 UI 隐藏设备 |
| 写操作结果未知 | 保留 unknown，只查询或用户新建操作 | 换 Route 或重连后自动重发 |
| 推送目标无效或权限已撤销 | 回退 Inbox/登录态 | 根据推送载荷直接审批 |
| 密码学或 SSH 库未通过 Spike/审计门禁 | 不启用对应 Route | 自创算法、禁用校验或只保留 TLS |

### 10. 威胁模型

| 资产/攻击者 | 主要威胁 | 控制 | 剩余风险 |
| --- | --- | --- | --- |
| 手机长期密钥 | 丢机、备份提取、恶意 App、崩溃日志 | 系统密钥库、原生边界、生物锁、撤销、无明文回退 | 已解锁且被控制的设备可代表用户操作 |
| 配对二维码/短码 | 偷拍、转发、钓鱼替换 | 高熵单次短期、签名请求、Windows 指纹和 scope 确认 | owner 未核对指纹就批准 |
| Relay 运营者/被攻陷 Relay | 读取、重放、替换、关联连接 | 内层 E2EE、route transcript 绑定、最小帧、无持久化 | IP/流量/时序相关元数据 |
| 网络 MITM/降级 | 劫持 SSH/WSS、回放旧会话 | Host Key 固定、TLS、双向身份、前向保密、序号与重放拒绝 | 端点本身被攻陷 |
| SSH 密钥泄露 | 获得 Windows shell 或其他端口 | 专用受限账号/key、仅固定 loopback 转发、E2EE 二次认证 | Windows OpenSSH 策略缺口，Spike 不通过则禁用 |
| 恶意 push payload/Deep Link | 泄露内容或诱导写操作 | 不透明 payload、目标和权限重校验、仅导航 | 通知存在本身可能暴露 attention 时序 |
| Gateway 数据/日志泄漏 | 保存会话密钥、正文或 token | 密钥分离、零化、脱敏审计、无正文日志 | 同用户恶意进程可尝试调用系统密钥库 |
| 被撤销设备 | 离线继续访问缓存或旧 token | 服务端撤销、短时 join 凭证、重连拒绝 | 无法远程擦除用户设备上的已读缓存 |

### 11. 数据与接口合同

实现可自行选择表名，但必须满足以下可观察合同：

```ts
type MobileRoute =
  | {
      kind: "ssh";
      host: string;
      port: number;
      username: string;
      hostKeyFingerprint: string;
      mobileProtocolPort: number; // Gateway-owned loopback listener; never HTTP/UI
    }
  | { kind: "relay"; origin: string; routeId: string };

type MobileApproval = {
  deviceId: string;
  keyFingerprint: string;
  keyEpoch: number;
  routes: MobileRoute[];
  capabilities: Array<{
    capability: string;
    resource: { kind: string; id: string };
    constraints?: Record<string, string | number | boolean>;
  }>;
  intentId: string;
  expiresAt: number;
};
```

Gateway 的移动协议入口必须在执行领域操作前重新读取当前 grant、Host/Workspace
归属、Provider capability 和撤销状态。客户端缓存的能力清单只用于 UI 降级，
不能代替服务端授权。协议版本不兼容时返回显式 `protocol_incompatible`，不能
猜测字段或忽略未知安全相关 capability。

### 12. 审计与运维

1. Gateway 只追加记录配对请求、owner 批准/拒绝、grant、撤销、路由凭据吊销和
   高风险操作；不记录可重放秘密或完整业务正文。
2. Relay 访问日志与指标按 route 哈希或短 ID 聚合，限制 IP/时间元数据保留；
   公共部署必须有独立的数据保留策略和管理员访问审计。
3. 自托管安装必须支持 TLS 证书配置、WSS 升级、速率/token 配置、APNs/FCM 凭证
   可选配置、升级回滚、健康检查和日志脱敏。
4. 公共 Relay 需要账户/route 配额、IP/设备限流、异常连接检测、密钥轮换、指标
   告警和故障恢复演练。Relay 不解密消息，因此内容审核不能成为其承诺能力。

## Rejected Alternatives

1. **复用浏览器 `ch_session` Cookie 作为手机长期身份**：浏览器会话与设备密钥
   生命周期不同，不可证明私钥归属，也不支持能力级撤销。
2. **让 Relay 解密或直接访问 Gateway HTTP API**：会把中心服务变成高价值明文
   控制面，并扩大跨租户和代理 SSRF 风险。
3. **手机通过 SSH 使用管理员账号和普通 Shell**：一把手机 SSH key 会获得远大于
   Sovrel 的业务权限，无法满足受限移动授权。
4. **Relay 只依赖 WSS/TLS，不做端到端加密**：Relay 运营者、日志或中心故障会
   暴露提示词、代码和审批正文。
5. **在重连或换 Route 时自动重放未知写操作**：违反 ADR 0022，可能重复发送、
   重复审批或重复修改文件。
6. **推送携带会话标题、主机名、审批原因或正文**：APNs/FCM、锁屏和通知历史会
   成为额外数据面，Deep Link 还会形成文本注入风险。
7. **自行组合 Ed25519/X25519/AES-GCM 来发明移动通道协议**：现有 SecretBundle
   原语可复用经验但不能替代经过审计的交互式密钥交换和记录层实现。
8. **发现 Windows OpenSSH 难限制后回退到默认 HTTP/UI 端口 8060**：这会绕过本 ADR，
   必须保持 SSH Direct 禁用直到独立移动监听器与受限方案被验证。

## Consequences

- 需要新增移动专用 grant 与 route 生命周期模型，不能把现有对象级
  `device_grants` 当成通用权限系统。
- Windows 与手机都要发布可旋转的身份公钥；密钥库不可用时移动功能不可用。
- Relay 工程必须把“不可读正文”作为架构不变量，删除任何尝试解析业务帧的捷径。
- SSH Direct 是可部署选项，不是默认假设；每个 Windows OpenSSH 版本必须通过
  真实隔离验证。
- 手机后台能力依赖系统推送和重新连接，不依赖长期存活的 SSH/WebSocket。
- 所有实现、协议测试和运营文档都需同时覆盖自托管与公共 Relay，不能只验证一端。

## Required Verification

### 13.1 身份、配对与授权

- [ ] Gateway/device ID、canonical public bundle 和 fingerprint 有跨 Node/native
  测试向量；篡改任一字段导致校验失败。
- [ ] 配对 intent 的创建、过期、拒绝、重复 redeem、并发 owner 确认和撤销均为
  单次事务语义，无部分 grant。
- [ ] 能力枚举不接受 `*`、未知 capability、跨 Host/Workspace 资源或已撤销设备。
- [ ] iOS/Android 密钥库不可用、锁定、损坏和重启后的行为符合失败关闭；日志、
  崩溃报告和 JS 内存检查不出现私钥。

### 13.2 E2EE 与 Relay

- [ ] #391 选定库的版本、许可证、安全评审记录和可复现互通向量被记录。
- [ ] 双方身份错误、key epoch 变化、Relay route 替换、算法降级、帧篡改、重复/
  乱序/跳号、旧会话重放和超大帧全部拒绝。
- [ ] Relay 负向测试跨租户 route、重复 join、过期 token、慢消费者、半开连接和
  容量上限；日志中不出现正文或测试明文 sentinel。
- [ ] 手机与 Gateway 在 Relay 断开后重新握手；订阅可恢复但应用写操作不重放。

### 13.3 SSH Direct

- [ ] 在隔离 Windows OpenSSH 与专用非管理员账号上验证 key-only 登录、禁止
  shell/PTY/SFTP、固定 `direct-tcpip` 到 `mobileProtocolPort`、并发和断开清理。
- [ ] Host Key 正确、变化和缺失三种路径均有确定性结果；错误时零隧道数据发送。
- [ ] Gateway 的 `mobileProtocolPort` 与 HTTP UI/API 端口不同且只监听 loopback；
  该监听器只接受 `mobile-protocol-v1` 握手，不提供 HTTP/UI/API。SSH 用户对
  `8060`、其他端口、任意文件的访问均被服务端策略拒绝，即使客户端绕过产品 UI
  直接使用通用 OpenSSH 客户端也一样。
- [ ] 撤销 SSH 授权 key 与移动 grant 后，新连接和旧会话都失败；隧道内仍验证
  设备 grant。

### 13.4 推送、Deep Link 与 Route 切换

- [ ] 推送 payload 只含不透明、通用字段；静态与运行时测试都找不到 Host、会话
  标题、审批原因、文件路径或提示词。
- [ ] 点击失效、已撤销或伪造 Deep Link 只进入安全回退，不发送审批、消息或重试。
- [ ] `ssh-first`/`relay-first`、超时、手动切路和恢复都只维护一个活动通道；存在
  未知写操作时不会自动重发。
- [ ] 自托管无推送凭证时稳定显示 unavailable；公共 Relay 的 APNs/FCM 失效 token
  可清理且有配额/限流。

### 13.5 真实设备验收边界

工程 Issue 可以用确定性 fixture 和隔离服务关闭；真实 iPhone/Android 后台挂起、
APNs/FCM、Windows OpenSSH 版本矩阵和公共 Relay 运营演练由独立 Acceptance Issue
记录设备、系统、构建号、证据与剩余风险，不由单元测试代替。

## Open Decisions

1. #391 最终选定的 E2EE 协议套件与跨 Node/iOS/Android 实现；在证据完整前不得
   进入生产代码。
2. #391 验证 Windows OpenSSH 对 shell、PTY、转发目标和账号权限的实际限制能力。
3. 公共 Relay 的账户提供方式、是否允许匿名自托管 route，以及元数据保留期限。
4. 哪些高风险移动 capability 强制需要每次生物识别，哪些只需短时重新确认。

上述问题不改变本 ADR 的身份分层、端到端加密、最小推送和失败关闭边界；它们只
决定具体实现与运营配置。
