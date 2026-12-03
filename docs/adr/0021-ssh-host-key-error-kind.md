# ADR 0021: SSH host key failures use a distinct errorKind

- Status: Accepted
- Date: 2026-12-03
- Work package: WP4.6c

## Context

WP4.6c 需要把 SSH 认证失败、Host key 失败和普通网络不可达区分开。现有
`HostStatus` 只有 `unknown | online | offline | auth-required`，扩展生命周期
状态会同时改动数据库约束、Host 事件和所有 UI 状态分支；而 `errorKind` 已经
是可加的稳定失败词汇，适合承载更细的失败原因。

## Decision

在 `ProbeKind` / `HostErrorKind` 中新增 `host-key`。未知、变更或验证失败的
SSH host key 返回固定错误 `ssh host key verification failed`；Host 生命周期
状态仍记为 `auth-required`，因为用户需要先修复信任关系，且现有状态契约无需
扩展。普通认证失败继续返回 `auth-required` 和固定
`ssh authentication failed`。

stdio proxy 与 managed-websocket SSH 都只在内存中保留有界 stderr 尾部用于
分类，移除 ANSI 后匹配固定 OpenSSH 文本。原始 stderr、用户名、Host、路径
和 token 不写入数据库、日志或浏览器响应。

## Consequences

- Host probe、Host 列表/详情、审批收件箱和双语 UI 能显示 host-key 专用提示。
- 不新增 Host 状态值，不改数据库 schema，也不引入自动重试或写操作重放。
- 未知 `errorKind` 的旧消费者仍可按字符串透传；本 ADR 只增加一个可加值。

## Provider probe extension

`ProviderProbeErrorKind` 复用同一组 `auth-required` / `host-key` 值。SSH 认证或
Host key 被拒绝时，Provider 探测保持 `availability: "unknown"`，只返回固定的
`ssh authentication failed` / `ssh host key verification failed`，不执行
`login status` 后续探测，也不会把 Provider 标为 available。Gateway 自身缺少
`ssh` 可执行文件归为 `internal`，网络、DNS、拒绝连接继续归为 `unreachable`。
Config inventory 只透传稳定 `errorKind`，原始 stderr 仍不离开探测模块。
