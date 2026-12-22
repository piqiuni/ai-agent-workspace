# Sovrel 公共 Relay 部署与运行手册

本文是 Issue #416 的公共 Relay（账户、多租户隔离、短时路由凭证、限流背压、
审计、监控与灾难恢复）的部署和运行契约。它描述仓库中可复用的部署资产，
**不是生产上线证明，也不代表当前工作区已经托管了任何公共实例**。真实 DNS、
TLS 证书、防火墙、密钥托管、告警接收、备份介质和公网容量均需由部署方完成；
本文明确标注的实机项仍属于**未实机验证**边界。

## 1. 范围与信任边界

公共 Relay 与自托管 Relay 共用不透明帧数据面。它只处理以下信息：

- 随机、不可猜测的 `routeId` 与 Gateway/手机的外层连接；
- TLS/WSS 连接、帧长度、数量、时间、连接时长和经过 HMAC 的访问元数据；
- 账户、设备、路由、短时 join 凭证摘要、推送凭证密文和追加式运营审计；
- 外框大小、队列、连接数、速率与心跳等容量控制。

Relay **不解析、不保存、不重放**应用层载荷，不是通用 HTTP/模型/SSH 代理，
也不提供离线消息队列。业务正文只受 Gateway 与手机之间的端到端加密保护；
Relay 只能看到连接和路由元数据，因此这些元数据仍按敏感数据处理。

| 参与方 | 可以做什么 | 不能做什么 |
| --- | --- | --- |
| Windows Gateway | 持有业务权限、验证设备与能力、执行领域操作、生成审计 | 不信任 Relay 的账户名、IP 或连接声明作为授权依据 |
| 手机设备 | 持有设备密钥、按 grant 发起受限操作 | 不直接读取模型、SSH 或 Provider 密钥 |
| 公共 Relay 数据面 | 在外层认证后按 route 转发不透明帧，限制容量 | 不能解密正文、不能替 Gateway 授权、不能保存业务历史 |
| 公共 Relay 控制面 | 管理账户、设备、路由、凭证、配额、保留策略和审计 | 不能调用 Gateway 业务 API，不能下发推送 |
| 推送提供方 | 未来只投递不含业务内容的通用通知 | 当前公共 v1 **没有** APNs/FCM 适配器，Relay 不下发推送 |

**外层与内层分离**：公网入口必须使用有效 TLS 1.2+ 的 WSS；回环明文只允许
`127.0.0.1`/`::1` 上的显式反代跳转。外层 join 凭证只证明连接可以占用某个
route；Gateway 仍必须在 E2EE 握手后重新检查设备身份、key epoch、grant 与撤销
状态。Relay 不把“外层连接成功”当作业务授权。

## 2. 部署资产与目录

`deploy/relay/public/` 提供：

| 文件 | 用途 |
| --- | --- |
| `Dockerfile` / `Dockerfile.dockerignore` | 多阶段构建、非 root、只读运行时镜像 |
| `compose.yaml` | 最小权限 Compose、只读根、持久状态卷、健康检查与停止宽限 |
| `config.example.json` | 与 `relay/src/ops/publicConfig.ts` 对应的占位配置 |
| `public.env.example` / `tls.env.example` | 主机路径、端口、TLS 路径占位；不含真实秘密 |
| `Caddyfile.example` / `nginx.conf.example` | 仅暴露 `/relay/v1` 和本机健康检查的 TLS 反代 |
| `sovrel-relay-public.service.example` | systemd 沙箱服务模板 |
| `prometheus.yml.example` / `sovrel-relay-public.rules.yml` | 控制面抓取与公共指标告警 |
| `tests/deploy-contract.test.mjs` | 配置、路径、权限、无秘密与行文边界契约测试 |

生产入口约定为：

```text
relay/src/ops/publicMain.ts   -> node dist/src/ops/publicMain.js
relay/src/ops/publicAdmin.ts  -> node dist/src/ops/publicAdmin.js
```

运行环境变量是 `RELAY_PUBLIC_CONFIG_FILE`，指向严格 JSON 配置文件。配置加载器
拒绝未知字段、BOM、符号链接、非绝对路径、监听冲突、明文公网监听和越界策略；
默认/硬上限由 `publicConfig.ts` 与 `control/types.ts` 决定。

## 3. 配置、文件权限与状态

示例 `config.example.json` 使用 Compose 的**直接 TLS** 模式：

- 数据面：`0.0.0.0:8787`，TLS 证书/私钥挂载到 `/run/secrets/sovrel-relay-public/tls/`；
- 控制面：容器内 `0.0.0.0:8788`，Compose 只发布到宿主机 `127.0.0.1:8788`；
- `security.opsAdminTokenSha256` 只保存带域分离的 SHA-256 摘要，示例使用不可用占位符；
- `security.metadataHmacKeyFile` 与 `security.pushEncryptionKeyFile` 是 32 字节密钥文件；
- 状态文件固定为 `/var/lib/sovrel-relay-public/state.json`（卷内可写）；
- `push.mode` 为 `management-only`，因此必须配置 `pushEncryptionKeyFile`；
- 示例值同时给出完整 `limits`、`policy`、`retention`、`maintenance`，生产可按容量评审调整；
  其中示例保留期为 7 天审计/tombstone、24 小时访问元数据，显式字段均落在
  `publicConfig.ts` 的校验上限内；省略 `retention` 会继承库内置默认值。

推荐的宿主机目录（在仓库和镜像构建上下文之外）：

```text
/etc/sovrel-relay-public/
  public.env
  config/relay.public.json
  tls/fullchain.pem
  tls/privkey.pem
/run/secrets/sovrel-relay-public/keys/
  metadata-hmac.key
  push-encryption.key
/var/lib/sovrel-relay-public/
  state.json
```

权限基线：

| 对象 | Compose（容器 UID/GID 1000） | systemd |
| --- | --- | --- |
| `config/relay.public.json` | `0640 root:1000` 或 `0440 1000:1000` | `0640 root:relay-public` |
| TLS 证书 | `0644 root:1000` | `0644 root:relay-public` |
| TLS 私钥 | `0440 root:1000` | `0440 root:relay-public` |
| 两份 32 字节密钥 | `0440 root:1000` | `0440 root:relay-public` |
| 状态目录 | `0700 1000:1000`，**仅此项可写** | `StateDirectory` 自动设为 `0700` |

不要把 `relay.public.json`、私钥、密钥文件、环境文件或状态备份提交进 Git；
配置文件只保存凭据摘要和密文，不保存 join token 明文。状态文件中的账户元数据
和推送密文仍属敏感数据，生产主机应使用磁盘/卷加密和独立备份访问控制。

`validate` 通过后可使用管理 CLI：

```bash
node dist/src/ops/publicAdmin.js validate --config /etc/sovrel-relay-public/config/relay.public.json
```

若使用 systemd + Caddy/nginx，配置中数据面改为回环：

```json
"dataPlane": {
  "host": "127.0.0.1",
  "port": 8787,
  "tls": null,
  "allowInsecureLoopback": true
},
"clientAddress": {
  "mode": "trusted-loopback-proxy",
  "header": "x-forwarded-for"
}
```

同时把 `controlPlane` 绑定到 `127.0.0.1:8788`（优先保留 TLS）。配置文件解析器
会拒绝把 `allowInsecureLoopback` 模式监听到非回环地址。Caddy/nginx 示例只转发
`/relay/v1`，不转发 `/metrics`、`/ops/v1` 或 `/control/v1`，并覆盖为单一
`X-Forwarded-For: $remote_addr`。只有显式启用 `trusted-loopback-proxy`、数据面
监听回环地址且实际对端也是回环代理时，Relay 才读取该单一 IP；直连模式会忽略转发
头，非回环对端和多值/非法头也不会被信任。经 Cloudflare Tunnel 时改为
`"header": "cf-connecting-ip"`，并确保公网只能经过该隧道进入回环数据面。

## 4. 账户、设备、路由与短时凭证

### 4.1 账户与配额

- `POST /ops/v1/accounts` 创建账户，返回 `accountId` 和只显示一次的 `adminToken`；
- 账户状态为 `active`、`suspended`、`revoked`；
- `suspend` 以 `4012/account_suspended` 关闭现有数据 peer 并立即拒绝新控制/数据连接，
  但保留 route/设备记录且不撤销凭证；`resume` 恢复 active 账户后可重新加入；
  `revoke` 会持久撤销资源且不可恢复；
- 默认账户配额：50 设备、100 route、每设备 25 route、每窗口 300 次 join、
  300 次控制请求、60 次凭证签发；全部可按账户覆盖；
- 默认策略：窗口 60 秒、IP join 120 次、IP 控制请求 240 次、控制面在途请求 128、
  最大账户 10,000、速率限制键 20,000。

账户管理令牌和连接凭证都必须放在系统安全存储或秘密管理器中，不得写入日志、
URL query、Issue、聊天或普通环境文件。`/ops/v1/accounts/{accountId}/token/rotate`
会生成新的账户管理令牌并使旧令牌立即失效；旧值不得与新值长期并存。

### 4.2 设备与 key epoch

- Gateway ID 格式为 `gw:v1:<uuid-v4>`，手机 ID 格式为 `dev:v1:<uuid-v4>`；
- 设备由所属账户创建，状态为 `active` 或 `revoked`；
- `POST /control/v1/devices/{deviceId}/key-epoch` 只接受严格递增的 `keyEpoch`；
- 提升 key epoch 会撤销该设备尚未使用的 active 凭证与推送凭证，并在持久化成功后
  以 `4012/device_key_rotated` 关闭该设备全部受影响 route 的两端及鉴权中 peer；
- 跨账户引用设备一律返回 `not_found`，不泄露其他租户是否存在该 ID。

### 4.3 路由与租户隔离

route 必须同时绑定同一账户内一个 active Gateway 设备和一个 active 手机设备，
可设置 `expiresAt`（Unix epoch 毫秒）与标签；ID 由随机 18 字节生成或由调用方
提供符合协议的随机 ID。route 被撤销或过期后，新 join 一律拒绝。

租户隔离在对象归属检查、凭证摘要匹配、推送 token 绑定和审计查询四处同时执行：

- 账户令牌只能访问自己的 `/control/v1/**` 资源；
- 账户 A 不能引用 B 的设备、route、credential、push credential 或审计；
- route 与 role 绑定唯一设备，不能把网关 token 当作手机 token；
- 跨租户重复推送 token 返回 `409 token_already_bound`；
- 跨租户探测应返回 `404 not_found`，且不产生业务副作用。

### 4.4 短时、单次 join 凭证

`POST /control/v1/routes/{routeId}/credentials` 与 `.../credentials/rotate` 为
`gateway` 或 `mobile` 签发高熵 `rjc_` 令牌。服务器只保存带域分离的 SHA-256 摘要；
明文只在签发响应中出现一次，必须经既有安全配对渠道交给对应一端。

- 默认 TTL 为 120,000 ms，最大 TTL 为 300,000 ms，不可长期复用；
- 每个 route/role 最多 4 个 active 凭证，保留 64 条记录上限；
- 成功 join 后在持久状态写入 `usedAt`，同一凭证再次使用返回 `credential_reused`；
- 过期、撤销、rotation、route/device/account 撤销均失败关闭；
- 凭证传在 WSS `/relay/v1` 的二进制 join 帧里，**禁止**放在 URL query、Cookie
  或访问日志中；
- `single-use` 是公共凭证的生命周期契约，Relay 重启后仍从状态保留已用事实。

`rotate` 会撤销该 route/role 尚未使用的旧 active 凭证；已消耗凭证本就不能再用。
设备失窃时应撤销设备、route、未用凭证和推送凭证；Gateway 侧还要同步撤销移动
grant、SSH key（如有）与推送 token。控制面的撤销动作必须由运行时关闭该对象
对应的已建立数据连接；仅拒绝新连接不满足失窃演练验收。受影响 route 的两端和
正在鉴权的 join 以应用关闭码 `4012` 断开，原因分别为 `account_revoked`、
`account_suspended`、`device_key_rotated`、`device_revoked` 或 `route_revoked`；
对不响应 close 握手的对端在 1 秒内强制终止。

## 5. HTTP 与 WSS API

### 5.1 监听与认证

| 监听 | 默认端口 | 认证 | 公开范围 |
| --- | --- | --- | --- |
| 数据面 WSS | 8787 | 二进制 join 帧内的短时凭证 | 只公网暴露 `/relay/v1`（TLS 1.2+） |
| 控制面 HTTPS | 8788 | ops/account Bearer 令牌 | 仅回环、VPN 或受控管理网 |

数据面同端口仍实现 `/healthz` 与 `/readyz`，响应只含存活/就绪布尔状态；反代示例
只允许本机访问它们，直连 TLS 模式应另用外层防火墙或边缘代理限制，绝不能把
健康检查当作管理面。

`/healthz` 和 `/readyz` 都返回 JSON；`GET /metrics` 返回 Prometheus 文本，必须
带 ops Bearer；`GET /ops/v1/metrics` 返回受认证的 JSON 快照。所有控制面请求都
有 10 秒总超时、5 秒头部超时和 5 秒 keep-alive 超时。

### 5.2 运维接口

以下接口都要求 `Authorization: Bearer <ops-admin-token>`；未认证响应为 `401`
并计入运营审计（不记录明文令牌）：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/metrics` | Prometheus 指标文本 |
| `GET` | `/ops/v1/metrics` | 控制面 JSON 指标 |
| `GET` | `/ops/v1/accounts?limit=&cursor=` | 分页列账户，`limit` 1–200 |
| `POST` | `/ops/v1/accounts` | 创建账户，body `{displayName, quotas?}` |
| `POST` | `/ops/v1/accounts/{accountId}/token/rotate` | 轮换账户管理令牌 |
| `POST` | `/ops/v1/accounts/{accountId}/suspend` | 暂停账户 |
| `POST` | `/ops/v1/accounts/{accountId}/resume` | 恢复账户 |
| `POST` | `/ops/v1/accounts/{accountId}/revoke` | 永久撤销账户 |
| `GET` | `/ops/v1/audit?limit=` | 最近的运营审计，`limit` 1–200 |
| `POST` | `/ops/v1/retention/run` | 立即执行一次保留清理 |

### 5.3 账户控制接口

以下接口要求 `Authorization: Bearer <account-admin-token>`，并且只作用于令牌
所属账户：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/control/v1/account` | 当前账户 |
| `GET` / `POST` | `/control/v1/devices` | 列出或注册设备（`kind`, `displayName`） |
| `POST` | `/control/v1/devices/{deviceId}/revoke` | 撤销设备并级联撤销 route/凭证 |
| `POST` | `/control/v1/devices/{deviceId}/key-epoch` | 提升 `keyEpoch` |
| `GET` / `POST` | `/control/v1/routes` | 列出或注册 route（绑定两个设备） |
| `POST` | `/control/v1/routes/{routeId}/revoke` | 撤销 route、凭证和推送绑定 |
| `GET` | `/control/v1/routes/{routeId}/credentials` | 列出凭证状态（不返回明文） |
| `POST` | `/control/v1/routes/{routeId}/credentials` | 签发短时凭证 |
| `POST` | `/control/v1/routes/{routeId}/credentials/rotate` | 轮换同角色凭证 |
| `DELETE` | `/control/v1/credentials/{credentialId}` | 撤销单条凭证 |
| `GET` / `POST` | `/control/v1/push-credentials` | 列出或注册推送凭证管理记录 |
| `DELETE` | `/control/v1/push-credentials/{deviceId}/{platform}` | 撤销推送凭证（`ios`/`android`） |
| `GET` | `/control/v1/audit?limit=` | 当前账户审计 |

JSON 成功响应为 `{ "ok": true, "result": ... }`，创建类接口返回 `201`；错误响应为
`{ "ok": false, "error": { "code": "...", "message": "..." } }`。`429` 和 `503`
可能带 `Retry-After`；body 超限返回 `413`，错误媒体类型返回 `415`，受限的资源
容量返回 `409`/`429`/`503`。控制面请求体上限为 64 KiB，仅文档化的查询参数可用。

示例流程（实际值从秘密管理器读取，绝不粘贴到终端日志）：

```bash
curl --fail-with-body --cacert /run/secrets/sovrel-relay-public/ca.pem \
  -H "Authorization: Bearer $OPS_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  --data '{"displayName":"Example tenant"}' \
  https://127.0.0.1:8788/ops/v1/accounts
```

拿到一次性的 `adminToken` 后，使用它的 `/control/v1/**` 依次注册 gateway/手机设备、
创建 route、分别为两个角色签发短时凭证。客户端只在 WSS `/relay/v1` 的二进制
join 帧中提交自己的凭证；任何角色都不得读取另一端的明文凭证。

## 6. 限流、背压、保留、审计与隐私

### 6.1 容量和背压

示例配置同时约束应用层与外框传输：

| 层 | 默认值 | 行为 |
| --- | --- | --- |
| IP join | 120 / 60 s | 超限记为 `rate_limited` 并拒绝 join |
| 账户 join | 300 / 60 s | 单租户不能挤占全局容量 |
| IP 控制请求 | 240 / 60 s | 超限 `429` |
| 账户控制请求 | 300 / 60 s | 超限 `429` |
| 凭证签发 | 60 / 60 s | 超限 `429` |
| 控制面在途请求 | 128 | 超限 `503` 并带 `Retry-After: 1` |
| 外框 | 1 MiB | 超限关闭连接（`frame_too_large`） |
| 每连接队列 | 8 MiB / 64 帧 | 满时断开慢消费者（`slow_consumer`） |
| 全局容量 | 10,000 route / 20,000 连接 | 超限拒绝新上线 |
| 握手/心跳 | 5 s / 30 s | 半开连接超时并释放 route |

所有缓冲和队列都有上限；不使用无限队列，不把“已收到帧”当作已投递。断线后不
重放帧：手机重新连接并重新握手，Gateway 决定只读快照与订阅恢复。

### 6.2 数据保留

| 数据 | 代码默认 / 示例策略 | 条目上限/触发 |
| --- | --- | --- |
| 运营/账户审计 | 代码默认 90 天 / 示例 7 天 | 100,000 条，按时间与容量裁剪 |
| join 访问元数据 | 24 小时 | 50,000 条，使用 HMAC IP/账户/route 引用 |
| 凭证 tombstone | 24 小时 | 过期/撤销后裁剪 |
| 推送凭证 tombstone | 代码默认 30 天 / 示例 7 天 | 失效后裁剪 |
| 已撤销设备/route | 代码默认 30 天 / 示例 7 天 | 无未清理引用后裁剪 |
| 定时保留任务 | 1 小时 | `maintenance.retentionIntervalMs` |

`/ops/v1/retention/run` 可手工触发保留；返回逐类裁剪计数。保留策略的修改需要
重启，且不得把业务正文、密钥、完整 join token 或完整附件 URL 写入任何表。
当前 `publicConfig.ts` 对显式写入的保留毫秒值要求不超过 `1,000,000,000` ms；
需要保留库默认的 90 天/30 天值时，应省略对应字段，而不是写入会被拒绝的更长数值。

### 6.3 审计与隐私

审计记录包含 action、actor、result、资源类型/引用、role、platform、reason、
时间与可选 accountId；不含 pairing code、私钥、签名原文、模型 Key、正文或附件
URL。访问元数据只保存经 `metadataHmacKey` 派生的短引用，不保存原始 IP、route ID
或设备名。控制面日志应为单行事件，禁止输出 Authorization、请求体、路由明文、
绝对秘密路径或 WebSocket 载荷。反代示例关闭访问日志；如运维必须开启，应只保留
必要元数据并设置短保留、权限和审计。

推送在本公共 v1 中**只管理不下发**：

- `push.mode="management-only"` 只允许注册、轮换、列出和撤销推送凭证；
- 推送 token 用 32 字节 `pushEncryptionKeyFile` 加密，AAD 绑定账户、设备、平台和
  credential ID；响应只给 `tokenFingerprint` 和 `tokenHint`；
- 配置摘要固定报告 `push.delivery="unavailable"`，没有 APNs/FCM 网络适配器，
  不得把前台连接通知、Windows Toast 或“已保存 token”描述为后台推送；
- 设备/route 撤销会联动失效推送绑定；如未来引入真实投递，必须另行设计通用
  envelope、隐私、限流、供应商密钥托管与撤销，不能在本文部署中假定已实现。

## 7. 监控与告警

Prometheus 只抓取控制面的 `/metrics`，目标放在控制面回环或受控管理网。示例
`prometheus.yml.example` 使用 HTTPS、CA 文件、主机名 `relay.example.com`（占位）
和 `credentials_file` 读取 ops token；不要把 token 写进 URL、标签或配置仓库。
该抓取端点需要 `Authorization: Bearer <ops-admin-token>`。若 Prometheus 与
Relay 不在同一管理网，使用 VPN/隧道或受控 mTLS 边缘，不要把 8788 暴露公网。

公共指标统一使用 `sovrel_relay_public_` 前缀：

| 指标 | 含义 |
| --- | --- |
| `sovrel_relay_public_up` | 进程/服务是否可用（0/1） |
| `sovrel_relay_public_ready` | 是否满足就绪条件（0/1） |
| `sovrel_relay_public_persistence_healthy` | 持久状态是否可写（0/1） |
| `sovrel_relay_public_persistence_failures_total` | 持久化失败/回滚累计数 |
| `sovrel_relay_public_join_denials_total{reason="rate_limited"}` | 限流拒绝计数 |
| `sovrel_relay_public_dataplane_slow_consumer_disconnects_total` | 背压断开计数 |
| `sovrel_relay_public_dataplane_peers{role="mobile"}` / `{role="gateway"}` | 已附着 peer 数 |
| `sovrel_relay_public_retention_failures_total` | 保留任务失败累计数 |
| `sovrel_relay_public_retention_runs_total` | 保留任务运行累计数 |

`sovrel-relay-public.rules.yml` 给出以下告警（指标名和标签不得私自改前缀或加入
账户/route/IP 标签）：

- `SovrelRelayPublicTargetDown`：`up` 连续 2 分钟为 0；
- `SovrelRelayPublicUnavailable`、`SovrelRelayPublicNotReady`：服务不可用/未就绪；
- `SovrelRelayPublicPersistenceUnhealthy`、`SovrelRelayPublicPersistenceFailures`：
  状态持久化故障；
- `SovrelRelayPublicJoinRateLimited`：限流拒绝持续升高，排查滥用、容量，以及
  `trusted-loopback-proxy` 的回环对端/覆盖式单 IP 头配置；直连模式忽略代理头；
- `SovrelRelayPublicSlowConsumerDisconnects`：慢消费者断开增多，排查链路和队列；
- `SovrelRelayPublicConnectionsNearCeiling`：已附着 peer 总数逼近示例 20,000 上限；
- `SovrelRelayPublicRetentionFailures`、`SovrelRelayPublicRetentionStalled`：
  保留任务失败或停止推进。

告警阈值应随 `limits.maxConnections` 和实际采集周期调整；不要为了消警把队列或
帧上限无限调大。需在隔离环境验证告警确实到达接收端，并保存不含秘密的演练证据。

### 7.1 链路性能与传输选型

Cloudflare Tunnel/代理不发布固定的免费吞吐上限，但实际延迟和吞吐由客户端到边缘、
Cloudflare 骨干、Tunnel 连接数据中心和源站回源路径共同决定。更换协议或边缘区域前，
必须使用同一客户端、同一帧尺寸、同一账户/route 生命周期记录多轮 p50/p95 与吞吐，
并准备可一键恢复的原容器/配置；不要只凭单次样本切换共享 Tunnel（会影响同隧道的
其它业务子域）。

实测经验（以当前 Asia 到 US West Tunnel 路径为例，数值仅作诊断，不是 SLA）：

- HTTP/2 保活健康检查约 0.38–0.85 秒，128 字节双向帧 RTT 约 0.39–0.56 秒；
  经 SSH 转发到同一 Relay 处理的 RTT 约 0.09 秒，说明 Relay 处理并非主要瓶颈。
- QUIC 首轮可改善帧 RTT/吞吐，但重复轮次出现健康 p95 约 0.96 秒、吞吐降到
  0.07 MiB/s；在 UDP 路径不稳定时应保持 HTTP/2，QUIC 仅作为带自动回滚的灰度项。
- cloudflared 当前仅支持全局或 `--region us`；不存在 `ap` 区域。全局模式实际
  可能连接 SJC/LAX，不能假设会自动落到亚洲节点。
- 同一 Cloudflare 路径下，16 KiB 批量帧约 0.21–0.30 MiB/s，512 KiB 两轮约
  0.42–0.89 MiB/s，1 MiB 单轮约 0.80 MiB/s；链路波动较大，交互小消息不因增大
  其它帧而降低 RTT。
  附件/快照等批量流量应使用协议允许的较大二进制块（默认硬上限 512 KiB），
  事件流仍应保持小帧低延迟。

若交互帧 RTT 必须显著低于上述 Cloudflare 路径，应评估独立直连 TLS/WSS 入口、
就近区域的独立 Relay 节点或 Cloudflare 付费网络能力；在未完成多运营商直连可达性
测试前，不应把 DNS-only 直连作为唯一入口。

## 8. 备份、恢复与密钥轮换

### 8.1 备份

Relay 不保存聊天、附件或任务数据库；需要备份的是 `state.json`（以及受保护的
配置、证书引用和镜像版本记录）。备份 CLI 合同：

```bash
node dist/src/ops/publicAdmin.js backup --config /etc/sovrel-relay-public/config/relay.public.json --output /secure/backups/relay-public-state.json
```

备份封套包含 `schemaVersion`、`createdAt`、`snapshot`、`sha256` 和 `hmacSha256`；
它**认证完整性但不加密内容**。因此备份必须放在独立加密介质、严格访问控制下，
并把备份认证根密钥与备份文件分开保管。默认拒绝覆盖已有输出文件，按时间戳生成
新文件名或先完成离线归档。建议在维护窗口短暂停止服务以取得明确静止点。

### 8.2 恢复

```bash
node dist/src/ops/publicAdmin.js restore --config /etc/sovrel-relay-public/config/relay.public.json --backup /secure/backups/relay-public-state.json --target /var/lib/sovrel-relay-public/state.restore.json
```

恢复步骤：

1. 停止新实例，保留旧 `state.json` 作为回滚证据，绝不直接覆盖在线状态；
2. 用 `restore` 校验封套 SHA-256/HMAC、schema 和快照引用；目标已存在时只有明确
   评估后才加 `--replace`；
3. 把恢复文件原子替换为配置中的 `stateFile`，恢复属主与 `0600` 权限；
4. 启动后依次验证 `/readyz`、TLS 主机名、未授权 ops 请求被拒绝、旧/已用 join
   token 被拒绝、有效配对和断线重连；
5. 损坏一个字节的备份必须失败并给出 `backup_integrity_mismatch`，不得回退成
   “尽量恢复”。

### 8.3 密钥与凭证轮换

- **推送加密密钥**：先备份并停止写入，准备新的 32 字节文件，执行：

  ```bash
  node dist/src/ops/publicAdmin.js rotate-push-key --config /etc/sovrel-relay-public/config/relay.public.json --old-key-file /run/secrets/sovrel-relay-public/keys/push-encryption.key --new-key-file /run/secrets/sovrel-relay-public/keys/push-encryption.next.key
  ```

  确认 CLI 已生成新的 `stateFile`（需要覆盖时使用 `--replace`），再把配置指向新
  密钥文件、原子替换密钥文件、重启并验证旧密钥不能再解密新状态。保留旧密钥直到
  恢复窗口结束，再安全销毁。
- **ops 管理令牌**：生成至少 256 位的随机令牌，把其带域分离
  `sovrel-relay-ops-admin-v1\0` 的 SHA-256 摘要写入 `security.opsAdminTokenSha256`，
  原子更新配置并重启；旧令牌必须立即被拒绝。只把明文令牌存入秘密管理器。
- **账户管理令牌**：使用 `/ops/v1/accounts/{accountId}/token/rotate`，新令牌
  只在响应中出现一次；同步替换客户端秘密并验证旧令牌失效。
- **join 凭证**：用 `/control/v1/routes/{routeId}/credentials/rotate` 为对应角色
  签发新短时凭证；旧未用凭证被撤销，客户端重新连接后用新凭证握手。不要在日志、
  URL 或聊天中长期保存。
- **TLS 证书**：先在隔离主机验证完整链、主机名和有效期，再按代理 reload 或
  直接 TLS 重启流程切换；观察旧连接自然关闭并重连。
- **metadata HMAC 密钥**：更换后旧审计/访问引用无法与新引用关联，因此先备份并
  短暂停止写入；旧密钥仅按保留期离线归档，超过最长期限后销毁。不要把它和推送
  加密密钥混用。

每个轮换都要演练回滚：恢复旧二进制、兼容配置、旧状态与旧密钥时，确认 schema
不兼容会失败关闭，而不是静默接受未知字段。

## 9. 部署步骤

### 9.1 隔离准备

1. 在受控 Linux 主机创建 `relay-public` 系统用户（Compose 使用固定 UID/GID 1000），
   创建第 3 节目录并收紧权限；
2. 用 `openssl rand -hex 32` 生成两份 32 字节密钥文件（先设 `umask 077`）；
3. 从 `deploy/relay/public/config.example.json` 复制实际配置到仓库外，替换
   `opsAdminTokenSha256` 与路径；先运行 `publicAdmin.js validate --config`；
4. 放入有效 TLS 证书/私钥，确认公网 DNS 只指向计划入口；
5. 记录镜像摘要和配置版本，不在镜像、Git 或环境文件中写入真实密钥。

构建并启动 Compose（先复制 `public.env.example` 为仓库外的实际文件）：

```bash
docker compose -f deploy/relay/public/compose.yaml \
  --env-file /etc/sovrel-relay-public/public.env up -d --build
```

生产应把 `RELAY_NODE_IMAGE` 固定到经审计的镜像 digest；Compose 使用只读根、
`cap_drop: ALL`、`no-new-privileges`、PID/内存/CPU 限制、只读 config/TLS/密钥
挂载和唯一可写的状态 bind。健康检查访问控制面
`https://127.0.0.1:8788/readyz`，停止时发送 `SIGTERM` 并给予 30 秒 grace。

使用 systemd 时，把 relay 运行时（`package.json`、生产 `node_modules` 和编译后的
`dist`）放到 `/opt/sovrel-relay-public/relay`，配置放到
`/etc/sovrel-relay-public/config/relay.public.json`，安装
`sovrel-relay-public.service.example` 并执行 `systemctl daemon-reload`、
`enable --now`。若选择 Caddy/nginx，按示例只代理回环数据面；控制面继续只监听
回环，健康/指标不进入公网路由。

### 9.2 启动后验证

先在隔离环境检查：

1. 进程 UID 非 root，根文件系统只读，专属状态目录可写，其他挂载只读；
2. systemd 沙箱/Compose 限制生效，容器没有 Docker socket、`privileged` 或 host 网络；
3. `/healthz`、`/readyz` 返回预期状态，停止时返回 `503` 或进程退出；
4. `https://relay.example.com:8787/relay/v1` 能完成 TLS 1.2+ 与 WebSocket
   Upgrade，其他公网路径返回 404；
5. 带 ops token 的 `/metrics` 为 Prometheus 文本，无 token 为 `401`；控制面
   8788 不在公网监听；
6. 通过 `/ops/v1` 创建租户，再用 `/control/v1` 走完设备、route、短时凭证、
   有效/无效/过期/复用/撤销 join 的正负例；
7. 检查服务、代理、systemd、journald 与 Compose 日志，确认没有 token、摘要、
   私钥、正文、绝对秘密路径或完整 IP/route 明文；
8. 检查 Prometheus 抓取和告警规则加载，确认 `sovrel_relay_public_*` 指标有值。

## 10. 故障与滥用演练

以下演练必须在隔离实例、临时账户和可丢弃数据上执行，并保存不含秘密的时间、
状态码和计数证据：

| 演练 | 操作 | 通过标准 |
| --- | --- | --- |
| 跨租户访问 | A 令牌请求 B 的 device/route/credential/push/audit | 全部 `404`，无状态副作用，日志无明文 token |
| 凭证过期/复用/撤销 | 重放已用凭证、等待 TTL、撤销未用凭证 | 分别得到 `credential_reused`/`credential_expired`/`credential_revoked` |
| 账户/设备/route 撤销 | 撤销父对象后尝试新 join 并观察已连 peer | 新 join 拒绝；对应已建立连接在运行时关闭；子凭证/推送失效 |
| 账户暂停与恢复 | 在两端 peer 已连接时执行 `suspend`，观察关闭后执行 `resume` | 两端均以 `4012/account_suspended` 关闭；route/凭证状态保留；恢复后可重新签发和 join |
| 设备 key epoch 轮换 | 两端 peer 已连接时调用 `POST .../devices/{deviceId}/key-epoch` 提升 epoch | 旧凭证/推送绑定失效；该设备全部相关 route 两端以 `4012/device_key_rotated` 关闭；route 状态保留 |
| 限流与在途背压 | 超 IP/账户/凭证限流阈值并并发控制请求 | 返回 `429`/`503` 与 `Retry-After`，服务和其他租户仍可用 |
| 慢消费者 | 暂停一侧读取并持续写入大帧 | 有界队列后 `slow_consumer` 断开，内存不持续增长，其他 route 不受阻 |
| 半开连接 | 丢弃心跳/ACK 并保持 socket | 心跳超时关闭并释放 route，不留下幽灵 peer |
| 持久化故障 | 使状态卷只读或满盘后执行变更 | 变更失败并回滚、`persistence_healthy=0`，告警触发；修复后状态一致 |
| 崩溃/重启 | 在已用凭证和活跃 route 后强杀进程 | 重启恢复一致状态，已用凭证仍拒绝，不出现离线重放 |
| 备份恢复 | 损坏备份、恢复旧备份、替换目标 | 损坏拒绝；干净恢复后 `/readyz`、TLS、无效 token 与重连验证通过 |
| 密钥轮换/回滚 | 轮换 push 加密密钥、ops 哈希、TLS 证书 | 新凭证生效、旧凭证拒绝；缺密钥/错 key 启动失败关闭，可回滚 |
| 推送边界 | 注册/轮换/撤销 push token | 只返回指纹/hint，状态报告 `delivery=unavailable`，没有出站推送 |
| 代理地址分桶与伪造头 | 在 `trusted-loopback-proxy` 下以不同单一 XFF/CF IP 发起 join，并混入多值、非法或非回环来源 | 不同可信 IP 使用独立限流桶；多值/非法头回落到代理地址；直连模式完全忽略转发头；非回环来源不能使用代理解析 |

每次演练后记录：时间、环境、配置摘要/镜像版本、触发条件、预期/实际结果、
告警 ID、修复项和残余风险。不要把实际 token、Authorization、私钥或业务正文放入
工单、聊天或截图。

## 11. 未托管与未实机验证边界

本交付只包含工程契约、配置、容器/主机编排模板、反代示例、告警规则和本手册。
以下事项没有由本次仓库内工程测试替代，必须由部署方在隔离环境完成后才能对外
提供服务：

- 尚未托管或发布任何真实公共 Relay 实例、DNS、公网入口、证书或防火墙；
- 尚未在真实 Linux 主机上执行 Compose 只读根/UID/状态卷、systemd 沙箱、
  目标主机 TLS、WebSocket 回环/公网反代和跨机重连的实机验证；
- 尚未完成真实 iOS/Android 设备的 E2EE、配对、后台挂起、推送不可用或
  失窃撤销验收；这些属于独立 Acceptance Issue；
- 尚未完成上游控制面运行的 DDoS/容量压测、监控后端告警送达、备份异地恢复、
  密钥托管和 24×7 值班演练；
- 尚未配置 APNs/FCM 投递。`management-only` 的推送凭证状态不能被称为已支持
  后台推送；
- 尚未完成生产数据保留期限、隐私披露、运营商审计权限和合规评审。

只有把上述外部运维事项逐项变为有证据的隔离验收记录，并确认代码、配置和监控
版本一致后，才可由运维方决定是否发布。本手册不构成“已上线”或“已完成实机
验证”的声明。
