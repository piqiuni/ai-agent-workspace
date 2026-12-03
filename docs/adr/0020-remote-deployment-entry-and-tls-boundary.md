# ADR 0020: 远程部署入口与 TLS 边界

- Status: Accepted
- Date: 2026-12-03
- Work package: WP5.6

## Context

网页端是手机和远程访问的唯一入口。ADR 0018 已让非 loopback bind 强制
`remote-secure`，全局发送 CSP，并让 `ch_csrf` 的 `Secure` 属性跟随实际请求
协议。仍需回答的是：Gateway 允许通过哪些真实入口暴露、TLS 终止在哪一层、
Cookie 属于哪个 origin/path，以及哪些部署形态明确不支持。

当前实现是 HTTP-only Gateway：它不监听 TLS，不生成证书，不配置 HSTS，也不
创建 Relay 或自动打开公网端口。`HOST` 默认 `0.0.0.0`，桌面 App 通常显式
bind `127.0.0.1`。把“Gateway 可被访问”与“Gateway 已安全暴露到公网”混为
一谈会造成错误的安全承诺。

## Decision

### 1. 支持的部署形态

| 形态 | bind | 传输 | 定位 | 状态 |
| --- | --- | --- | --- | --- |
| loopback dev | `127.0.0.1` / `::1` / `localhost` | HTTP | 桌面本机、Edge smoke | 支持 |
| LAN HTTP | 非 loopback（通常 `0.0.0.0`） | 明文 HTTP | 可信局域网内的手机临时访问 | 有条件支持 |
| HTTPS reverse proxy | 任意，建议 loopback | 代理终止 TLS | nginx/Caddy 等自管反向代理 | 支持 |
| HTTPS tunnel | 任意，建议 loopback | 隧道终止 TLS | Tailscale Funnel、Cloudflare Tunnel 等 | 支持 |
| Relay | 不适用 | 不适用 | 产品内置中转 | 不支持，不由本切片引入 |

LAN HTTP 是明确允许但高风险的模式：它让手机无需证书即可登录和写操作，
CSRF 仍强制，`ch_csrf` 不带 `Secure` 因而浏览器不会丢弃；但会话本身没有
传输机密性。它只适用于受信任的家庭/办公室 LAN、受防火墙约束的临时网络，
不能作为公网部署方式。

HTTPS reverse proxy/tunnel 是公网或跨网访问的推荐形态。Gateway 只提供
HTTP；TLS 终止器负责证书、HSTS、访问日志和边缘限流。隧道必须转发
WebSocket upgrade，并保留 `Host` 与 `X-Forwarded-Proto: https`。
如果 Gateway bind loopback（推荐），必须显式设置
`CODEX_HUB_REMOTE_SECURITY_MODE=remote-secure`；loopback 默认仍是
`loopback-dev`，不会因为前方出现 HTTPS 代理头而自动升级安全模式。

不支持：内置 Relay、自动公网暴露、自动签发/轮换证书、在一个开关里“启用
公网访问”、在 Gateway 内部终止 TLS。本切片不新增任何入站监听或端口转发。

### 2. 入口路径：独立 origin，不支持 Hub path-prefix

Hub 前端和 API 使用根相对路径：`/assets/*`、`/api/*`、WebSocket upgrade
路径也以 `/` 为基准。`ch_session` / `ch_csrf` 没有 `Domain` 属性且
`Path=/`，因此是 host-only、全站路径 Cookie。

- **支持专用 hostname / 子域名**：例如 `https://hub.example.com/`。
  Cookie 只属于该 host，不会带到 `example.com` 的其他应用。
- **不支持把 Hub 挂在同一 origin 的路径前缀下**：例如
  `https://example.com/hub/`。除非代理完整重写 HTML、JS、API 与 WebSocket
  路径，否则首屏资源、登录和终端都会落到父 origin。路径前缀还会让
  `Path=/` 的 Hub Cookie 暴露给同一 origin 的其他应用。
- `/svc/<id>/` 是服务预览的内部 path-prefix，不属于 Hub 部署入口，不能据此
  声称 Hub 支持路径前缀部署。

### 3. Cookie 与 CSRF

- `ch_session`：`HttpOnly`、`SameSite=Lax`、无 `Domain`、`Path=/`，当前始终
  非 `Secure`。HTTPS 终止不会自动改写该属性；descriptor 必须继续报告
  `secureCookie: false`，Settings 必须显示会话 Cookie 非 Secure 的警告。
- `ch_csrf`：double-submit cookie/header。`Secure` 仅在实际请求为 HTTPS 或
  代理提供 `X-Forwarded-Proto: https` 时设置，因此纯 HTTP LAN 仍可完成
  `/api/auth/csrf` 与写请求。
- 依赖 Cookie 的 mutating 请求必须同时携带 `ch_csrf` 与
  `X-CSRF-Token`；Bearer Agent 请求和无 session cookie 的请求保持既有豁免。
- `Origin` 必须与当前 `Host` 同源（协议采用代理提供的 http/https），跨源
  写请求返回 `403 csrf_origin_rejected`。
- 反向代理不得改写 Cookie 的 host，不得把多个应用合并到同一 Cookie 作用域，
  不得把 `Authorization: Bearer` 或登录密码放进 URL/query。

### 4. CSP

`remote-secure` 下每个 Gateway HTTP 响应带全局 CSP：

```
default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:; font-src 'self' data:;
connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'self';
form-action 'self'; object-src 'none'
```

不允许 `unsafe-eval`，不增加 inline script。`style-src 'unsafe-inline'` 仅因
首屏主题、React 动态样式和 xterm 依赖内联样式而保留。代理/隧道不得注入
inline script、改写 CSP，或用不同 origin 提供前端而不重写 `connect-src`。
`/svc` 代理响应同样受该策略约束；上游若依赖 inline script，属于上游兼容
问题，不能通过放宽 Gateway CSP 解决。

### 5. HSTS 与 forwarded proto

- Gateway 不发送 `Strict-Transport-Security`。只有 TLS 终止器知道证书覆盖范围
  和所有子域是否都支持 HTTPS；HSTS 必须由代理/隧道设置。
- 推荐 `Strict-Transport-Security: max-age=31536000; includeSubDomains`，但仅
  在所有子域都已 HTTPS 时启用 `includeSubDomains`，且不要对纯 HTTP LAN 设置。
- 代理必须保留 `Host`、发送 `X-Forwarded-Proto: https`，并转发 WebSocket
  upgrade。缺失该 header 时 Gateway 仍会认为请求是 HTTP，`ch_csrf` 不会带
  `Secure`，descriptor 也不会声称 HTTPS。
- Gateway 当前没有配置 Express `trust proxy`，因此 `req.protocol` 仍来自本地
  socket；descriptor 的 `trustedProxies` 报告这一事实。`forwardedProto` 是
  “观测到的代理声明”，只用于 Cookie/Origin 策略和只读姿态描述，不授权
  任何请求。

### 6. 只读部署边界 descriptor

`GET /api/auth/remote-entry` 升级为 `remote-entry-v2`，新增 `boundary`：

```ts
type RemoteEntryBoundary = {
  deploymentMode: 'loopback' | 'lan-http' | 'https-proxy' | 'tunnel' | 'unknown';
  bindMode: 'loopback' | 'non-loopback';
  scheme: 'http' | 'https' | 'unknown';
  forwardedProto: 'http' | 'https' | null;
  trustedProxies: boolean;
  csrfEnforced: boolean;
  cspSet: boolean;
  secureCookie: boolean;
};
```

`deploymentMode` 由服务端 bind 分类、socket 协议和规范化后的
`X-Forwarded-Proto` / `X-Forwarded-Host` 推导，不接受 query/body 输入。它
描述当前请求的入口，不是全局授权状态：

- `loopback`：loopback bind 且请求为 HTTP。
- `lan-http`：非 loopback bind 且请求为明文 HTTP。
- `https-proxy`：HTTPS 由前置代理/隧道终止；没有可识别的边缘 hostname。
- `tunnel`：HTTPS 代理同时提供 `X-Forwarded-Host`，表明请求经过外部边缘
  hostname。这只是观测分类，不区分具体隧道厂商。
- `unknown`：缺少可解析的协议，或无法形成可信分类。

`trustedProxies` 为 false 时，`forwardedProto` 仍是观测值，不得被 UI 描述为
“已认证代理”。descriptor 不输出原始 header、Cookie 值、密钥或证书。

## Threat model: plain HTTP LAN

前提：攻击者与用户在同一 LAN，或能被动/主动介入该网络；Gateway 使用
`remote-secure`，CSRF 与 CSP 已启用。

| 威胁 | 影响 | 现有缓解 | 残余风险 |
| --- | --- | --- | --- |
| 被动嗅探 | 窃取 `ch_session`、`ch_csrf`、Bearer token、请求体 | 无传输加密 | 攻击者可重放会话，CSRF 不能阻止会话劫持 |
| 主动 MITM | 篡改 HTML/JS、注入登录页、窃取密码 | CSP 限制脚本来源，但不验证传输来源 | 必须使用 HTTPS 或受信任网络 |
| 跨源写请求 | 借用用户 Cookie 修改状态 | CSRF double-submit + Origin 检查 | 同源恶意页面仍可读 DOM/发起请求 |
| DNS/ARP 欺骗 | 把用户导向伪造 Gateway | 无 | 使用固定 IP/可信 DNS 或隧道 |
| URL 泄露 | 密码、token 进入日志/Referer | `Referrer-Policy: no-referrer`；登录不使用 URL 凭据 | 仍禁止把凭据放入 query |

LAN HTTP 不是“远程安全模式已开启”的同义词：它只保证 CSRF/CSP 的浏览器
边界，不保证机密性、身份真实性或抗篡改。公网、共享 Wi-Fi、访客网络和
云主机默认公网 IP 都不应使用该模式。

## Operator checklist

1. **优先 loopback + 前置 TLS**：桌面或服务器上 bind `127.0.0.1`，显式设置
   `CODEX_HUB_REMOTE_SECURITY_MODE=remote-secure`，再由
   nginx/Caddy/Tailscale Funnel/Cloudflare Tunnel 终止 TLS。
2. **专用 hostname**：使用独立子域名或专用端口 origin；不要把 Hub 挂在
   现有应用的路径前缀下。
3. **代理头**：保留 `Host`，发送 `X-Forwarded-Proto: https`，转发
   `Upgrade`/`Connection` 以支持 WebSocket，关闭会截断 SSE/长连接的缓冲。
4. **HSTS**：由 TLS 终止器发送；确认所有子域 HTTPS 后才使用
   `includeSubDomains`。
5. **LAN HTTP 例外**：仅在可信 LAN、防火墙限制来源、无公网 IP 时临时使用；
   确认 Settings 显示 `LAN HTTP` 和会话 Cookie 非 Secure 警告。
6. **验证姿态**：登录后读取 `/api/auth/remote-entry`，确认
   `boundary.deploymentMode`、`csrfEnforced`、`cspSet`、`secureCookie` 与预期
   一致；HTTPS 下确认 `ch_csrf` 带 `Secure`，CSP 无 violation。
7. **不暴露 8060**：不要把 Gateway 的 HTTP 端口直接映射到公网；不要用
   URL 传递密码或 Bearer token。
8. **凭据与备份**：使用强 `CODEX_HUB_SECRET`、独立管理员密码，备份
   `data/secret.key` 与数据库；更换入口后重新检查 Cookie 作用域。

## Consequences

- Settings 的 Remote entry 区域显示当前请求的部署模式，并明确“公网访问需要
  前置 TLS 反向代理或隧道”；没有伪造的“启用公网访问”开关。
- LAN HTTP 继续可用，但 descriptor 与文案不再把它描述成安全远程部署。
- 子域名部署得到明确支持；Hub path-prefix 明确不支持。
- HSTS、证书、边缘限流由代理/隧道负责；Gateway 不声称已提供这些能力。

## Acceptance Gates

1. descriptor 单测覆盖 loopback、LAN HTTP、`X-Forwarded-Proto: https`、隧道
   forwarded-host 和 unknown。
2. Settings 中英双语显示当前模式和唯一公网动作；无新增按钮或假开关。
3. `remote-secure` 下 CSP 与 CSRF 行为不变，不出现 `unsafe-eval`。
4. 现有 WLAN HTTP smoke 断言 LAN 模式、非 Secure 会话 Cookie、CSRF 写请求和
   0 CSP violation。
5. 文档明确 Relay、自动 TLS、自动公网暴露不支持。
