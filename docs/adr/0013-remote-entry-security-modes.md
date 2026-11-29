# ADR 0013：远程入口安全模式与配对边界

- 状态：Accepted
- 日期：2026-11-30

## 背景

工作台的 Windows App 是首发形态，网页端随后承担远程和移动访问。当前
`ch_session` 是 HttpOnly、SameSite=Lax 的会话 Cookie；本地 loopback 开发、
Tailscale/自管隧道和未来 Relay 的暴露边界不同。设备配对目前只是已登录用户
创建的短期 intent，不应被误认为登录凭据。

## 决策

1. **区分两种安全模式**
   - `loopback-dev`：Gateway 仅绑定 loopback；允许本地 HTTP 开发和 Edge smoke。
     不把该模式当作公网部署安全证明。
   - `remote-secure`：Gateway 通过 HTTPS 或受信任的自管隧道暴露；必须启用
     `Secure` Cookie、CSRF 防护、严格 CSP 和明确的公开入口描述。
2. **配对短码不直接登录**
   - 配对 intent 只证明当前用户请求了配对；
   - 消费短码必须经过独立的设备确认、授权范围、密钥绑定和审计；
   - 在这些合同完成前，`consumePairingIntent` 不创建 session、不设置 Cookie、
     不授予 Host 或 Provider 权限。
3. **变更请求的 CSRF 边界**
   - 所有依赖 Cookie 的跨设备写请求都必须使用服务端生成的 CSRF token，并通过
     专用 header 提交；
   - token 缺失、错误、过期或来源不符合策略时 fail closed；
   - WebSocket 继续使用会话 Cookie/Origin 鉴权，不把 CSRF token 当作 WebSocket
     的替代认证。
4. **能力描述先于能力开放**
   - `GET /api/auth/remote-entry` 继续只读描述 bind、Cookie、CSRF、CSP 和
     Relay 状态；
   - UI 只能在 descriptor 明确声明后显示远程写操作，不根据 URL 或配对状态猜测。

## 后续验收

- 为 `remote-secure` 增加 feature-gated CSRF middleware；
- 覆盖缺失/错误 token、same-origin、跨来源、loopback 回归和 WebSocket 鉴权；
- 明确 HTTPS 终止位置后再启用 Secure Cookie、CSP 与 HSTS；
- 完成设备密钥绑定和授权撤销前，不把 pairing code 接入远程登录。

## 影响

这会让远程登录、移动端写操作和 Relay 继续保持显式未完成状态，但避免把
当前只读配对元数据或未配置的 Cookie/CSRF 形态误报为安全远程入口。
