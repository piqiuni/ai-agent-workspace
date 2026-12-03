# ADR 0018: 远程入口安全姿态（非 loopback 强制 remote-secure）

- Status: Accepted
- Date: 2026-12-04
- Work package: WP5

## Context

CLI Gateway 默认 bind `0.0.0.0`，但旧配置只有显式设置
`CODEX_HUB_REMOTE_SECURITY_MODE=remote-secure` 才启用 CSRF；默认
`loopback-dev` 会让局域网/隧道访问处于“可登录但无 CSRF”的状态。移动端
需要直接通过非 loopback HTTP 访问，同时不能把默认部署变成裸奔。

## Decision

1. 有效安全模式由 bind host 推导：`127.0.0.1`、`::1`、`localhost` 可保持
   `loopback-dev`；`0.0.0.0`、`::`、空 host 或具体外部地址一律强制
   `remote-secure`，环境变量不能退回不安全模式。
2. remote-secure 下所有 HTTP 响应设置 CSP：
   `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline';`
   `img-src 'self' data: blob:; font-src 'self' data:;`
   `connect-src 'self' ws: wss:; frame-ancestors 'self'; base-uri 'self';`
   `form-action 'self'; object-src 'none'`。
   首绘主题脚本外置为同源 `/theme-boot.js`，不使用 inline script。
   `style-src 'unsafe-inline'` 保留，因为首屏主题、React 动态样式和 xterm
   依赖内联样式；不引入 `unsafe-eval`。
3. CSRF 采用 double-submit cookie/header：`ch_csrf` 的 `Secure` 属性跟随
   实际请求协议（HTTPS 或 `X-Forwarded-Proto: https` 才 Secure），纯 HTTP
   LAN 仍可用；`ch_session` 继续 `HttpOnly`、非 Secure，并在 descriptor 中
   明确警告。Bearer Agent 请求和无 session cookie 请求保持豁免。
4. 远程入口 descriptor 只读报告真实 `csrf.status`、`csp.status` 与策略，
   不提供 bind 控制、配对、Relay 或自动暴露能力。

## Consequences

- CLI 默认 `HOST=0.0.0.0` 不再静默无 CSRF；桌面 Gateway 仍 bind
  `127.0.0.1`，本地开发路径不变。
- 移动端可经 LAN HTTP + 登录 + CSRF 双提交使用；生产部署仍应使用 HTTPS
  隧道/VPN，避免明文 session cookie。
- CSP 会覆盖 `/svc` 代理响应；若代理服务依赖内联脚本，需要后续按服务边界
  单独处理。

## Acceptance Gates

1. loopback 默认与显式 remote-secure、非 loopback 强制 remote-secure 单测。
2. remote-secure 下 CSP 存在且不阻断首屏、资产、WS/xterm；0 CSP violation。
3. CSRF：无 token 403、`/auth/csrf` 200、cookie+header 写请求成功；origin
   不匹配 403；HTTP 的 `ch_csrf` 不带 Secure，HTTPS 带 Secure。
4. 真实 WLAN HTTP 地址（非 loopback）完成首屏、登录、CSRF 与写请求。
