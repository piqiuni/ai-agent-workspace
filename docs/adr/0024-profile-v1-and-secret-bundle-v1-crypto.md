# ADR 0024: ProfileV1 实体模型与 SecretBundle v1 端到端加密契约

- Status: Accepted
- Date: 2026-12-04
- Work package: WP11
- Supersedes / Extends: Extends ADR 0015（同步边界）、ADR 0016（设备身份、配对与授权边界）

## Context

ADR 0015 冻结了 CLI Profile、SecretRef 与 SecretBundle 的四级字段边界、独立 Profile 身份、禁用 last-writer-wins 以及“设备身份与授权必须先于 SecretBundle API”的交付顺序；ADR 0016 已完成 D0/D1 落地（`deviceTranscript.ts`、`devicePairing.ts`、`deviceRegistry.ts`、`routes/devices.ts`、`device_identity.rs`、`device_types.rs`、`device_pairing.rs`、`capabilities/device-identity.json`），建立了基于 OS 密钥库的 Ed25519 + X25519 设备密钥派生、持久化配对审批、对象级 `device_grants`、设备撤销与只追加 `device_audit`。

当前仍有两个必须先于编码冻结的架构缺口：

1. **ProfileV1 尚未持久化**：`deviceRegistry.ts` 中 `scopeObjectExists` 对 `profile` 固定返回 `false`，`hosts` 表仍以 `updated_at` 充当单机 `configRevision`，缺少跨 Host 独立演进的 `ProfileV1` 实体、四级白名单强校验、独立 `profile_host_bindings` 以及显式 `expectedRevision` 冲突裁决。
2. **SecretBundle v1 加密信封尚未冻结**：ADR 0015 明确要求在开放任何 SecretBundle 端点前冻结 AEAD 算法、KDF、nonce 管理、AAD 绑定、签名 transcript、密钥轮换与撤销语义，且必须保证 Node 服务端（`node:crypto`）与 Rust 桌面端（`x25519-dalek` / `hkdf` / `sha2` / `aes-gcm` / `ed25519-dalek`）**逐字节互通**。

本 ADR 冻结 WP11 的全部数据模型、二进制编码格式、加密原语、HTTP 契约、Tauri Loopback IPC 边界、跨语言共享测试向量，以及 Wave 1 三路并行（`11A` / `11B` / `11C`）的零重叠文件边界。

---

## Decision

### 1. ProfileV1 实体、四级白名单与显式冲突模型

#### 1.1 独立身份与版本不变量

1. **Opaque ID**：每个 Profile 由独立 UUID 标识：
   ```text
   profileId = "profile:v1:<lowercase-uuid-v4>"
   Regex: /^profile:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
   ```
   `profileId` 绝不由 Host ID、路径、SSH target、Provider 名称或 `displayName` 派生；修改 `displayName`、重绑或删除 Host 均不改变 `profileId`。该格式同时满足 ADR 0016 的 `OBJECT_ID_PATTERN`，可直接作为 `device_grants` 的 `(scope_type='profile', scope_id=profileId)` 对象。
2. **单调修订号**：`revision` 为正整数，创建时固定为 `1`，每次被接受的内容变更严格加 `1`（`revision = currentRevision + 1`）。`createdAt` 与 `updatedAt` 仅供展示，**严禁**参与排序或冲突裁决。
3. **规范化 Canonical JSON `digest`**：
   - 仅对内容对象计算，**排除** `id`、`userId`、`revision`、`createdAt`、`updatedAt` 及 `hostBindings`，确保相同语义内容在任意修订号下产出相同 `digest`：
     ```json
     {
       "displayName": "...",
       "providerId": "codex",
       "reference": { ... },
       "schemaVersion": "profile-v1",
       "syncable": { ... },
       "unknownFields": [ ... ]
     }
     ```
   - 规范化规则：所有对象键按 UTF-16/ASCII 码点严格升序递归排列；无多余空白；省略 `undefined`；集合语义数组先去重再排序（`mcpServers` 按 `name` 升序、`secretRefs` 按 `(kind, name)` 升序、`workspacePaths` 按字符串升序、`hostAliases` 按字符串升序、`unknownFields` 按 `field` 升序）。
   - 摘要计算（域分离）：
     ```text
     digest = hex_lower(SHA-256("ai-agent-workspace/profile-v1-digest/v1\0" || utf8(canonical_profile_content_json)))
     ```

#### 1.2 四级字段严格白名单分类

所有写入 ProfileV1 的字段必须经过显式白名单分类；**默认关闭（fail closed）**：

| 分级 | 白名单字段 | 校验与持久化规则 |
| --- | --- | --- |
| `syncable` | `providerId`（`codex` \| `agy` \| `claude-code`）、`displayName`（1..120 可见字符）、`defaultModel`、`reasoningEffort`、`endpointBaseUrl`（仅允许 `https://` 或 loopback `http://127.0.0.1` / `http://localhost`，严禁 userinfo、query、fragment）、`defaultPermission`（`readonly` \| `workspace` \| `full`）、`mcpServers`（仅非秘密声明：`name`、`transport`、`command`/`url` 且不含凭据或 secret header）、`codexSshTransport`（`proxy` \| `managed-websocket`） | 可跨设备同步；明文按 `user_id` 存储在 `syncable_json`；参与 `digest` |
| `reference` | `secretRefs`（`{ kind: "keychain" \| "env" \| "file", name: string }[]`，只存引用名）、`cliExecutable`（可执行文件名/引用）、`hostAliases`（字符串数组）、`workspacePaths`（路径声明数组，目标端必须按 ADR 0009 重新验证，未验证保持 `unresolved`） | 只存引用名与声明；Hub 绝不解析、读取文件、读环境变量或查钥匙串；参与 `digest` |
| `local-only` | `authJson`、`auth_json`、`codexHomeContents`、`claudeHomeContents`、`sessions`、`rollouts`、`history`、`logs`、`shellHistory`、`ptyState`、`sshPrivateKey`、`sshPassphrase`、`localEnvValues`、`homePath`、`platform`、`caseSensitivity`、`agentId`、`agentAlias` | **严禁入库**：出现于请求任意层级直接返回 `400 profile_forbidden_field` |
| `authorization` | `apiKey`、`api_key`、`accessToken`、`access_token`、`refreshToken`、`refresh_token`、`oauthToken`、`bearerToken`、`token`、`cookie`、`cookies`、`password`、`passphrase`、`privateKey`、`private_key`、`secret`、`secrets`、`secretValue`、`seed`、`cek`、`kek`、`deviceGrant`、`deviceGrants`、`secretBundlePlaintext` | **严禁入库**：出现于请求任意层级（或键名命中敏感词正则 `/(api[_-]?key|access[_-]?token|refresh[_-]?token|private[_-]?key|passphrase|password|secret|cookie|bearer|auth[_-]?json)/i`，或 `syncable`/`reference` 字符串值命中明文凭据前缀如 `sk-`、`Bearer `、`-----BEGIN .* PRIVATE KEY-----`）直接返回 `400 profile_forbidden_field` |

**未知字段（`unknown`）策略**：
- 任何不在上述四张表中的未知字段（且未命中敏感词拦截规则）：
  - **不得**默认升级为 `syncable`，也不得静默丢弃；
  - 仅以脱敏元信息形态保留在 `unknownFields` 数组中：`{ field: string (<=80), valueType: "string"|"number"|"boolean"|"array"|"object"|"null", classification: "unknown" }`；
  - Hub 永不将未知字段原始值作为 `syncable` 下发，防止未来 CLI 版本新增的凭据字段被静默明文同步。

#### 1.3 独立 Host 绑定（删 Host 不删 Profile）

`profiles` 与 `profile_host_bindings` 解耦存储：

```sql
CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  schema_version TEXT NOT NULL DEFAULT 'profile-v1' CHECK (schema_version = 'profile-v1'),
  provider_id TEXT NOT NULL CHECK (provider_id IN ('codex', 'agy', 'claude-code')),
  display_name TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  digest TEXT NOT NULL,
  syncable_json TEXT NOT NULL,
  reference_json TEXT NOT NULL,
  unknown_fields_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_profiles_user ON profiles(user_id, created_at);

CREATE TABLE IF NOT EXISTS profile_host_bindings (
  host_id TEXT NOT NULL REFERENCES hosts(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bound_revision INTEGER NOT NULL CHECK (bound_revision >= 1),
  bound_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, profile_id)
);
CREATE INDEX IF NOT EXISTS idx_profile_host_bindings_profile
  ON profile_host_bindings(user_id, profile_id);
CREATE INDEX IF NOT EXISTS idx_profile_host_bindings_host
  ON profile_host_bindings(user_id, host_id);
```

不变量：
- `DELETE FROM hosts` 仅级联删除 `profile_host_bindings` 中对应绑定行，**绝不删除 `profiles` 行**。
- 同一个 `profile_id` 可绑定多台 Host；绑定仅记录 `(host_id, profile_id, bound_revision, bound_at)`，不共享 `loginStatus` 观察结果，不触发任何 SecretBundle 解封或写入。
- `deviceRegistry.ts` 的 `scopeObjectExists` 对 `entry.type === "profile"` 查询当前 owner 的 `profiles` 行，使 `profile:v1:<uuid>` 正式纳入 ADR 0016 的对象级 `device_grants`。

#### 1.4 显式冲突模型（严禁 Last-Writer-Wins）

`PUT /api/profiles/:id` **必须**携带正整数 `expectedRevision`（缺失或非法返回 `400 profile_expected_revision_required`），可选携带 `expectedDigest`。服务端在 `BEGIN IMMEDIATE` 事务中裁决：

1. **正常演进**：`expectedRevision === current.revision` 且（未提供 `expectedDigest` 或 `expectedDigest === current.digest`）：
   - 若 `incomingDigest === current.digest`：幂等无变化，返回 `200 { profile, unchanged: true }`，不增加 `revision`。
   - 若 `incomingDigest !== current.digest`：写入新内容，`revision = current.revision + 1`，`digest = incomingDigest`，返回 `200 { profile, unchanged: false }`。
2. **内容已收敛**：`expectedRevision !== current.revision` 且 `incomingDigest === current.digest`：
   - 内容已与服务端一致，返回 `200 { profile: current, unchanged: true, converged: true }`，不覆盖、不增加 `revision`。
3. **显式冲突**：以下任一情况均拒绝写入并返回 `409 profile_revision_conflict`：
   - `expectedRevision !== current.revision` 且 `incomingDigest !== current.digest`；
   - `expectedRevision === current.revision` 且客户端提供了 `expectedDigest !== current.digest`。

`409` 响应体固定包含服务端当前状态供用户显式选择（保留服务端 / 拉取后显式重提交）：
```json
{
  "error": "profile revision conflict: explicit resolution required",
  "code": "profile_revision_conflict",
  "conflict": {
    "profileId": "profile:v1:...",
    "expectedRevision": 1,
    "currentRevision": 2,
    "currentDigest": "<64-hex>",
    "incomingDigest": "<64-hex>",
    "resolution": "explicit_user_choice_required"
  }
}
```

---

### 2. SecretBundle v1 端到端零知识加密信封

所有二进制编码**100% 复用 ADR 0016 长度前缀大端原语**（`deviceTranscript.ts` 与 `device_types.rs`）：

```text
u8(v)              := 1-byte unsigned integer
u32BE(v)           := 4-byte unsigned big-endian integer
u64BE(v)           := 8-byte unsigned big-endian integer (0 <= v <= 9_007_199_254_740_991)
field(id, bytes)   := u8(id) || u32BE(bytes.length) || bytes
frame(domain, fs)  := utf8(domain) || u32BE(fs.length) || field_1 || ... || field_k
base64url          := RFC 4648 §5 URL-safe base64, NO '=' padding, canonical round-trip verified
hex_lower          := lowercase SHA-256 hex (64 chars)
```

Bundle ID 固定为：
```text
bundleId = "sb:v1:<lowercase-uuid-v4>"
Regex: /^sb:v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
```

#### 2.1 Payload AEAD（`AES-256-GCM`）

- **算法**：`AES-256-GCM`（detached tag 模式：密文与 16 字节认证标签分别编码传输，避免 Rust `aes-gcm` 拼接 tag 与 Node `cipher.getAuthTag()` 分离导致的偏移偏差）。
- **CEK**：每份新 Bundle 或每次 `rekey` 由发送设备 CSPRNG 生成全新 32 字节随机内容加密密钥；使用完毕立即 `zeroize`。
- **Nonce / IV**：12 字节随机值（`payloadNonce`，16 字符规范 base64url），每次加密全新生成，严禁复用。
- **Auth Tag**：16 字节（`payloadAuthTag`，22 字符规范 base64url）。
- **明文载荷**：`SecretBundlePayloadV1` UTF-8 JSON（总长度 `1..=262144` 字节，最多 64 条目）：
  ```json
  {
    "version": "secret-bundle-payload-v1",
    "entries": [
      { "name": "OPENAI_API_KEY", "kind": "api_key", "value": "..." }
    ]
  }
  ```
- **Payload AAD**（`buildSecretBundlePayloadAad`，5 个定序字段）：
  - Domain：`"ai-agent-workspace/secret-bundle-payload/v1\0"`（43 字节）
  - 字段顺序：

  | Field ID | 名称 | 编码 |
  | --- | --- | --- |
  | `1` | `bundle_id` | UTF-8 (`sb:v1:<uuid>`) |
  | `2` | `scope_type` | UTF-8 (`"profile"` \| `"provider"` \| `"host"`) |
  | `3` | `scope_id` | UTF-8 (有效对象 ID) |
  | `4` | `key_epoch` | `u64BE`（Bundle CEK 轮换纪元，`>= 1`） |
  | `5` | `revision` | `u64BE`（Bundle 修订号，`>= 1`） |

- **摘要绑定**：
  - `aad_sha256 = hex_lower(SHA-256(payload_aad_bytes))`
  - `ciphertext_sha256 = hex_lower(SHA-256(payload_nonce_12B || ciphertext_bytes || payload_auth_tag_16B))`（同时覆盖 IV、密文与 GCM 标签，防止 Hub 篡改 IV 或 tag）

#### 2.2 每设备 Wrapped Key（`X25519 + HKDF-SHA256 + AES-256-GCM`）

对每个处于 `active` 状态且持有目标 `(scopeType, scopeId)` 有效 `device_grants` 的接收设备，发送端从已验证的 `device_keys` 公钥包（`DevicePublicBundle`）取出 `x25519PublicKey`（32 字节原始公钥）与 `recipientKeyEpoch`（`device_keys.key_epoch`）：

1. **Ephemeral-Static X25519 ECDH**：
   - 为**每个 recipient 独立生成** 32 字节随机临时私钥 `ephSk`，导出 32 字节临时公钥 `ephPk`（`ephemeralPublicKey`，43 字符规范 base64url）。
   - 计算 `sharedSecret = X25519(ephSk, recipientX25519PublicKey)`（32 字节）。
   - **Contributory 检查**：若 `sharedSecret` 全为 `0x00`（Rust：`!shared.was_contributory()`；Node：`shared.every(b => b === 0)`），必须立即失败关闭。
   - **Rust 实现约束**：使用 `getrandom::fill` 生成 32 字节随机标量构造 `x25519_dalek::StaticSecret::from(*ephemeral_bytes)`（用 `Zeroizing` 包裹并在 ECDH 后立即 drop），避免 `EphemeralSecret` 引发 `rand_core 0.6` 与当前 `getrandom 0.3.4` 版本冲突，且与 RFC 7748 钳位标量乘法逐字节等价。
2. **HKDF-SHA256 派生 32 字节 KEK**：
   - `ikm` = `sharedSecret`（32 字节原始字节）
   - `salt` = `ephemeralPublicKey_raw32 || recipientX25519PublicKey_raw32`（64 字节原始字节，**顺序固定：临时公钥在前，接收设备静态公钥在后**）
   - `info`（`buildSecretBundleWrapInfo`，4 个定序字段）：
     - Domain：`"ai-agent-workspace/secret-bundle-wrap/v1\0"`（40 字节）

     | Field ID | 名称 | 编码 |
     | --- | --- | --- |
     | `1` | `bundle_id` | UTF-8 |
     | `2` | `recipient_device_id` | UTF-8 (`dev:v1:<uuid>`) |
     | `3` | `key_epoch` | `u64BE`（Bundle CEK 纪元，`>= 1`） |
     | `4` | `recipient_key_epoch` | `u64BE`（接收设备活跃 `device_keys.key_epoch`，`>= 1`） |

   - 输出长度：32 字节（`KEK`）。
3. **Wrap AEAD（`AES-256-GCM`）**：
   - Key：`KEK`（32 字节）
   - Nonce：12 字节随机值（`wrapNonce`，16 字符规范 base64url）
   - Plaintext：32 字节 `CEK`
   - **Wrap AAD**（`buildSecretBundleWrapAad`，4 个定序字段）：
     - Domain：`"ai-agent-workspace/secret-bundle-wrap-aad/v1\0"`（44 字节）
     - Field `1`: `bundle_id` (UTF-8)、Field `2`: `recipient_device_id` (UTF-8)、Field `3`: `key_epoch` (`u64BE`)、Field `4`: `recipient_key_epoch` (`u64BE`)
   - 输出：`wrappedCek`（32 字节，43 字符规范 base64url）与 `wrapAuthTag`（16 字节，22 字符规范 base64url）。
   - 算法标识常量固定为 `"X25519-HKDF-SHA256-AES-256-GCM"`。

#### 2.3 规范化 `recipients_digest`

对所有接收者按 `recipientDeviceId` 严格 ASCII 升序排列（禁止空数组、禁止重复 `recipientDeviceId`、上限 64 台设备），按以下二进制编码计算 SHA-256：

```text
recipients_input :=
  "ai-agent-workspace/secret-bundle-recipients/v1\0" ||
  u32BE(recipients.length) ||
  repeated_for_each_sorted_recipient(
    u32BE(7) ||
    field(1, utf8(recipient_device_id)) ||
    field(2, u64BE(recipient_key_epoch)) ||
    field(3, utf8("X25519-HKDF-SHA256-AES-256-GCM")) ||
    field(4, raw32(ephemeral_public_key)) ||
    field(5, raw12(wrap_nonce)) ||
    field(6, raw32(wrapped_cek)) ||
    field(7, raw16(wrap_auth_tag))
  )

recipients_digest = hex_lower(SHA-256(recipients_input))
```

#### 2.4 发送者归属签名（`secret-bundle-manifest/v1`）

复用 ADR 0016 长度前缀大端二进制框架构造 11 字段 transcript，由发送设备 **Ed25519** 私钥签名（86 字符规范 base64url）：

- Domain：`"ai-agent-workspace/secret-bundle-manifest/v1\0"`（44 字节）
- 字段顺序（`u32BE(11)` 起始）：

| Field ID | 名称 | 编码 |
| --- | --- | --- |
| `1` | `bundle_id` | UTF-8 (`sb:v1:<uuid>`) |
| `2` | `sender_device_id` | UTF-8 (`dev:v1:<uuid>`) |
| `3` | `sender_key_fingerprint` | UTF-8 (64-char lowercase hex) |
| `4` | `scope_type` | UTF-8 (`"profile"` \| `"provider"` \| `"host"`) |
| `5` | `scope_id` | UTF-8 |
| `6` | `revision` | `u64BE` (`>= 1`) |
| `7` | `ciphertext_sha256` | UTF-8 (64-char lowercase hex) |
| `8` | `aad_sha256` | UTF-8 (64-char lowercase hex) |
| `9` | `recipients_digest` | UTF-8 (64-char lowercase hex) |
| `10` | `nonce` | UTF-8 (16..128 字符，`/^[A-Za-z0-9._:-]+$/`) |
| `11` | `issued_at` | `u64BE` (epoch ms，`1..=MAX_SAFE_INTEGER`) |

- `manifest_transcript_hash = hex_lower(SHA-256(manifest_transcript_bytes))`。
- 接收设备解封前**必须**也在本地重新验证发送者的 Ed25519 签名、`aad_sha256` 与 `ciphertext_sha256`，防止被攻陷的 Hub 伪造或替换密文。

#### 2.5 设备签名拉取鉴权（`secret-bundle-fetch/v1`）

接收设备通过 `GET /api/secret-bundles/:bundleId/envelope` 拉取密文与自身专属 `wrappedKey` 时，使用独立域 transcript 签名（不依赖也不设置 `ch_session` Cookie）：

- Domain：`"ai-agent-workspace/secret-bundle-fetch/v1\0"`（41 字节）
- 字段顺序（`u32BE(6)` 起始）：

| Field ID | 名称 | 编码 |
| --- | --- | --- |
| `1` | `kind` | UTF-8 (`"secret-bundle-fetch"`) |
| `2` | `bundle_id` | UTF-8 (`sb:v1:<uuid>`) |
| `3` | `revision` | `u64BE`（`0` 表示最新修订号，或显式 `>= 1`） |
| `4` | `device_id` | UTF-8 (`dev:v1:<uuid>`) |
| `5` | `nonce` | UTF-8 (16..128 字符) |
| `6` | `issued_at` | `u64BE` (epoch ms) |

- 请求头：`x-device-id`、`x-device-signature`、`x-device-nonce`、`x-device-issued-at`；可选查询参数 `?revision=<n>`。

#### 2.6 服务端门禁、零知识不变量、轮换与脱敏审计

1. **零知识存储**：Hub SQLite 表（`secret_bundles`、`secret_bundle_revisions`、`secret_bundle_wrapped_keys`、`secret_bundle_nonces`）只保存密文、nonce、GCM tag、每设备 `wrappedKey`、manifest 元信息与签名摘要；**永不保存** CEK、KEK、明文秘密或设备私钥。
2. **上传/Rekey 门禁**（全部 fail closed，任一不满足整体拒绝）：
   - 严格 JSON 键白名单校验，任何疑似明文密钥字段（`plaintext`、`secret`、`secrets`、`apiKey`、`token`、`password`、`passphrase`、`privateKey`、`seed`、`cek`、`kek`、`authJson`、`cookie` 等）立即返回 `400 secret_bundle_plaintext_rejected`；
   - 发送设备存在、`devices.status === 'active'`，存在活跃 `device_keys`（`revoked_at IS NULL`）且 `key_fingerprint` 匹配；
   - 服务端使用 `device_keys.public_key` 解析出的 `ed25519PublicKey` 验签 `secret-bundle-manifest/v1`；
   - `issuedAt` 与服务端时钟偏差不超过 ±10 分钟（`600_000 ms`）；
   - `(nonce, transcript_hash)` 在持久化 24 小时重放窗口内唯一（`secret_bundle_nonces`，重复返回 `409 secret_bundle_replay`）；
   - 目标 `(scopeType, scopeId)` 真实存在且属于发送设备的 `user_id`；
   - 发送设备持有该 `(scopeType, scopeId)` 有效 `device_grants`（`revoked_at IS NULL`）；
   - `recipients` 非空（1..64）、无重复 `recipientDeviceId`，且**每一个** recipient 设备：属于同一 `user_id`、`status === 'active'`、存在活跃 `device_keys` 且 `key_epoch === recipient.recipientKeyEpoch`、持有匹配 `(scopeType, scopeId)` 的有效 `device_grants`（任一不满足返回 `403` / `409`）；
   - 服务端重新计算 `aad_sha256`、`ciphertext_sha256`、`recipients_digest` 并与签名 transcript 绑定一致。
3. **单设备专属下发（Envelope 隔离）**：
   - `GET /api/secret-bundles/:bundleId/envelope` 验签 `secret-bundle-fetch/v1` + 校验时钟偏差与 24h 重放 + 校验请求设备 `active` + 校验目标 `(scopeType, scopeId)` 有效 `device_grants` + 校验该设备位于目标 revision 的接收者集合内；
   - 响应体**仅包含该请求设备自己的单条 `wrappedKey`**，绝不返回同组其他设备的 `wrappedKey`；
   - 浏览器 owner 会话的 `GET /api/secret-bundles` 与 `GET /api/secret-bundles/:bundleId` 仅返回脱敏元信息（不含 `ciphertext`、`wrappedKey`、签名原文）。
4. **撤销与密钥轮换（Rekey）**：
   - 调用 `POST /api/auth/devices/:id/revoke` 后，Hub 立即拒绝被撤销设备的 `envelope` 拉取（`403 device_revoked`）、拒绝其作为发送者上传（`403 device_revoked`）、拒绝任何将其列入 `recipients` 的新建或 `rekey` 请求（`403 recipient_device_revoked`）；
   - **UI 显式声明（强制）**：撤销界面必须明示“撤销设备仅立即阻断新 wrapped key 发放与后续拉取，无法擦除该设备已下载的密文或本地已解密副本；请轮换上游凭据并对剩余活跃设备执行 Rekey”；
   - **显式 Rekey**（`POST /api/secret-bundles/:bundleId/rekey`）：必须携带 `expectedRevision`（失配返回 `409 secret_bundle_revision_conflict`），创建 `revision = currentRevision + 1`、`keyEpoch = currentKeyEpoch + 1`，使用新随机 CEK 仅对当前活跃且持有效 grant 的设备（按各自当前活跃 `device_keys.key_epoch`）重新封装。
5. **脱敏审计（只追加）**：
   - 扩展 `device_audit` 表 `CHECK` 约束（在 `ensureSecretBundleSchema` 事务中无损迁移旧库并保留所有既有行）：
     - `action IN ('approve', 'deny', 'revoke', 'secret_bundle_create', 'secret_bundle_fetch', 'secret_bundle_rekey', 'secret_bundle_rejected')`
     - `result IN ('approved', 'denied', 'revoked', 'created', 'fetched', 'rekeyed', 'rejected')`
   - 每次创建、拉取、Rekey 及被拒绝的越权/撤销尝试均追加 `device_audit`，记录 `actor_user_id`、`device_id`、`request_id`（存 `bundleId` 或 `bundleId@rev`）、`action`、`scope_json`、`result`、`at`；**绝不记录**明文、密文、`wrappedKey`、nonce 或 signature 原文。

---

### 3. 显式导入/授权策略与 Tauri Loopback IPC

1. **默认关闭自动同步**：
   - 应用启动、登录、Host 连接或切换 Profile 时**严禁**自动上传 Profile、自动拉取/解封 SecretBundle 或自动写入本地 CLI 配置文件。
   - `loginStatus` 与 provider probe 仍是带 `observedAt`/`expiresAt` 的只读观察值，永不触发 SecretBundle 解封或权限提升。
2. **专用 Loopback Capability 与双层 Origin 校验**：
   - 所有 SecretBundle 桌面端命令仅注册在 `src-tauri/permissions/device-identity.toml`（由 `src-tauri/capabilities/device-identity.json` 引用，锁定 `"local": false` 且 `"remote": { "urls": ["http://127.0.0.1:8060/*"] }`）。
   - **严禁**加入 `default.json` 或 `gateway-remote.json`；严禁允许 `http://localhost:5173/*`、`https://*` 或通配域名。
   - Rust 命令入口必须调用 `loopback_origin_allowed(&window.url()?)` 进行二次 origin 校验；非精确 `http://127.0.0.1:8060` 一律返回 `ipc_origin_rejected`。
   - 仅当本地 OS 密钥库已初始化既有 `DeviceIdentity` 时允许执行（使用 `load()` 而非 `load_or_create()`，未初始化返回 `device_identity_uninitialized`，密钥库不可用返回 `keystore_unavailable`）。
3. **OS 原生确认框与最小暴露面**：
   - 新增两条 Tauri 命令（私钥与签名字节永不离开 Rust 进程）：
     - `secret_bundle_seal_upload`：弹出 OS 原生确认框（Windows `MessageBoxW` + `MB_DEFBUTTON2` 默认取消，非支持平台 fail closed 返回 `native_confirm_unavailable`），展示请求 origin、动作（Create / Rekey）、`(scopeType, scopeId)`、目标接收设备 ID 与指纹摘要、以及**仅键名列表（绝不显示秘密值）**；用户确认后在 Rust 内完成加密、签名并直连 `http://127.0.0.1:8060`（`no_proxy` + `redirect::Policy::none()`）提交，返回脱敏元数据（`bundleId`、`revision`、`keyEpoch`、`recipientCount`、`manifestTranscriptHash`）。
     - `secret_bundle_fetch_unseal`：弹出 OS 原生确认框（默认取消），展示请求 origin、`bundleId`、`revision`、`(scopeType, scopeId)` 与发送者指纹；用户确认后在 Rust 内签名请求 `/envelope`、验签发送者 Ed25519 manifest、ECDH+HKDF 解封 CEK、AES-GCM 解密 payload 并立即 `zeroize` 所有密钥材料；支持 `keysOnly: true`（仅返回键名与长度供检查），仅在显式授权的 loopback 桌面视图下返回解封条目，绝不写入浏览器 `localStorage`、Hub 数据库、日志或 Markdown。

---

### 4. 跨语言共享 Golden Test Vector（Node `node:crypto` ↔ Rust 逐字节对齐）

`11B`（Node）与 `11C`（Rust）必须在各自单元测试中内嵌以下完全一致的确定性向量并断言逐字节相等：

#### 4.1 ProfileV1 Canonical Digest 向量

- 输入：
  - `schemaVersion`: `"profile-v1"`
  - `providerId`: `"codex"`
  - `displayName`: `"Codex Default"`
  - `syncable`: `{ "defaultModel": "gpt-5.4", "defaultPermission": "workspace", "reasoningEffort": "medium" }`
  - `reference`: `{ "cliExecutable": "codex", "secretRefs": [{ "kind": "env", "name": "OPENAI_API_KEY" }], "workspacePaths": ["/workspace/app"] }`
  - `unknownFields`: `[{ "classification": "unknown", "field": "futureToggle", "valueType": "boolean" }]`
- 规范化 JSON（UTF-8）：
  ```text
  {"displayName":"Codex Default","providerId":"codex","reference":{"cliExecutable":"codex","secretRefs":[{"kind":"env","name":"OPENAI_API_KEY"}],"workspacePaths":["/workspace/app"]},"schemaVersion":"profile-v1","syncable":{"defaultModel":"gpt-5.4","defaultPermission":"workspace","reasoningEffort":"medium"},"unknownFields":[{"classification":"unknown","field":"futureToggle","valueType":"boolean"}]}
  ```
- 期望 `digest`：
  ```text
  ddb231e06a9774c036f006619cefaa01f1ff966b40cc8cb8d0ef21f71c02e771
  ```

#### 4.2 SecretBundle v1 端到端加密与签名向量

- **确定性输入**：
  - Sender seed = `[0x42; 32]`，`deviceId = "dev:v1:123e4567-e89b-42d3-a456-426614174000"`，`keyEpoch = 1`，`createdAt = 1700000000000`
    - `ed25519PublicKey`: `"P9vAeH--fbyCHzVHWi8e-R4UKqWx8VQnhrx_LS4T13Y"`
    - `x25519PublicKey`: `"zKviKj1ogZN7nFOH5l2ct98yTGIcVfjRoDb8xmNRNjo"`
    - `keyFingerprint`: `"f9662a93f2ce95b1b3489d4a52900a7ffa928bc9fb2ae57a5284e105dd3af602"`
  - Recipient seed = `[0x53; 32]`，`deviceId = "dev:v1:223e4567-e89b-42d3-a456-426614174001"`，`keyEpoch = 1`，`createdAt = 1700000000000`
    - `ed25519PublicKey`: `"I9K2UwB7BwtaFduMjdmPU1JxP0oIE64ninzSAaOxcFo"`
    - `x25519PublicKey`: `"y4xvBDGcX-Tgcfd3-106_5OIHx-KLSusCVFZ-L75Sn0"`
    - `keyFingerprint`: `"40214f548ea628c6282c6f34b5f8590c6e81e91dfa38eab0c98560166242c3cd"`
  - `bundleId`: `"sb:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"`
  - `scopeType`: `"profile"`，`scopeId`: `"profile:v1:11111111-2222-4333-8444-555555555555"`
  - `keyEpoch = 1`，`revision = 1`
  - `cek = [0x7a; 32]`，`payloadNonce = [0x31; 12]` (`"MTExMTExMTExMTEx"`)
  - `ephemeralPrivateScalar = [0x99; 32]`，`wrapNonce = [0x44; 12]` (`"RERERERERERERERE"`)
  - `plaintextJson`: `{"version":"secret-bundle-payload-v1","entries":[{"name":"OPENAI_API_KEY","kind":"api_key","value":"sk-test-vector-only-0000"}]}`
  - `manifestNonce = "nonce-sb-vector-0001"`，`issuedAt = 1700000001000`
  - `fetchNonce = "nonce-sb-fetch-0001"`，`fetchIssuedAt = 1700000002000`，`fetchRevision = 0`
- **期望输出（逐字节一致）**：
  - `ephemeralPublicKey`: `"uhk4Ns_x9OhmwTlxXTBkCNJqdvdtY4o5r8EAEITSVBE"`
  - `sharedSecret` (hex): `"459f1a6ef334adc068c18344602e57d5a2e57b747d96f149448c807888dfd945"`
  - `kek` (hex): `"eaaad349f409a595672b761a577d668af447bda7f2b024084303636a9b5a24d0"`
  - `payloadAad.len`: `185`，`aadSha256`: `"b69bae766d72a237e0b74f3e704919baa0469d042e34acee77477e8bdacc19a5"`
  - `ciphertext` (base64url): `"zAL7aQG6zrP6ZC63A6lngzYFOa3-CHMTqBNe0e35HevK3TgpZn7xJxeUsve2KHQkCARFVnqK1pj6SjyHU_LWNrf9RnbBoSNX2KS2OGJtsJKvAdL7nMk4XJSOOY_oodGK8dLdShdCdBduyr1MVSqiZIzSrGifblNOojN_UbEwfHk"`
  - `payloadAuthTag` (base64url): `"1-1Vd4lGt3PYB_QmPCjS_w"`
  - `ciphertextSha256`: `"33703e3e3a2603b0af552f7f68d77e1253aacda90ce0e672b13de92e35c605b0"`
  - `wrappedCek` (base64url): `"5hHNdpgmdP8iB9ZfpGx5392h0nnUTUJi3cA2ZBSu374"`
  - `wrapAuthTag` (base64url): `"j7lxi8mtQmG-zpPEwoFKjA"`
  - `recipientsDigest`: `"bb5d7d270f63a88a9ab23341f469497616164b4c2d7ed2c69f177c962a39980c"`
  - `manifestTranscript.len`: `535`，`manifestTranscriptHash`: `"56bc61ba2c889378b093dd20e8f3b0a4c145b0d7c558dbf0d1f50018be5dc1f0"`
  - `manifestSignature`: `"1qa9GRvAkQGqZes1n709qPmitBEtk8rBsalFFR6jFr1PgUELLEFNTroWkK-o3VO0Z3K5yy5-TH2zVj2FFTidAA"`
  - `fetchTranscript.len`: `215`，`fetchTranscriptHash`: `"fac6831d7d59c3b27c8680f625d4165b93d1874e02f1924a2964efcc488fccdf"`
  - `fetchSignature`: `"LGPylEak5IPswYVsNguyJqMszy_I5r1L0jC45WkQfoaK1yLvrrQQJsfQJ-A2rXCveqPw1PH0sSis2sHQLthtDg"`

---

### 5. HTTP 端点契约汇总

| 路径 | 方法 | 鉴权边界 | 语义 |
| --- | --- | --- | --- |
| `/api/profiles` | `GET` | `requireUser` | 列出当前用户的 `ProfileV1` 与绑定摘要 |
| `/api/profiles` | `POST` | `requireUser` + `csrfProtection` | 创建 `ProfileV1`（`revision=1`，四级白名单校验） |
| `/api/profiles/:id` | `GET` | `requireUser` | 查询单个 `ProfileV1` 与绑定列表 |
| `/api/profiles/:id` | `PUT` | `requireUser` + `csrfProtection` | 更新 `ProfileV1`（必须带 `expectedRevision`，失配返回 `409 profile_revision_conflict`） |
| `/api/profiles/:id` | `DELETE` | `requireUser` + `csrfProtection` | 删除 `ProfileV1`（级联删除其 `profile_host_bindings`） |
| `/api/profiles/:id/bindings` | `POST` | `requireUser` + `csrfProtection` | 绑定 Profile 到当前用户拥有的 Host（记录 `bound_revision`、`bound_at`） |
| `/api/profiles/:id/bindings/:hostId` | `DELETE` | `requireUser` + `csrfProtection` | 解绑指定 Host（不删除 Profile 或 Host） |
| `/api/secret-bundles` | `GET` | `requireUser` | 列出 owner 拥有的 SecretBundle 元信息（无密文、无 wrappedKey、无签名） |
| `/api/secret-bundles/:bundleId` | `GET` | `requireUser` | 查询单个 SecretBundle 元信息与当前接收设备列表（无密文、无 wrappedKey） |
| `/api/secret-bundles` | `POST` | Device Ed25519 (`secret-bundle-manifest/v1`) | 创建 `revision=1, keyEpoch=1` 密文信封（零知识校验 + 全部 grant 门禁） |
| `/api/secret-bundles/:bundleId/rekey` | `POST` | Device Ed25519 (`secret-bundle-manifest/v1`) | 轮换 CEK，要求 `expectedRevision`，创建 `revision+1, keyEpoch+1` |
| `/api/secret-bundles/:bundleId/envelope` | `GET` | Device Ed25519 (`secret-bundle-fetch/v1` headers) | 返回密文、AEAD 参数、manifest 与**仅限请求设备自身**的 `wrappedKey` |

所有端点均设置 `Cache-Control: no-store`。设备签名端点不设置、不修改、不依赖 `ch_session` Cookie。

---

## Threat Model

| 威胁面 | 攻击场景 | 本 ADR 控制措施 |
| --- | --- | --- |
| Hub 数据库泄露 | 攻击者窃取 SQLite 全库 | ProfileV1 严拒 `local-only`/`authorization` 字段；SecretBundle 仅存密文与每设备 X25519 wrapped CEK，Hub 无任何解密密钥 |
| 恶意或被攻陷 Hub 篡改 | Hub 替换密文、跨 scope 重放密文、替换 wrappedKey | Payload AAD 绑定 `(bundleId, scopeType, scopeId, keyEpoch, revision)`；Wrap HKDF salt 绑定 `(ephPk, recipientPk)`，info/AAD 绑定 `(bundleId, recipientDeviceId, keyEpoch, recipientKeyEpoch)`；发送者 Ed25519 签名覆盖 `ciphertext_sha256`、`aad_sha256` 与 `recipients_digest`，接收端解封前必须验签 |
| 跨设备越权 / 撤销后访问 | 已撤销或无 grant 设备尝试拉取或被包含在 rekey 中 | Hub 强校验 `devices.status='active'` + `device_grants.revoked_at IS NULL` + 活跃 `key_epoch`；`/envelope` 仅返回请求设备自己的 `wrappedKey`；撤销后立即可拒绝并要求 UI 声明本地副本风险 |
| 重放与时钟偏移 | 截获已签名 upload / fetch 请求重放 | 24h 持久化 SQLite `secret_bundle_nonces` 唯一性（`nonce` 与 `transcript_hash`）+ ±10m 服务端权威时钟窗口 |
| 跨源网页滥用 Tauri IPC | 远程 HTTPS 页或 Vite dev 页尝试调用封包/解封命令 | `device-identity.json` 锁定 `http://127.0.0.1:8060/*` + Rust 二次 `loopback_origin_allowed` 检查 + OS 原生默认取消确认框 |
| 并发覆盖（LWW） | 两台设备同时编辑 Profile 或同时 Rekey | 强制 `expectedRevision`，冲突返回 `409` 并附服务端当前 revision/digest 供显式裁决 |

---

## Rejected Alternatives

- **服务端托管主密钥（KMS / SQLite 加密列）解密 SecretBundle**：违背 ADR 0015 零知识要求，Hub 泄露即全量凭据泄露。
- **复用单个静态 X25519 共享密钥而无每 recipient 临时密钥**：缺失前向隔离，且无法阻止多设备间密钥材料关联。
- **将 JSON 序列化结果直接用于 AAD / HKDF info / 签名 transcript**：跨语言 JSON 键序、空格或转义差异会破坏 Node ↔ Rust 互通性，改为严格延续 ADR 0016 长度前缀大端二进制帧。
- **允许未知 Profile 字段默认归类为 `syncable`**：CLI 升级引入新凭据字段时会导致静默明文上传；改为仅保留 `unknown` 元信息。
- **使用 `updatedAt` 时间戳自动合并 Profile 或 Rekey**：时钟偏移会导致静默数据丢失，改为显式 `expectedRevision` + `409` 冲突裁决。

---

## Consequences and Risks

- 每次封包与解封都需要一次 OS 原生确认交互且默认关闭自动同步，交互成本高于透明同步，但杜绝了静默外泄与恶意网页触发。
- Windows DPAPI / macOS Keychain / Linux libsecret 同用户进程隔离边界与 ADR 0016 相同；若用户操作系统账号本身被攻陷，本设计提供归属与审计而非对抗同用户恶意软件的隔离。
- 撤销设备无法抹除已下载的本地密文或已解密凭据；运维与 UI 必须引导用户先轮换上游 API Key / OAuth token，再对剩余活跃设备执行 `rekey`。
- `device_audit` CHECK 约束需在旧 SQLite 数据目录启动时做一次性事务表重建以容纳 SecretBundle 审计事件，重建过程必须完整保留所有既有审计记录。

---

## Required Verification & Wave 1 Zero-Overlap Boundaries

### Wave 1 三路并行文件边界（零实现重叠）

1. **`11A`（`wp11-profiles`）**
   - 新增：`server/src/profileContract.ts`、`server/src/db/profiles.ts`（自初始化 `profiles` & `profile_host_bindings` 表）、`server/src/profileStore.ts`、`server/src/routes/profiles.ts`、`server/test/profile-contract.test.ts`、`server/test/profile-store.test.ts`
   - 修改：`server/src/deviceRegistry.ts`（接入 `profile` 对象存在性检查 + 扩展 `DeviceAuditAction`/`DeviceAuditResult` 联合类型）、`server/src/index.ts`（挂载 `/api/profiles`）
   - 验收：UUID 独立性、四级白名单与 `400 profile_forbidden_field`、未知字段保留 `unknown`、删 Host 不删 Profile、`expectedRevision` 冲突 `409`、ProfileV1 Golden Digest 向量一致。
2. **`11B`（`wp11-secretbundle-server`）**
   - 新增：`server/src/secretBundleCrypto.ts`、`server/src/db/secretBundles.ts`（自初始化 `secret_bundles` / `secret_bundle_revisions` / `secret_bundle_wrapped_keys` / `secret_bundle_nonces` + 无损收敛 `device_audit` CHECK 约束）、`server/src/secretBundleService.ts`、`server/src/routes/secretBundles.ts`、`server/test/secret-bundle-crypto.test.ts`、`server/test/secret-bundle-service.test.ts`
   - 修改：`server/src/index.ts`（仅在合入 `11A` 后追加 2 行挂载 `/api/secret-bundles`；不碰 `db/schema.ts`、`db.ts`、`deviceRegistry.ts`、`deviceTranscript.ts`）
   - 验收：ADR 0024 Golden Test Vector 逐字节通过、1-bit 篡改全拒绝、未授权/已撤销发送者与接收者全拒绝、明文键拦截 `400`、跨设备 `wrappedKey` 严格隔离、24h 重放 `409`、Rekey 排除撤销设备与冲突 `409`、审计全脱敏。
3. **`11C`（`wp11-rust-crypto`）**
   - 新增：`src-tauri/src/secret_bundle_crypto.rs`、`src-tauri/src/secret_bundle_ipc.rs`
   - 修改：`src-tauri/Cargo.toml`（新增 `aes-gcm = { version = "0.10.3", features = ["zeroize"] }`）、`src-tauri/src/device_identity.rs`（新增 `pub(crate) fn x25519_shared_secret` 且不外泄 `StaticSecret`）、`src-tauri/src/lib.rs`（注册两条命令）、`src-tauri/permissions/device-identity.toml`（放行 `secret_bundle_seal_upload` 与 `secret_bundle_fetch_unseal`）
   - 验收：Rust `cargo test` 对 ADR 0024 Golden Test Vector 逐字节通过（与 Node `11B` 100% 互通）、非 loopback origin 返回 `ipc_origin_rejected`、原生确认取消零副作用且确认框文本不含秘密值、未初始化/密钥库不可用 fail closed。

### 合入顺序

`11A` → `11B`（合入后在 `server/src/index.ts` 挂载 `/api/secret-bundles`）→ `11C`（与 `11A`/`11B` 文件完全正交，可并行合入），三路全部落盘后执行 Node ↔ Rust 跨语言端到端联调验收。

### Runtime Profile extension (#354/#355)

`syncable` additionally accepts two explicitly typed fields: `defaultMode`
(`default | plan | accept-edits | auto`, mapped only where the target Provider
descriptor supports it) and `systemPrompt` (non-empty, at most 8,000 visible
characters; currently projected only into a Codex `developerInstructions`
field). Both participate in the canonical digest because omission would let two
semantically different Profiles share a digest. Unsupported Provider fields
remain visible in the capability descriptor and fail closed on apply; they are
never silently dropped.

Native config writing is a separate, explicit Host operation. It reuses the
Profile revision/digest for audit metadata but does not treat a Profile digest
as a native file digest. Native adapters use fixed file names under the Host CLI
home, a distinct `ai-agent-workspace/cli-native-config/v1\0` digest domain,
1 MiB bounds, symlink rejection, atomic rename, at most five local backups and
post-write re-read validation. No native config body or secret is stored in
`profiles`, responses, logs or `device_audit`.
