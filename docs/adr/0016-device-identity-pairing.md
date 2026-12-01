# ADR 0016: 设备身份、配对与授权边界

- Status: Accepted
- Date: 2026-12-02
- Work package: WP5.2 / WP11.2

## Context

当前 `server/src/devicePairing.ts` 只在内存 `Map` 中保存每个用户的一条随机短码，
它明确不是登录凭据，也不能创建 session、Cookie 或 Host 权限。ADR 0013 已冻结
“配对短码不等于远程登录”，ADR 0015 已冻结 Profile、SecretBundle 和设备密钥的
分级，并要求设备身份、grant、撤销和审计先于 SecretBundle API。但至今没有持久化
配对 intent、设备公钥、授权范围或撤销审计；`auth.ts` 仍把 session Cookie 的
`secure` 固定为 `false`，`remoteEntry.ts` 也仍报告 CSRF 未强制、CSP 未设置。

本 ADR 固定设备身份、Tauri IPC、配对审批、数据模型、远程入口前置和 D0/D1 切片。
它不实现 SecretBundle，不授予远程登录，也不把配对短码当作设备已授权的证明。
设备身份必须区分三个对象：owner 创建的 `pairing_intent`、设备签名的
`pairing_request`、owner 显式批准的 `device_grant`。任何一步缺失都不得产生设备
身份或可用的授权。

## Decision

### 1. 设备身份与密钥保管

1. 每台设备只生成一次 opaque 设备身份 `deviceId = dev:v1:<uuid>`，不由主机名、
   用户名、路径、显示名称或 SSH target 派生。重置身份必须生成新 `deviceId`，
   旧设备只能撤销，不能把新密钥覆盖到旧身份上继续使用。
2. 本地生成 32 字节随机 seed，使用 HKDF-SHA256 以固定、带版本和用途的 domain
   separation 派生 Ed25519 签名种子与 X25519 加密私钥。私钥和 seed 只存在于操作
   系统密钥库，不写入 Hub、Markdown、日志、崩溃报告、剪贴板或浏览器存储。
3. 密钥库后端固定为：
   - Windows：DPAPI，用户作用域，不启用机器作用域或服务账号共享 blob；
   - macOS：Keychain generic password，限定当前用户；
   - Linux：Secret Service/libsecret，限定当前登录用户。

   没有可用后端时返回 `keystore_unavailable`，设备身份状态为 blocked，不得回退
   到明文文件、环境变量、注册表、SQLite 或 Hub 托管私钥。
4. 公钥包版本化为 `device-public-bundle-v1`，包含 `deviceId`、Ed25519 公钥、
   X25519 公钥、算法、`keyEpoch` 和创建时间。私钥永不进入请求体。
5. `keyFingerprint` 由服务端和本机共同计算：

   ```text
   SHA-256("ai-agent-workspace/device-key-fingerprint/v1\0" ||
           canonical_public_bundle_bytes)
   ```

   公钥包字段顺序、长度前缀和编码由 `device-public-bundle-v1` 固定。Hub 只保存
   公钥包、`keyFingerprint`、`deviceId`、grant 和审计，不保存 seed、私钥或可直接
   解密的 wrapped key。
6. 密钥轮换是独立动作：新公钥包产生新 `keyFingerprint`，必须重新经过 owner
   approval；已有 grant 不因公钥变化自动继承。旧设备密钥的撤销不得删除审计。

### 2. Tauri IPC 与能力边界

1. 设备身份只通过下列 Tauri command 暴露，且全部由 Rust 内部完成 HTTP 请求与
   签名；私钥、seed 和签名字节不得返回给 JavaScript：
   - `device_identity_status`：返回 `state`、`backend`、可选 `deviceId` 和
     `keyFingerprint`；密钥库不可用时返回结构化 `keystore_unavailable`。
   - `device_pairing_redeem`：输入只能是配对码与请求 scope；Rust 构造规范化
     transcript、签名并提交。提交前必须弹原生确认框，显示请求 origin、当前 Hub
     用户、配对码前缀（只显示前 4 个字符和总长度，不显示完整码）、规范化 scope。
     用户取消时不得发送请求。
   - `device_pairing_probe`：使用设备签名查询 request 状态，不接受匿名或仅有
     requestId 的探测。
   - `device_sign_challenge`：只签署带固定 domain、用途、受众、nonce 和过期时间的
     服务端 challenge；不得成为任意字节签名器，也不得把签名字节交给页面。
2. 新增专用 capability `src-tauri/capabilities/device-identity.json`：
   - `local: false`；
   - `remote.urls` 只允许精确的 `http://127.0.0.1:8060/*`；
   - 权限只包含上述设备 command，不继承 `core:default` 的不必要能力。

   不得把设备 command 加入 `default.json` 或 `gateway-remote.json`，不得允许
   `http://localhost:5173/*`、`https://*`、通配 host 或 `dangerousRemoteDomainIpcAccess`。
   `gateway-remote.json` 现有的 Vite 开发 origin 不能作为设备 IPC 的通行证。
3. Rust 在 command 入口再次校验 webview URL 的 scheme、host、hostname 和 port，不能
   只依赖 capability 匹配。非 `http://127.0.0.1:8060` 的请求返回
   `ipc_origin_rejected`。远程 HTTPS 页面即使由同一 Hub 提供，也无 IPC。
4. 原生确认框必须是 Rust/OS 原生交互，不能使用页面内可伪造的 `<dialog>`、toast
   或可被 CSS 覆盖的遮罩。默认动作是取消，确认文本不能预先聚焦“允许”按钮。

### 3. 配对流程

1. 已登录 owner 创建配对 intent，请求 scope 只能是 `profile`、`provider`、`host`
   的显式对象集合。intent 有效期固定 10 分钟、单次使用；同一用户已有未过期
   intent 时返回 409。数据库只保存 `code_hash`，不保存明文 code。
2. 配对码使用至少 18 字节随机数编码；`code_hash = SHA-256("pairing-code/v1\0" ||
   code)`，比较使用恒定时间函数。code 只显示一次，不写日志、不进入 SSE、不进入
   Project Board 或 Markdown。过期、拒绝和成功消费都使 code 不可再用。
3. 设备在原生 App 中提交配对码、公钥包、规范化 transcript、Ed25519 签名、
   nonce 与请求 scope。服务端校验 code hash、TTL、单次状态、签名、公钥包版本、
   fingerprint 和 scope 语法。
4. `redeem` 只创建 `pairing_requests` 的 `pending_owner_confirmation`，返回
   `requestId`、`keyFingerprint` 和 pending 状态。它必须：
   - 不设置 `ch_session` 或其他 Cookie；
   - 不创建 session、不把设备当作已登录用户；
   - 不创建 `devices`、`device_keys` 或 `device_grants`；
   - 不返回 SecretBundle、Host 内容、token 或设备私钥相关信息。
5. owner 在已认证的 Settings 中按 `keyFingerprint` 显式 approve。审批界面必须同时
   显示待批准 scope、request 时间和设备身份摘要。服务端要求当前 owner 与 intent
   的 `user_id` 相同，并在一个 SQLite 事务中完成：
   - 校验 request 仍为 `pending_owner_confirmation` 且未过期；
   - 校验批准 scope 是请求 scope 的子集，且每个对象当前存在并属于该用户；
   - 写入 `devices`、`device_keys`、`device_grants` 和一条 `device_audit`；
   - 把 request 置为 `approved` 并烧毁 intent。

   重复 approve、已过期、已拒绝、已烧毁或并发状态变化返回 409，不产生部分设备或
   部分 grant。
6. 批准 scope 只能收缩，不能借审批替换、追加或扩大。没有对象级对象时不得产生
   “全局 grant”，也不得用空 scope 表示全部权限。
7. 设备通过带签名的 `probe` 查询状态。approved 只返回已批准的公开 scope、
   `deviceId` 和 `keyFingerprint`，不返回 Cookie、session、wrapped key 或
   SecretBundle。
8. owner 拒绝后 request 为 `denied`，intent 被烧毁；过期后为 `expired` 并烧毁；
   任何后续 redeem 或 approve 都返回 409/403，不能复活旧 code。
9. transcript 不使用各语言默认的 JSON 序列化结果。v1 固定为：

   ```text
   "ai-agent-workspace/device-pairing/v1\0" ||
   u32 field_count ||
   repeated(u8 field_id, u32 byte_length, bytes)
   ```

   字段顺序固定为 `kind`、`intent_code_hash`、`device_id`、`key_fingerprint`、
   `public_bundle`、`scope`、`nonce`、`issued_at`。字符串 UTF-8，整数大端，
   scope 数组按类型和对象 ID 排序并去重。签名为 Ed25519 对 transcript 原始字节的
   签名；`transcript_hash = SHA-256(transcript_bytes)`。
10. `nonce` 和 `transcript_hash` 在 24 小时窗口内各自唯一。唯一性由数据库事务
    和索引/窗口查询保证，不依赖进程内存。任何重放、重复 nonce 或相同 transcript
    返回 409，不得自动换 nonce 重试。
11. 服务端时钟是权威时间。`issued_at`、`expires_at`、`decided_at` 和审计时间由
    服务端写入；设备时间只用于诊断。设备 `issued_at` 与服务器接收时间偏差超过
    intent TTL 时拒绝，不能用设备时钟延长或缩短审批窗口。

### 4. 数据模型与授权不变量

D1 固定以下六张表；D0 只创建并使用前两张，后四张在 D1 迁移中加入。

- `pairing_intents`：`id`、`user_id`、`code_hash`、`requested_scope_json`、
  `issued_at`、`expires_at`、`status`、`redeemed_at`、`burned_at`。明文 code 不存在。
- `pairing_requests`：`id`、`intent_id`、`user_id`、`public_bundle_json`、
  `key_fingerprint`、`requested_scope_json`、`signature`、`transcript_hash`、
  `nonce`、`status`、`submitted_at`、`decided_at`。状态固定为
  `pending_owner_confirmation`、`approved`、`denied`、`expired`、`burned`。
- `devices`：`id`、`user_id`、`key_fingerprint`、`display_label`、`status`、
  `created_at`、`revoked_at`。一个用户内 `key_fingerprint` 不能同时绑定两个 active
  `deviceId`。
- `device_keys`：`id`、`device_id`、`alg`、`public_key`、`key_fingerprint`、
  `key_epoch`、`created_at`、`revoked_at`。只存公钥。
- `device_grants`：`id`、`device_id`、`user_id`、`scope_type`、`scope_id`、
  `created_at`、`revoked_at`。`scope_type` 只允许 `profile`、`provider`、`host`，
  不接受 `global`、`*` 或 `secret_bundle`。
- `device_audit`：`id`、`actor_user_id`、`device_id`、`request_id`、`action`、
  `scope_json`、`result`、`at`。只追加，不提供 update/delete API。

授权不变量：

- 没有 `device_grants` 的设备不能读取任何 profile/provider/host 内容，也不能获得
  SecretBundle wrapped key。
- grant 必须按对象 ID 独立校验；Host A 的 grant 不证明 Host B 可读，Provider A 的
  grant 不证明 Provider B 可读。
- 撤销先置 `devices.status = revoked`，再关闭全部匹配 grant 并追加审计；重复撤销
  返回同一终态，不重新激活、不删除历史，也不扩大权限。
- 审计不记录配对码、code hash、私钥、signature 原文、SecretBundle 明文或 bearer
  token；可记录公钥 fingerprint、scope 摘要、request ID、actor 和结果。
- 没有 SecretBundle scope。SecretBundle 上传/读取端点在本 ADR 的 D0/D1 中不存在，
  必须等待 ADR 0015 的加密格式评审和设备 grant 验收。

### 5. remote-secure 前置

1. HTTPS/TLS 终止是运维断言，不是 Gateway 能自证的事实。启用 `remote-secure`
   前必须显式记录入口 URL、TLS 终止位置和责任人；入口 URL 必须是 `https://`。
   只有 HTTP bind、Tailscale 明文端口或未声明终止位置的反向代理不得标记为
   remote-secure。
2. 当前 `auth.ts` 的 `secure: false` 是已知缺口。remote-secure 必须使用
   `HttpOnly`、`SameSite=Lax`、`Secure` 的 session Cookie；`loopback-dev` 明确保持
   `Secure=false` 仅用于本地开发。清除 Cookie 也必须使用相同属性。
3. 所有依赖 session Cookie 的跨设备写操作必须经过 CSRF：approve、deny、revoke、
   scope 变更和设置写入都要求服务端 token 与专用 header 匹配，来源 origin 必须与
   `Host` 一致，缺失、过期、错误或跨来源一律 fail closed。设备 redeem/probe 使用
   设备签名而非 Cookie；若未来使用 Cookie，也必须叠加 CSRF，不能把签名当作 CSRF
   的替代。
4. remote-secure 必须发送严格 CSP：禁用 inline script、`eval`、未声明 frame 和
   object；至少设置 `default-src 'self'`、`frame-ancestors 'none'`、
   `base-uri 'none'`、`object-src 'none'`，并按实际 API/SSE/媒体 origin 收紧
   `connect-src`。`remoteEntry.ts` 只能在 header 实际发出后报告 `enforced`。
5. 浏览器永远不持有设备私钥或 seed。Web UI 只能显示 fingerprint、scope、approve
   或 revoke 状态；配对码输入、密钥生成和签名只在 Tauri 原生进程。远程 HTTPS
   页面不能调用设备 IPC，也不因拥有 owner session 获得设备私钥。
6. 在 HTTPS 断言、Secure Cookie、CSRF 和 CSP 全部通过前，remote-secure 的设备
   approval 入口保持 blocked；不得先用不安全的 Cookie 形态开放远程配对。

## Threat Model

| 资产 | 主要威胁 | 本 ADR 的控制 |
| --- | --- | --- |
| seed/私钥 | 浏览器 XSS、Hub 泄露、明文备份、同用户恶意进程 | 只进 OS 密钥库；不进 Hub/JS；无明文回退 |
| 配对码 | 钓鱼转发、截图、暴力猜测、数据库离线爆破 | 10 分钟、单次、高熵、数据库只存 hash、原生确认框 |
| owner session | CSRF、跨站审批、会话劫持 | Secure Cookie、CSRF、origin 校验、显式 fingerprint 审批 |
| grant scope | 越权 Host/Profile/Provider、隐式全局权限 | scope 白名单、对象级校验、子集约束、无 SecretBundle scope |
| 审计 | 抵赖、删除历史、记录秘密 | 只追加、无 update/delete、脱敏字段 |
| 传输 | 重放、篡改、TOCTOU、时钟偏移 | 签名 transcript、24h nonce/hash 唯一、事务、服务端时钟 |
| IPC | 远程网页冒充本地页面、任意签名 | capability 仅 loopback、Rust origin 双检、固定 challenge |

同用户恶意软件若已能调用 DPAPI/Keychain/libsecret，仍可请求解密或代签；软件密钥库
不提供对已攻陷用户会话的隔离。硬件背书门槛尚未决定，因此本 ADR 只提供归属与
事后审计，不宣称能阻止被攻陷设备。

## Rejected Alternatives

- 复用 `ch_session` Cookie 作为设备身份：设备身份会随浏览器会话过期、复制或撤销，
  无法证明私钥归属，也无法审计设备级操作。
- 配对 code 直接创建 session、设备或 grant：短码只证明 owner 曾发起配对，不能证明
  设备已见过确认框或 owner 已批准具体 scope。
- 把私钥或 seed 放在浏览器 localStorage、Hub 数据库、SQLite 或明文文件：任何 XSS、
  备份或 Hub 泄露都会变成长期设备冒充。
- 密钥库不可用时回退明文文件：会把“没有安全后端”误报为成功配对，并制造无法撤销
  的凭据副本。
- redeem 时自动批准或按 code 自动信任 fingerprint：绕过 owner 显式确认，使钓鱼短码
  可以直接获得设备 grant。
- 允许全局 grant 或 `secret_bundle` scope：当前没有对象级授权模型，全局 grant 会在
  一次错误审批后扩散到所有 Host 和未来 SecretBundle。
- 用设备时钟判断过期或审批窗口：设备可回拨/前拨，且离线设备时钟不可信。
- 使用进程内 Map 保存 intent 或重放窗口：重启即丢失，也无法在并发请求间保证
  单次消费和 24 小时唯一。
- 在 D0/D1 同时开放 SecretBundle：设备身份和撤销尚未验收时开放密文端点，等价于
  匿名密钥分发。

## Consequences and Risks

- 配对会增加一次原生确认和一次 owner 审批，无法像输入短码一样一步完成；这是把
  “请求配对”与“授权具体对象”分开的必要成本。
- Windows DPAPI 用户作用域可用，但同一 Windows 用户下的恶意进程仍可能解密；
  macOS Keychain 和 Linux Secret Service 也依赖当前登录会话。无图形会话的 Linux、
  容器和 CI 会得到 `keystore_unavailable`，相关功能必须显式不可用。
- 设备丢失密钥后不能恢复原 `deviceId`，只能撤销并重新配对；已下载的密文或已解密
  内容不能由撤销擦除。
- D0 只产生 pending request，用户在 Settings 中会看到“等待 owner 确认”而不是
  “已配对”；D1 才产生 devices/grant/audit。任何 UI 不得把 pending 显示为成功。
- `gateway-remote.json` 的 Vite origin 与设备 capability 分离后，Tauri 开发模式若
  仍从 `localhost:5173` 加载页面，将无法调用设备 IPC；设备测试必须使用
  `127.0.0.1:8060` 的 packaged/loopback 载体，不能放宽 capability 来消除这个差异。
- remote-secure 仍依赖运维正确终止 TLS；Gateway 只能验证断言存在和入口 scheme，
  不能证明反向代理没有明文旁路。
- 审计只能证明“谁在何时批准了什么”，不能阻止合法设备被攻陷后滥用已授予 scope。
- CSP、Secure Cookie 和设备 IPC 都是失败关闭项；缺少任一项时配对保持不可用，会
  延长交付周期，但不能用“本地开发能用”替代远程安全证明。
- `device_audit` 只追加会让数据库增长；清理策略只能是归档到新的审计存储，不能
  原地删除或改写记录。

## Required Verification

### 切片 D0：密钥、持久化 intent、redeem pending

文件清单：

- 新增 `src-tauri/src/device_identity.rs`：密钥库抽象、seed 派生、公钥包、
  fingerprint、`device_identity_status` 和内部 challenge 签名。
- 新增 `src-tauri/src/device_pairing.rs`：原生确认框、HTTP redeem/probe、
  transcript 构造；不向 JS 返回签名。
- 修改 `src-tauri/src/lib.rs`：注册设备 command。
- 新增 `src-tauri/capabilities/device-identity.json`：只允许
  `http://127.0.0.1:8060/*`。
- 修改 `server/src/devicePairing.ts`：移除内存 Map，持久化 intent 和
  `pending_owner_confirmation` 描述。
- 新增 `server/src/deviceTranscript.ts`：v1 规范化和 hash，供 Node 服务端与测试
  向量共用。
- 修改 `server/src/routes/auth.ts`：create/describe/redeem/probe 路由，redeem 明确
  不设置 Cookie、不创建 session。
- 修改 `server/src/db.ts`：`pairing_intents`、`pairing_requests`。
- 新增 `server/test/devicePairing.test.ts`、`server/test/deviceTranscript.test.ts`
  和 `src-tauri` 内的 keystore/fingerprint 单元测试。

D0 验收矩阵：

| 测试 | 必须证明 |
| --- | --- |
| transcript 跨语言 | Rust 与 Node 对同一夹具产生逐字节相同的 transcript 和 hash |
| 篡改 | 改 code hash、公钥、scope、nonce 或签名任一字节都返回 400/403 |
| 重放 | 相同 nonce/transcript_hash 在 24h 内第二次提交返回 409 |
| TTL 与单次 | 过期、已 redeem、已拒绝 intent 不能再 redeem；数据库无明文 code |
| 会话边界 | redeem 响应没有 `Set-Cookie`，不产生 session，不建 device/grant |
| keystore 不可用 | 状态为 `keystore_unavailable`，无明文文件产生，redeem 被拒绝 |
| IPC origin | 仅 `http://127.0.0.1:8060` 可 invoke；localhost、HTTPS、远程页均 denied |
| CSRF 回归 | loopback-dev 既有请求不受影响；remote-secure 无 token 的写请求 403 |

### 切片 D1：approve、device、grant、revoke、audit

文件清单：

- 新增 `server/src/deviceRegistry.ts`：approve/deny/revoke/audit/list 纯业务逻辑。
- 新增 `server/src/routes/devices.ts`：owner 审批、设备列表、撤销和审计查询。
- 修改 `server/src/db.ts`：`devices`、`device_keys`、`device_grants`、
  `device_audit`。
- 修改 `web/src/lib/devicePairing.ts` 和 Settings 页面：显示 fingerprint、scope、
  pending/approved/revoked；approve 必须显式选择对象。
- 新增或扩展 `web/test/device-pairing.test.ts`、`server/test/deviceRegistry.test.ts`。
- 仍不新增 SecretBundle 路由；相关路径固定不存在或返回未实现。

D1 验收矩阵：

| 测试 | 必须证明 |
| --- | --- |
| approve 事务 | 设备、公钥、grant、审计同事务落库；失败无部分写入 |
| scope 子集 | 批准不能追加或扩大请求 scope；对象不存在返回 409 |
| 重复审批 | 同一 request 第二次 approve 返回 409，不复制 grant |
| 撤销幂等 | 连续 revoke 返回同一终态；grant 全部关闭；审计只追加 |
| 跨对象隔离 | Host/Profile/Provider 任一越权读取返回 403，不能借用其他 grant |
| 审计脱敏 | 审计无 code、私钥、signature 原文、SecretBundle 或 bearer token |
| TOCTOU | intent 过期、request 过期、撤销与审批并发时只允许一个确定结果 |
| CSRF/来源 | remote-secure 审批缺 token、错 token、跨来源均 403 |
| WSL sshd scope | 独立用户、独立 `CODEX_HOME`、独立 workspace 下只读已 grant host；跨 host 403 |
| SecretBundle 关闭 | D0/D1 没有上传、读取或 wrapped key 端点 |

### 共享负向断言

- `auth.ts` 不得继续在 remote-secure 下发 `Secure=false` Cookie。
- `remoteEntry.ts` 不得在 header 未发出时报告 CSRF 或 CSP 已强制。
- 浏览器网络记录、DOM、WebSocket、SSE 和日志中不得出现 seed、私钥、完整配对码或
  signature 原文。
- WSL 测试必须使用独立 sshd 用户、独立 `CODEX_HOME`、独立 workspace/branch 和
  临时端口，不得读取真实用户 home 或真实凭据。

## Open Questions

以下四点仍需拍板，不在 D0/D1 中默认决定：

1. 浏览器 approve 是否要求重新输入密码，而不是只依赖现有 owner session；尤其是
   扩大 scope 和撤销设备时是否采用更高的重新认证门槛。
2. 审计是否记录 `localInstanceId`，以及它是否需要哈希/轮换；记录可用于区分同一
   设备上的多个 Gateway 实例，也可能形成额外的跨会话关联面。
3. 设备显示标签是否允许 owner 随时修改而不重新配对；若允许，修改是否单独写审计，
   以及设备是否能自行改名。
4. 硬件背书的最低门槛：是否强制 TPM/Secure Enclave/Windows Hello 等证明，还是
   软件密钥库即可注册；不同平台的降级行为和远程 Host 的例外尚未冻结。
