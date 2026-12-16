# ADR 0015: CLI Profile 与 SecretBundle 的同步边界

- Status: Accepted
- Date: 2026-12-02
- Work package: WP11

## Context

设计文档要求区分 Profile、SecretRef 和 SecretBundle，并且不复制整个 `~/.codex`
或 `~/.claude`。当前 Hub 只有 `hosts` 行，Host 配置和 `updatedAt` 被当作
`configRevision` 使用；没有独立的 CLI Profile 模型。如果直接复用 Host ID 作为
Profile 身份，Profile 会被机器、SSH target 或重建后的 Host 绑定，换机即失去连续性。

同步还涉及三类容易被混为一谈的信息：可安全同步的配置值、只应同步名称的引用、
只能留在本机的认证内容。把登录探测结果当作授权，或把 Hub 当作可解密的密钥保管
方，都会把一次 Hub 泄露放大成跨设备凭据泄露。因此在任何写入 API 之前先固定身份、
字段分级、设备授权顺序和最小切片。

## Decision

1. **ProfileV1 使用独立身份。**
   - Profile 由 opaque UUID 标识，形如 `profile:v1:<uuid>`；UUID 不由路径、Host、
     Provider 名称或 display name 派生。
   - Profile 带单调递增的 `revision`，每次被接受的本地修改加一；`updatedAt` 只作
     展示，不参与排序或冲突裁决。
   - Profile 不携带 Host ID。Host 只通过本地 `hostBinding` 记录
     `(hostId, profileId, boundRevision, boundAt)` 建立绑定；Host 删除、重建、
     更换 SSH target 不会删除 Profile 或改变其 UUID。
   - 同一个逻辑 Profile 可以绑定多台 Host；每台 Host 的本地字段仍由该 Host 自己
     校验，不因为 Profile 相同而共享授权。

2. **字段分级固定为四类。**

   | 分级 | 例子 | Hub 行为 |
   | --- | --- | --- |
   | `syncable` | Provider ID、模型默认值、reasoning/effort 默认值、不含凭据的 endpoint base URL、非秘密 MCP 定义、默认权限、display name | 可同步；按用户作用域明文存储；参与 revision/digest |
   | `reference` | SecretRef 类型与名称（keychain item、环境变量名、文件路径）、Host 别名、Workspace 路径声明、CLI 可执行文件名 | 只同步引用名；Hub 不解析、不打开、不读取目标值 |
   | `local-only` | CLI home 内容（`auth.json`、sessions、rollouts、history、logs）、SSH 私钥和 passphrase、shell history、PTY/进程状态、含凭据的环境变量 | 不入 Hub；inventory 只允许存在性或计数摘要 |
   | `authorization` | access token、API key、OAuth refresh token、CLI 登录 Cookie、SecretBundle 明文、设备 grant | 永不作为 Profile 字段；只能通过设备侧 SecretBundle 传递 |

   未知字段必须显式归类；不能默认当作 `syncable`。Provider 新增配置项时需要版本化
   schema 和 redaction 测试，而不是把整个 config 文件当作 opaque JSON 上传。
   `local-only` 和 `authorization` 字段永不写入 Hub 数据库、SSE、日志或 Markdown；
   迁移导出包默认也排除这些字段。

3. **路径可以同步声明，但不能同步信任。** Workspace、CLI home、key 文件和 known
   hosts 的路径可以作为 `reference` 出现在 Profile 中，但目标端必须按 ADR 0009
   的 Host 语义重新验证：平台、大小写、realpath containment 和 Workspace current
   mapping 都由目标端决定。Hub 不因同步来的路径创建目录、读取文件或扩大 scope。
   未验证路径只能显示为 unresolved。

4. **认证观察不是授权。** `loginStatus`、账号摘要、套餐或额度等探测结果可以缓存
   并汇总展示，但它只是某一设备、某一 Host 在某一时刻的观察值：
   - 它不能触发 SecretBundle 解封、Provider 写入、委派或 Host 启用；
   - 它不跨 Host 传递，Host A 已登录不代表 Host B 已登录；
   - 它必须带 `observedAt`、`expiresAt` 和来源设备，过期后显示 stale，不能沿用为
     新的授权事实。

5. **SecretBundle 只保存密文和每设备 wrapped key。** Hub 侧的 bundle 记录包含：
   版本、ciphertext、AEAD 参数、每设备 `{ deviceId, wrappedKey, keyEpoch, alg }`、
   创建者和审计 ID。内容密钥由发送设备生成，Hub 永不持有明文内容密钥或可直接
   解密的私钥。接收设备用自己的私钥解封 wrapped key，再解密 payload。

6. **设备密钥在操作系统密钥库。** 每台设备生成：
   - Ed25519 身份/签名密钥，用于设备注册、challenge 签名和审计归属；
   - X25519 KEM 密钥，用于接收 wrapped key。

   私钥只存在于 OS 密钥库（Windows DPAPI/CNG、macOS Keychain、Linux libsecret
   或明确批准的等价后端），不导出给 Hub、不写 Markdown、不进入日志。Hub 只保存
   设备 ID、公钥、名称、创建/撤销时间和 grant。

7. **设备身份、grant、撤销和审计必须先于 SecretBundle API。** 顺序固定为：
   设备注册与公钥验证 → 用户显式 grant（按 Profile/Provider/Host 限定）→ 撤销
   与轮换 → 审计查询 → 才允许 bundle 上传/读取。没有已验证的设备身份和 grant，
   Hub 不得提供 SecretBundle 写入端点，也不得返回已有 bundle 的 wrapped key。

8. **最小切片只做 configRevision 与 inventory。**
   - S0：版本化 `ProfileV1` schema、字段分级、revision/digest 计算、本地 CLI
     inventory（只读扫描，不写 CLI 配置）。
   - S1：Hub 只读 inventory API，合并本地 Profile、Host binding 和带过期的 auth
     observation 摘要，暴露 `configRevision`、digest、字段分级和 unresolved 状态。
   - S0/S1 不提供同步写入、不解析 SecretRef、不上传认证内容、不创建 bundle。
     等设备身份与授权合同验收后，才进入 S2 grant/撤销/审计和 S3 SecretBundle。

9. **冲突处理禁止 last-writer-wins。** Hub 记录上次接受的 `revision` 和规范化
   digest。相同 revision 但 digest 不同，或本地 revision 低于 Hub 已接受的
   revision 且内容不同，都进入显式冲突，要求用户选择。任何"按时间戳取最新"的
   合并都不得用于 Profile。

10. **inventory 和审计必须脱敏。** inventory 不返回 authorization 值、CLI home
    文件内容、key 内容或环境变量值；只返回键名、存在性、分级和验证状态。审计
    记录 actor、device、profile revision、action、target scope、结果和时间，不记录
    秘密内容。

## Consequences and Risks

- Profile 与 Host 解耦后，Host 重建不再丢配置身份，但需要额外维护 hostBinding
  和 Profile 去重；同一 CLI 在两台设备上产生的两个 Profile 不会自动合并。
- 字段分级会让"一键同步全部配置"变成显式选择；未归类字段会被拒绝，用户可能
  觉得同步不完整，但这比静默上传凭据安全。
- 路径声明跨设备后经常 unresolved。UI 必须把它显示为待验证声明，而不是已生效
  配置，否则用户会以为远端目录已被创建或授权。
- auth observation 只反映探测时刻，可能被 Provider 风控、过期或撤回；它不能让
  Hub 证明某设备仍可写入。
- 撤销设备只能阻止新的 wrapped key 发放和后续读取，不能擦除已下载的 ciphertext
  或已解密的本地副本。撤销语义必须在 UI 和文档中明确。
- OS 密钥库在无图形会话的 Linux、容器或 CI 环境中可能不可用。没有批准的后端时
  必须拒绝注册设备密钥，不能回退到明文文件。
- 设备被攻陷后，攻击者可能用合法设备身份重新封装密钥。Ed25519 签名和审计只能
  提供归属和事后追踪，不提供对恶意设备的内容保护。
- CLI 配置 schema 会随 Codex/Claude 版本漂移。ProfileV1 需要版本化字段映射，
  未知字段必须显式保留为 `unknown`，不得静默丢弃或猜测语义。

## Rejected Alternatives

- 复用 Host ID 作为 Profile ID：Profile 会绑定机器和 SSH target，Host 重建或换机
  会制造假冲突，也无法表达一台机器上的多个 CLI Profile。
- 直接同步整个 `~/.codex`、`~/.claude` 或 Antigravity 配置目录：会把 sessions、
  rollouts、日志、设备状态和认证内容一起搬运，远超用户选择的配置范围。
- 在 Hub 侧解密或托管内容密钥：Hub 泄露会变成所有设备凭据泄露；"服务端主密钥"
  不是端到端加密。
- 为方便先提供明文 secret 上传端点：任何后续加密都无法撤回已经泄露的明文。
- 把 `loginStatus`、套餐或额度当作授权：探测结果不是用户 grant，也不能证明目标
  Host 可写。
- 用 `updatedAt` 做 last-writer-wins：时钟漂移和多设备并发会让旧配置覆盖新配置，
  且无法区分"内容相同"与"故意回退"。
- 在 SecretBundle API 之后补设备身份：没有 grant 和撤销的 bundle 端点等价于
  匿名密钥分发，无法审计也无法止损。

## Required Verification

- ProfileV1 schema 测试：UUID 与 Host ID 独立，display name 或 Host 重建不改变
  UUID，revision 单调递增，同 revision 不同 digest 触发冲突而非覆盖。
- 字段分级测试：authorization 值不出现在 inventory、digest、日志或 HTTP 响应；
  `local-only` 文件内容不被读取并返回；未知字段被拒绝或标记 unknown。
- 路径测试：同步来的路径在目标端未验证时保持 unresolved，不创建目录、不读取
  文件、不扩大 Workspace scope；验证失败不升级为授权。
- auth observation 测试：过期后为 stale，不参与任何授权判定；Host A 的登录状态
  不影响 Host B 或 SecretBundle 解封。
- 设备密钥测试：Hub 数据库中没有明文内容密钥或设备私钥；未 grant 设备无法获得
  wrapped key；撤销后不能获取新 wrapped key；审计记录完整且不含秘密。
- API 顺序测试：设备身份、grant、撤销和审计合同未通过时，SecretBundle 路由不存在
  或固定返回未实现，不能接受上传。
- S0/S1 测试：inventory 只读，任何 POST/PUT/PATCH 同步写入被拒绝；configRevision
  与字段分级在 API 响应中稳定可见。

## Open Questions

- Profile 是用户级全局对象还是项目级对象；跨设备出现同名 CLI 配置时，是否需要
  用户显式合并，而不是按 Provider 自动归并。
- SecretBundle 的 AEAD 算法、KDF、nonce 管理和密钥轮换格式尚未冻结；需要单独的
  加密设计评审，不能由实现细节默认决定。
- 设备 attestation 的最低要求是什么；仅持有 OS 密钥库中的私钥是否足以注册，
  还是需要一次性配对确认或硬件-backed 证明。
- Linux 无 libsecret、Windows 无 DPAPI 可用身份时的行为；是否提供显式
  "本机不参与 SecretBundle"的降级模式。
- 已下载密文的撤销语义、备份恢复和多设备密钥丢失后的重新封装流程。
- Provider OAuth refresh token 自身轮换时，Bundle 是否需要版本化更新，以及如何
  避免旧 token 在新设备上复活。
- CLI 配置 schema 版本漂移的策略：保留 unknown 字段、拒绝整份配置，还是提供
  Provider 专用迁移器。

## Increment: Runtime vs native apply (#354/#355)

Saving or applying a Runtime Profile does not write a native CLI file. Runtime
apply validates Host/Provider capability and returns a session projection;
native apply is a separate explicit operation against a fixed file under the
Host CLI home. Native apply preserves comments/unknown keys, uses atomic rename
and a bounded backup, re-reads the file, and never starts or restarts a CLI.
Configuration bodies, resolved absolute homes and secrets never enter Profile
digests, HTTP errors or logs.
