# 自托管 Sovrel Relay

本文面向自托管 Relay 的部署和运维。Relay 是 ADR 0039 定义的不透明帧路由器：
它配对 Windows Gateway 与手机，只检查外层帧边界和路由，不解析、保存或重放
应用内容，也不是通用 HTTP 反向代理、模型代理或离线消息队列。

## 发布门禁

本目录提供可重复部署和诊断所需的配置、容器、反向代理示例和运维脚本，但
**不是公共 Relay 的生产认证报告**。

启用真实移动连接前必须满足：

1. 内侧 E2EE 已通过 #391 与 #396 的独立密码学审查、模糊测试和跨端真机验证。
2. 外部入口使用有效 TLS；除显式回环反代模式外，配置不会接受明文监听。
3. 管理主机、TLS 私钥、配置文件和日志访问权限已完成隔离。
4. Gateway 与手机完成设备配对和能力 Grant，不能仅凭 Relay 外层凭证获得业务权限。
5. 通过本 Issue 的隔离部署、重启、升级、回滚、健康检查和日志脱敏验收。

`push.mode` 在自托管 v1 中只能为 `disabled`。未配置 APNs/FCM 时，App 必须显示
后台推送不可用；Windows 本地通知和手机前台通知不能被描述为后台推送。

## 选择部署形态

| 形态 | 用途 | TLS 边界 | 关键配置 |
| --- | --- | --- | --- |
| Compose 直接 TLS | 推荐容器部署 | Relay 进程直接读取证书并监听 `wss://` | `listen.host=0.0.0.0`、有效 `listen.tls` |
| systemd + Caddy/nginx | 已有主机级证书管理 | 代理终止 TLS，后端只连本机回环 | `listen.host=127.0.0.1`、`tls=null`、`allowInsecureLoopback=true` |

回环明文只保护 `127.0.0.1` 上的进程间跳转；代理到公网的入口仍必须是 TLS。
禁止把 `allowInsecureLoopback` 模式监听到 `0.0.0.0` 或直接映射到公网。

## 目录与权限

建议把运行配置放在仓库和备份镜像之外，例如：

```text
/etc/sovrel-relay/
  config/relay.json
  tls/fullchain.pem
  tls/privkey.pem
  relay.env
```

- `config/relay.json` 只保存公开配置和路由凭据哈希，不保存明文 join token。
- 容器内进程以 UID/GID `1000` 的 `node` 用户运行。配置文件可设为 `0640`，
  TLS 私钥建议 `0440`，所有者必须让该 UID 可读。
- 不要把 `relay.env`、配置目录或证书目录提交到 Git。仓库中的
  `deploy/relay/config.example.json` 和 `relay.env.example` 只有占位符。
- 只给容器挂载 `/config` 和 TLS 文件，二者都应为只读。Relay 不需要持久数据卷。

## 生成路由凭据

先构建 Relay 的 TypeScript 包，以便配置校验脚本加载同一实现：

```powershell
npm --prefix relay ci
npm --prefix relay run build
```

生成一条新路由。未指定 `--route-id` 时会生成 18 字节随机 ID：

```powershell
node scripts/relay-route.mjs
```

输出包含两个部分：

- `routeEntry`：把 `routeId` 和两个 SHA-256 摘要加入受保护的 `relay.json`。
- `joinCredentials`：Gateway 和手机各自的明文随机 token，只能通过已有安全配对
  渠道交付相应一端，不能写入 `relay.json`、Git、聊天记录或普通日志。

`gatewayToken` 只给 Windows Gateway，`mobileToken` 只给已批准的手机 Route。
两者必须不同。配置文件只保存 SHA-256 摘要，因此配置文件泄露本身不会直接
泄露 join token。

`credentialMode` 语义：

- `reusable`：适合静态自托管的持续重连；必须定期轮换 token，并在泄露后立即
  更换哈希和客户端 token、重启 Relay。
- `single-use`：某个角色成功加入一次后，本进程内不能再次使用。已用状态只在
  内存中，重启会复位，因此它不是持久撤销机制；没有动态控制面时不要把它当作
  长期路由方案。

修改 `routes` 的哈希、权限或 `expiresAt` 后必须重启 Relay。TTL 已过期的路由
不会通过新连接，`/readyz` 也会在没有任何活跃路由时返回未就绪。

## 配置格式

入口环境变量 `RELAY_CONFIG_FILE` 指向严格 JSON 配置文件。未知字段、未知协议、
重复路由、重复摘要、非法端口、超出硬上限的队列和非绝对证书路径都会启动失败。

```json
{
  "schemaVersion": 1,
  "listen": {
    "host": "0.0.0.0",
    "port": 8787,
    "tls": {
      "certFile": "/run/secrets/sovrel-relay/tls/fullchain.pem",
      "keyFile": "/run/secrets/sovrel-relay/tls/privkey.pem"
    },
    "allowInsecureLoopback": false
  },
  "limits": {
    "maxFrameBytes": 1048576,
    "maxQueuedBytes": 8388608,
    "maxQueuedFrames": 64,
    "maxRoutes": 10000,
    "maxConnections": 20000,
    "handshakeTimeoutMs": 5000,
    "heartbeatIntervalMs": 30000
  },
  "routes": [
    {
      "routeId": "replace_with_random_route_id",
      "gatewayCredentialSha256": "replace-with-lowercase-sha256",
      "mobileCredentialSha256": "replace-with-lowercase-sha256",
      "credentialMode": "reusable",
      "expiresAt": 1893456000000
    }
  ],
  "push": { "mode": "disabled" },
  "logging": { "level": "info" }
}
```

`limits` 可省略；省略时使用 Relay Core 的默认值。`expiresAt` 是 Unix epoch
毫秒，可省略。`listen.tls=null` 只有在 `listen.host` 是回环地址且
`allowInsecureLoopback=true` 时才有效。

校验示例（不会打印 token、摘要或证书路径）：

```powershell
node scripts/relay-config.mjs validate --config C:\secure\relay.json
node scripts/relay-config.mjs summary --config C:\secure\relay.json
```

容器内路径可在本机用 `--check-files` 检查可读性，但该检查只适合路径映射后的
环境中执行。`summary` 仅返回监听类别、限额、活跃路由计数、凭据模式和
`push.availability=unavailable`。

## Gateway 控制面授权（动态撤销与轮换）

静态哈希路由不会感知手机撤销或短时凭据轮换。生产 Relay 应使用
`gatewayControl` 模式，让独立 Relay 进程在每次 JOIN 前通过认证控制面询问
Gateway 当前状态，而不是持有 Gateway 数据库或把静态哈希当作长期授权。

`deploy/relay/config.gateway-control.example.json` 给出完整示例。`gatewayControl`
与静态 `routes` 互斥，因此此模式使用空的 `routes` 数组：

```json
{
  "gatewayControl": {
    "url": "https://gateway.example.com/internal/mobile-relay/authorize",
    "sharedSecretFile": "/run/secrets/sovrel-relay/gateway-control.key",
    "keyId": "relay-primary-1",
    "timeoutMs": 3000
  },
  "routes": []
}
```

- `url` 必须使用 HTTPS，且路径必须为 `/internal/mobile-relay/authorize`；
  只有显式 `allowInsecureLoopback=true` 的 loopback Relay 才允许 HTTP。
- `sharedSecretFile` 必须是绝对路径、非符号链接、仅所有者可读的普通文件，
  内容为 32–4096 字节共享密钥。Unix 上必须归当前用户所有且权限精确为
  `0600`（组和其他用户零权限）。仓库与配置 JSON 均不得写入密钥本身。
- Windows 上 Gateway 与 Relay 都要求关闭继承的受保护 ACL，仅允许当前用户、
  SYSTEM 和 Administrators；例如在仅管理员可写的目录执行：
  `icacls C:\secure\gateway-control.key /inheritance:r /grant:r "$($env:USERDOMAIN)\$($env:USERNAME):(R)"`。
  Gateway 通过 `pwsh` 的 `Get-Acl` SDDL 校验；无法证明 ACL 时 fail closed。
- Gateway 运行进程通过 `SOVREL_RELAY_CONTROL_SECRET_FILE`（推荐）或
  `SOVREL_RELAY_CONTROL_SECRET` 读取同一密钥；两者不能同时设置。
- `keyId` 是 Relay 的唯一控制面身份（1–64 个安全 ASCII 字符）；生产环境应为
  每个 Relay 设置独立值。Gateway 接受经 HMAC 验证的 `keyId` 并按它做认证后
  配额隔离，同一代理 IP 后不同 Relay 不共享配额。
- Relay 的请求只包含 `keyId`、角色、route、连接 ID、远端地址和 JOIN credential
  的 SHA-256 摘要，不发送原始凭据。签名覆盖固定域
  `sovrel-relay-join-auth/v1`、Unix 毫秒时间戳、随机 nonce 和规范化 JSON；
  Gateway 校验 HMAC、30 秒时钟窗口及 nonce 重放缓存后才查询实时 SQLite 状态。
- 确定性拒绝（错误凭据、撤销、非法签名）返回 `invalid_credential`，Relay 以
  `4001 join_rejected` 关闭。超时、网络错误、`429`、`503` 与其他控制面故障返回
  `unavailable`，Relay 以 `4011 control_unavailable` 关闭，手机按可重试退避处理，
  不把它当成终结性认证拒绝；恢复后下一次 JOIN 可正常重连。
- Gateway 将本端点挂载在通用 8 MiB JSON 解析器和会话认证之前，使用独立
  1 KiB JSON 解析器、HMAC/`keyId` 认证后配额和专用错误响应。无效或未认证请求
  使用单独的源地址滥用预算，不会消耗或阻塞合法 Relay 的认证配额。
- nonce 重放缓存是有界进程内状态：Gateway 重启会清空，多副本之间不共享。
  30 秒时间窗限制了重放窗口；生产应让同一 Relay `keyId` 固定访问单一 Gateway
  控制面实例，或在横向扩容前增加共享/持久化 nonce 存储。
- `/internal/mobile-relay` 必须只暴露在私有/受信网络或经过受信反向代理，代理
  必须阻断公网直访且不得信任任意 `X-Forwarded-For` 作为配额身份；不要直接公开
  此路由。

使用 `scripts/relay-config.mjs summary --check-files` 可确认 TLS 文件可读性
以及控制面密钥文件的普通文件/符号链接/属主/权限（或 Windows ACL）校验；
输出不会包含密钥路径、内容或任何 JOIN credential。

## Compose 直接 TLS

Compose 使用 `relay/` 作为小构建上下文，不会把仓库根目录发送给构建器。
`Dockerfile` 是多阶段构建，运行镜像以 `node` 非 root 用户启动；
`compose.yaml` 启用只读根文件系统、`cap_drop: ALL`、无新特权、
进程/内存/CPU 限额和本地健康检查。

1. 在外部目录准备 `relay.json`、TLS 文件和 `relay.env`。
2. 把 `relay.env` 中的配置/证书目录改为绝对路径。
3. 校对私钥权限，并确认配置中的 `certFile`/`keyFile` 指向容器内挂载路径。
4. 启动：

```powershell
docker compose -f deploy/relay/compose.yaml --env-file C:\secure\relay.env up -d --build
```

5. 查看状态和健康：

```powershell
docker compose -f deploy/relay/compose.yaml --env-file C:\secure\relay.env ps
docker compose -f deploy/relay/compose.yaml --env-file C:\secure\relay.env logs relay
```

容器健康检查只访问容器内 `https://127.0.0.1:8787/readyz`，因此允许跳过本机
回环证书的 CA 校验；外部客户端仍必须正常验证公共证书。若主机已有边缘代理，
可以直接让该 TLS 入口转发到 Relay 的 8787 TLS 端口，但代理必须信任 Relay
证书并支持 WebSocket upgrade。

## systemd 与反向代理

本地构建后使用 `deploy/relay/sovrel-relay.service.example` 作为 systemd
模板。此模式把 Relay 仅绑定到 `127.0.0.1:8787`，配置改为：

```json
"listen": {
  "host": "127.0.0.1",
  "port": 8787,
  "tls": null,
  "allowInsecureLoopback": true
}
```

然后由 Caddy 或 nginx 在公网入口终止 TLS。示例见
`deploy/relay/Caddyfile.example` 与 `deploy/relay/nginx.conf.example`。
代理只能转发 Relay 的实际端点，至少需要：

- TLS 1.2+，有效证书；
- `/relay/v1` 的 WebSocket Upgrade/HTTP 1.1 转发；
- 关闭请求/响应缓冲，设置足够的长连接读取超时；
- 不把 Relay 当作任意 HTTP 代理，不添加 URL query 凭据；
- 限制 `/healthz`、`/readyz` 的访问，不让它们成为公网管理面。

如果配置为回环明文模式而启动在非回环地址，加载器会拒绝。不要通过环境变量
覆盖来绕过该检查。

## 健康检查与日志

Relay 提供：

- `/healthz`：进程存活；进程正在退出时返回 503。
- `/readyz`：有活跃且未过期的自托管路由，且服务可以接受连接时返回
  `{"ready":true}`。
- 程序化 `RelayServer.stats()`：仅计数和字节总量，不暴露 route ID、地址或内容。

自托管启动日志为单行 JSON，只记录模式、监听 URL、安全标志、路由/活跃计数、
推送不可用状态和限额。不会记录路由 ID、join token、配置绝对路径、TLS 私钥、
应用帧或业务正文。反向代理日志可能包含客户端 IP、时间和升级路径，应设置
最短保留期并限制读取权限。

`scripts/relay-config.mjs summary` 不输出路由 ID、摘要和证书路径。不要自行
修改脚本或代理配置去记录 JOIN 帧、Authorization、请求体或 WebSocket 内容。

## TLS 与凭据轮换

1. 在代理或证书目录准备新证书，先用隔离验证确认完整链和主机名。
2. 直接 TLS 模式需要重启 Relay，因为它只在启动时读取证书和私钥；代理模式
   按其自身 reload 流程更新证书。
3. 用新证书连接 `/relay/v1` 建立测试 WebSocket，再观察旧连接自然断开并重连。
4. 轮换路由 token 时，用 `relay-route.mjs` 生成新摘要并更新配置；同步更新
   Gateway 与手机，重启 Relay，再验证旧 token 被拒绝。不要让新旧 token 长期并存。
5. 失窃设备必须同时撤销移动设备 Grant、SSH key（如有）、推送 token 和 Relay
   路由 token；只改 Relay 不能替代 Gateway 的应用层授权撤销。

## 推送

自托管 v1 不启动真实 APNs/FCM 适配器，`push.mode` 只接受 `disabled`。Relay 和
手机应明确显示后台推送不可用，手机在前台连接时可使用现有页面存活通知。
未来若增加推送凭证，应通过单独 Issue 定义密钥存储、token 注册、限流、隐私
和撤销；不得把提供商标记、主题、Host、路径、Prompt 或审批正文放入 payload。

## 升级、回滚与备份

Relay 不保存路由映射以外的应用数据，也不保存离线队列。因此：

- 没有聊天、附件或任务数据库需要备份。
- 备份受保护的 `relay.json`、路由哈希清单、证书引用和镜像版本记录即可。
- 客户端 join token 应保存在各自系统的安全存储，不在 Relay 备份中。
- 升级时先拉取/构建新镜像并校验摘要，再 `docker compose up -d` 或发送 SIGTERM；
  Relay 等待连接关闭，手机与 Gateway 重新握手。写操作不能因重连自动重放。
- 回滚时恢复上一镜像标签与兼容配置。配置 schema 不兼容时不得强行回滚到不认识
  该字段的旧镜像；先恢复匹配的配置版本。
- 恢复后必须依次验证 `/readyz`、TLS 主机名、无效 token 被拒绝、有效 Gateway/
  Mobile 配对、断线和重连。

## 故障诊断

| 现象 | 优先检查 |
| --- | --- |
| 容器反复 unhealthy | `readyz` 是否因所有路由过期或 `single-use` 已消耗而失败；证书文件是否可读 |
| 外部无法握手 | 是否实际使用 `wss://`；代理是否开启 HTTP 1.1 Upgrade；证书主机名/链是否有效 |
| `join_rejected` | token 是否与对应角色/route 匹配；摘要是否在 config 中更新；客户端是否发送明文 token |
| `role_already_attached` | 同一角色是否有旧半开连接；检查网络和心跳，不要静默替换旧 peer |
| `counterpart_offline` | 这是无离线队列的预期行为；确认 Gateway/手机哪一端尚未连接 |
| `slow_consumer` | 客户端或网络消费过慢；先查容量和网络，不要无限增大队列 |
| 重启后日志含 `relay_startup_failed` | 用 `relay-config.mjs validate` 查看稳定错误码；不要把完整配置贴到 Issue |

## 验收证据

工程测试覆盖配置严格校验、明文仅限回环、重复/占位摘要拒绝、摘要脱敏、
`reusable/single-use/TTL` 授权、自签名仅限回环的健康检查，以及 Relay Core
帧边界和慢消费者。部署验收仍须在隔离主机另行记录：

1. 从空白目录构建并启动，证明非 root、只读文件系统、健康检查通过。
2. 验证 TLS 版本、证书链、公共主机名和 WebSocket Upgrade。
3. 使用临时配置验证允许/拒绝 token、重启、升级、回滚和证书/token 轮换。
4. 扫描容器日志、启动日志和代理日志，证明没有 join token、摘要、正文或私钥。
5. 验证无 APNs/FCM 凭据时推送稳定显示 unavailable。
