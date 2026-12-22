# 自建 STUN 地址发现服务与部署合同

- Date: 2026-12-23
- Issue: #464（P2P-04）
- Parent: #460（零配置 Relay 优先与自动 P2P 直连加速）
- Architecture: [ADR 0041](../adr/0041-relay-first-p2p-acceleration.md)
- Deployment artifact: `deploy/p2p/stun/`
- Status: 工程合同与本地环回验证完成；**未部署到真实服务器，不是生产就绪证明**。

本文只定义最小自建 STUN 地址发现服务及其隔离部署方式。它不修改现有 Relay、Tunnel、
DNS 或生产主机，也不提供 TURN。公网 UDP 可达性、NAT/CGNAT、跨运营商 IPv6 和真实
移动/Gateway 直连均未在本 Issue 中验证。

## 1. 单一职责与信任边界

STUN 只回答一个问题：**该 UDP 端点在外网被观察到的源地址和端口是什么**。响应只是
未经认证的地址提示，不证明服务器身份、设备身份、Gateway 身份或授权状态。端点在收到
`srflx` 候选后仍必须完成 ICE、DTLS/DataChannel 与全新的 P2P `Noise_IK` 身份握手；不能
仅凭 STUN 响应切换业务路径。

| 服务可以处理的最小信息 | 服务明确不能获得或执行 |
| --- | --- |
| UDP 源地址/端口、STUN transaction ID | 设备 ID、Gateway ID、route ID、授权修订、候选列表、令牌 |
| 完成当前响应所需的短时内存状态 | 业务帧、Prompt、文件、聊天、终端或任何业务数据 |
| 聚合请求/丢包/字节计数与错误码 | 用户长期身份、SDP、ICE 凭据、DTLS 指纹、密钥或设备私钥 |
| 有界、短时的每源 IP 限流桶 | TURN allocation、Refresh、CreatePermission、ChannelBind、Send/Data |

**硬边界：**

1. 只实现 RFC 8489 风格的 STUN Binding 请求/成功响应，只返回
   `XOR-MAPPED-ADDRESS`。
2. **不实现 TURN，不分配中继地址，不保存 allocation，不转发任何 UDP/TCP 业务数据。**
3. 不配对设备、不授权连接、不代理 Relay 信令，也不成为 Relay 数据面的备用路径。
4. 不读取、保存或回显请求属性；不在响应中携带 `SOFTWARE`、`MESSAGE-INTEGRITY`、
   错误响应或调试字段。
5. 不写入磁盘状态。配置之外没有密钥、证书、token 或数据库。

配置 schema 另外用显式字段固定该边界：

```json
"role": "stun-only",
"features": {
  "binding": true,
  "turn": false,
  "allocation": false,
  "relay": false,
  "forwarding": false,
  "businessData": false
}
```

字段缺失、取值不符或出现未知字段都会启动失败，不能通过配置把服务改成中继、转发或
业务入口。

## 2. 部署形态与独立入口

本 Issue 选择 **Linux systemd + Node 22.2+ 内置模块**，不提供容器端口映射方案。

原因是 STUN 必须观察客户端的真实源地址：普通 Docker/Podman `ports` 发布、用户态代理、
SNAT 或 L4 负载均衡可能把源 IP 改写成宿主机/网桥地址，服务随后返回错误映射。容器若未来
需要支持，必须另行证明 host network 或 macvlan/直接路由下的源地址保持，并重新完成入口
验证；本目录不把这个未验证选项当作部署合同。

入口约束：

- 公网 STUN 使用**独立 UDP 端口**，默认示例为 UDP `3478`。实际部署必须用配置中的
  `listeners` 显式列出地址族、字面量 IP 和端口，不能依赖隐式监听。
- 健康与指标使用**独立 TCP 回环端口**，示例为 `127.0.0.1:9641`。它只监听
  `127.0.0.1` 或 `::1`，不是公网管理面。
- IPv4 和 IPv6 分别显式配置；无 IPv6 的主机应删除 IPv6 listener，不能把失败当作自动
  降级。IPv6 listener 使用 `ipv6Only: true`，不会隐式抢占 IPv4 端口。
- **Cloudflare Tunnel 不能代理原始 UDP STUN。** 现有 Cloudflare HTTP/2 Relay 与共享
  Tunnel 继续只服务原合同，不透传 STUN。不要为 STUN 增加 Caddy/nginx HTTP 反代、
  Cloudflare UDP 假设、TLS 终止或证书申请。
- 本 Issue 不改 DNS。后续若启用独立 STUN 主机名，必须走单独 DNS/运维变更并验证
  A/AAAA 记录、UDP 防火墙和源地址保持。

## 3. 配置合同

运行时环境变量固定为 `SOVREL_STUN_CONFIG_FILE`，systemd 示例指向
`/etc/sovrel-stun/config/stun.json`。配置文件必须是绝对路径的普通文件，不能是符号链接，
最大 64 KiB，不允许 UTF-8 BOM 或未知 JSON 字段；POSIX 上拒绝组或其他用户可写的配置。

参考 [`config.example.json`](../../deploy/p2p/stun/config.example.json)：

- `listeners`：1–4 个显式 `{family, host, port}`；`family` 只能是 `ipv4`/`ipv6`，`host`
  必须是对应地址族的字面量 IP（不接受 `localhost` 或主机名），同族同端口冲突会拒绝。
- `health`：`host` 只能是 `127.0.0.1` 或 `::1`，`port` 为 1–65535。
- `amplification`：
  - `minRequestBytes` 固定为 20（STUN 头长度）；
  - `maxRequestBytes` 允许 20–512，示例 256；
  - `maxResponseBytes` 允许 44–64，示例 48；
  - `maxRatio` 允许 2.2–2.5，示例 2.5；
  - `echoRequestAttributes` 必须为 `false`；
  - `maxAttributes` 允许 0–16，示例 8。
- `limits`：
  - `globalPacketsPerSecond` 1–100000，`globalBurst` 1–200000；
  - `perSourcePacketsPerSecond` 1–1000，`perSourceBurst` 1–2000；
  - `maxTrackedSources` 64–16384，示例 4096；
  - `sourceIdleTtlMs` 1000–300000，示例 30000（30 秒）。
- `logging.mode` 固定为 `aggregate-only`；`level` 只允许 `info`/`warn`/`error`。不存在
  access-log、请求日志或原始地址日志选项。

推荐宿主机权限：

```text
/etc/sovrel-stun/                 0750 root:sovrel-stun
/etc/sovrel-stun/config/          0750 root:sovrel-stun
/etc/sovrel-stun/config/stun.json 0640 root:sovrel-stun
/opt/sovrel-stun/current          -> /opt/sovrel-stun/releases/<revision>
```

配置不保存任何秘密。不要为 STUN 创建 token、共享密钥、TLS 私钥或用户数据库。

## 4. Binding 协议与放大防护

服务只接受以下最小请求：

1. 至少 20 字节，且不超过 `maxRequestBytes`。
2. 消息类型为 Binding Request `0x0001`，高两位为 0，magic cookie 为
   `0x2112A442`，长度字段按 4 字节对齐并与报文总长精确一致。
3. 最多 `maxAttributes` 个属性；所有属性 TLV 长度必须落在报文内。只容忍
   comprehension-optional 属性（类型位 `0x8000`），其内容**不解析、不回显、不保存**。
4. comprehension-required 属性、未知消息类型以及 TURN Allocate/Refresh/
   CreatePermission/ChannelBind/Send 等方法全部**静默丢弃**，不返回 420/400 错误，
   避免把错误响应变成放大器。

成功响应固定为：

- 类型 `0x0101`、相同 magic cookie、原样复制 96-bit transaction ID；
- 只携带一个 `XOR-MAPPED-ADDRESS`（`0x0020`），端口和地址按 RFC 8489 与 cookie/
  transaction ID 异或；
- IPv4 固定 32 字节，IPv6 固定 44 字节；
- 不携带 `MAPPED-ADDRESS`、`SOFTWARE`、`MESSAGE-INTEGRITY` 或任何请求属性。

发送前还会同时检查 `responseBytes <= maxResponseBytes` 与
`responseBytes <= requestBytes * maxRatio`。固定输出、最小 20 字节请求和静默丢弃共同
限制最坏放大：IPv4 为 1.6 倍，IPv6 为 2.2 倍。代码、配置 docs 和测试都不提供 TURN
allocation、映射表或任何业务转发分支。

## 5. 限速与内存上限

处理任一 UDP 数据报前先执行两级 token bucket：

1. **全局桶**：限制服务总包速率和突发，保护主机 CPU、带宽与日志/指标路径。
2. **每源 IP 桶**：按规范化源 IP 聚合（不按源端口拆分），防止单 IP 更换源端口绕过。

每源桶保存在有界内存表中，最多 `maxTrackedSources` 项；空闲超过
`sourceIdleTtlMs` 的条目会被清除。表满时先清理过期项，仍然满则对**新源**拒绝并计数，
不扩容、不逐出活跃合法源。全局拒绝发生在分配新源桶之前。

超限请求静默丢弃，不发送 ICMP/STUN 错误，不排队重试。限流桶只保存短时源 IP 键和
计数状态，不写入磁盘、日志或指标标签；响应映射不缓存。重启会清空所有桶与计数，这是
预期行为。限流数值不是身份认证，部署方应按聚合指标和主机容量调整，不能靠无限提高
每源配额把服务变成无界状态。

## 6. 健康、指标与日志隐私

`health` 仅在回环 TCP 端口提供三个只读 GET 端点，不记录访问日志：

| 路径 | 成功响应 | 语义 |
| --- | --- | --- |
| `/healthz` | `200 {"status":"ok"}` | 进程存活且控制端口可响应；停止接收后健康端口关闭 |
| `/readyz` | `200 {"ready":true,"udpListeners":N}` | 所有配置的 UDP listener 与健康端口均已绑定 |
| `/metrics` | Prometheus 文本 | 仅聚合计数、就绪与 listener 地址族数量 |

`/metrics` 固定输出以下类别，不包含源 IP、源端口、本机监听地址、transaction ID、
route/device ID 或任何载荷：

- `sovrel_stun_up`、`sovrel_stun_ready`、`sovrel_stun_udp_listeners{family=...}`；
- `sovrel_stun_datagrams_received_total`、`sovrel_stun_bytes_received_total`；
- `sovrel_stun_binding_requests_total`、`sovrel_stun_responses_sent_total`、
  `sovrel_stun_bytes_sent_total`；
- `sovrel_stun_dropped_total{reason=...}`、`sovrel_stun_rate_limited_total{scope=...}`；
- `sovrel_stun_tracked_source_buckets`、`sovrel_stun_send_errors_total`、
  `sovrel_stun_socket_errors_total`。

日志只写单行 JSON 聚合事件：`stun_config_valid`、`stun_started`、`stun_stopped`、
`stun_startup_failed`、`stun_runtime_failed`。字段只含角色、schema、地址族、listener
数量、限额、聚合计数和白名单稳定错误码。**不记录原始 IP、端口、transaction ID、
配置绝对路径、业务内容或任何密钥；不按请求写日志。** 不要让外层代理、包捕获或防火墙
逐包日志把原始源地址长期写入磁盘；诊断时优先看聚合指标和稳定错误码，不长期保留抓包。

## 7. systemd 安装、重启、升级与回滚

前置条件：受支持的 Linux + systemd、Node 22.2 或更新的受维护版本、独立非 root 用户
`sovrel-stun`。服务只使用 Node 内置模块，无 npm 依赖、lockfile、原生插件或额外 SBOM/
许可证组件；主机仍须记录 Node 版本并跟踪 Node 安全更新。

1. 将同一 revision 的文件安装到 `/opt/sovrel-stun/releases/<revision>/`，其中包含
   `server.mjs`、`config.mjs`、`protocol.mjs`、`rateLimiter.mjs`、`service.mjs`、
   `healthcheck.mjs`，并把本文复制到 `docs/relay/p2p-stun.md`。不要复制测试临时文件。
2. 创建 `sovrel-stun` 系统用户与第 3 节目录权限，把配置写到
   `/etc/sovrel-stun/config/stun.json`，再用只读软链 `/opt/sovrel-stun/current` 指向
   当前 release。
3. 绑定前验证配置：

   ```bash
   SOVREL_STUN_CONFIG_FILE=/etc/sovrel-stun/config/stun.json \
     /usr/bin/node /opt/sovrel-stun/current/server.mjs --check-config
   ```

4. 以 `0644` 权限安装 `deploy/p2p/stun/sovrel-stun.service.example` 为
   `/etc/systemd/system/sovrel-stun.service`，然后执行
   `systemctl daemon-reload`、`systemctl enable --now sovrel-stun`。
5. 检查 `systemctl status sovrel-stun`、`journalctl -u sovrel-stun`，并在主机本地执行
   `SOVREL_STUN_CONFIG_FILE=... node /opt/sovrel-stun/current/healthcheck.mjs`。
6. 用隔离客户端分别验证 IPv4 与可用的 IPv6 Binding 响应，再检查 `/metrics` 聚合计数
   增长。不要在验证输出中记录原始公网地址。

unit 以 `User=sovrel-stun` 运行，启用 `NoNewPrivileges`、`ProtectSystem=strict`、
`ProtectHome`、私有 `/tmp`/设备、空 capability 集、`AF_INET`/`AF_INET6`、
`TimeoutStopSec=10`、`Restart=on-failure`、`StartLimitBurst=5` 和 `MemoryMax=128M`；
没有 `StateDirectory` 或可写路径。`SIGTERM` 会关闭 UDP 与回环健康端口；systemd 重启后
重新绑定配置端口并清空内存计数/限流桶，不存在需要恢复的地址映射、会话或文件状态。

升级步骤：

1. 校验新 release 的提交/文件哈希与测试结果，在独立目录运行
   `server.mjs --check-config` 和单元测试。
2. 安装新 release 目录，原子切换 `/opt/sovrel-stun/current`。
3. `systemctl restart sovrel-stun`，验证 `/readyz`、稳定日志、IPv4/IPv6 Binding 响应和
   丢包指标；确认旧进程已释放端口。
4. 若失败，把 `current` 切回上一 release 并重启；配置 schema 不兼容时应恢复匹配版本的
   配置，不能强行使旧代码解析新字段。升级/回滚不修改 DNS、Tunnel 或 Relay 配置。

## 8. 防火墙与公网入口

防火墙只应按实际部署配置：

- 在预定的公网接口/地址上允许 **UDP 3478（或配置的 STUN 端口）入站**；IPv4 与 IPv6
  规则分别核对。
- 不开放 TCP 3478，不开放 TCP 9641；健康端口保持回环访问。远程监控应使用本机
  Prometheus/日志采集或受控 SSH 隧道，而不是把健康端口绑到公网。
- 防火墙/NAT/负载均衡必须保留客户端源 IP/端口。若入口执行 SNAT、四层代理或用户态
  端口转发，STUN 返回的是代理地址，不能宣称直连映射可用。
- 不启用 TURN 端口 `3479`，不改现有 Cloudflare Relay/HTTP Tunnel、DNS 记录或证书。
- 在隔离主机完成实际 UDP 入站、出站回包、IPv4/IPv6 与日志隐私检查前，不要声称
  “生产可用”或“已优化直连”。

## 9. 本地与隔离验证

自动化测试位于 `deploy/p2p/stun/tests/`：

```bash
node --test \
  deploy/p2p/stun/tests/config.test.mjs \
  deploy/p2p/stun/tests/protocol.test.mjs \
  deploy/p2p/stun/tests/rate-limiter.test.mjs \
  deploy/p2p/stun/tests/service.test.mjs \
  deploy/p2p/stun/tests/deploy-contract.test.mjs
```

测试只在 `127.0.0.1`/`::1` 临时端口运行，不开放公网端口。覆盖：

- IPv4 与可用时的 IPv6 `XOR-MAPPED-ADDRESS` 地址/端口观测和 32/44 字节固定响应；
- 畸形头、错误长度/cookie、截断属性、超量属性/超长请求、comprehension-required 属性
  和 TURN Allocate 等非 Binding 消息的静默丢弃与稳定计数；
- 请求属性不回显、固定响应上限与放大比例守卫；
- 全局/每源 token bucket、按源 IP 聚合、有界表与 TTL 回收；
- `/healthz`、`/readyz`、`/metrics`、方法/路径拒绝和 IPv6 回环健康检查；
- 正常停止后端口释放、同配置重启恢复以及计数/限流状态清空；
- CLI 配置检查、健康检查、失败错误码和日志中无地址/路径/transaction ID。

本次工作区验证证据（不替代公网验证）：

- Windows 10.0.26300 x64、PowerShell 7.6.11、Node `v24.13.0`：上述 5 个测试文件
  全部通过；IPv4
  `127.0.0.1` 与 IPv6 `::1` 环回均完成真实 UDP 构造/解析/响应验证。
- WSL Ubuntu 24.04、systemd `255`：`systemd-analyze verify` 对原 unit 仅报告 WSL 缺少
  `/usr/bin/node`；仅替换 Node/install-path 占位做语法检查后无告警通过。
- 未执行、也不得据此声称：公网 IPv4/IPv6 可达性、家庭 NAT/CGNAT、跨运营商、企业
  UDP 阻断、防火墙源地址保持、容器/NAT 入口、真实 iPhone/Android、Windows Gateway
  直连或延迟/质量切换。它们由后续真机/验收 Issue 完成。

## 10. 故障诊断

| 现象 | 检查 |
| --- | --- |
| systemd 启动立即失败 | 查稳定 `code`：`absolute_config_path_required`、`config_json_invalid`、`invalid_*`、`udp_bind_failed`、`health_bind_failed` |
| `/readyz` 503 | 某个 UDP listener 未绑定、进程正在退出或 socket 故障；查 `journalctl -u sovrel-stun` 的稳定错误码 |
| UDP 无响应 | 先确认是目标 ports 中的 UDP 端口、防火墙已放行、报文是合法 Binding Request 且未被限速；查 `dropped_total`/`rate_limited_total` |
| 返回地址像宿主机/网桥 | 入口做了 SNAT、端口转发或代理；改为保留源地址的直接路由，不能把错误地址用于直连 |
| 健康端口外网不可达 | 这是预期行为；不要把 `health.host` 改为公网。使用本机采集或受控隧道 |
| 重启后计数归零 | 预期行为；服务无持久状态，重启会清空指标与限流桶 |

诊断时不要降低日志隐私或开启长期原始地址抓包。先采集聚合指标、稳定错误码和隔离
环回复现结果。
