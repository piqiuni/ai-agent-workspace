# ADR 0012: Delegation Provider and Host Executor Boundaries

- Status: Accepted
- Date: 2026-11-29
- Work package: WP8 / WP9

## Context

委派任务同时包含两类问题：由哪个 Provider 解释并执行任务，以及任务在哪台
Host、哪个已验证 Workspace 和哪个 Worktree 中运行。把这两类问题绑定到 ACP、
任意 SSH 命令或 PTY，会让 Gateway 依赖某一种 server/runtime，并且无法可靠
表达取消竞态、断线后的未知结果和权限边界。

当前 fixture executor 只用于确定性 Worktree 验收，不请求模型，也不代表真实
Provider 委派已经完成。SSH 的一次性命令 runner 也不等于可恢复的远程任务
执行器。

## Decision

1. 委派选择拆成三个维度：`ProviderAdapter × HostExecutor × policy`。
   `ProviderAdapter` 负责 Provider 语义；`HostExecutor` 负责 Host、已验证
   Workspace/Worktree、身份、超时、取消和资源边界；Hub/Orchestrator 负责
   任务状态、依赖、幂等和人工确认。
2. Provider 原生结构化 API/CLI adapter 优先。ACP 只是可选的 Provider
   adapter；它不是跨主机传输协议，不要求每台机器自托管 ACP server。跨主机
   RPC 必须经过 Gateway 自己的版本化协议。
3. PTY 只作为明确标注的人机兼容路径。PTY 事件是 `opaque_terminal`，不能从
   屏幕文本推断完成、审批或验收，也不作为自动调度的主路径。
4. 最小 ProviderAdapter 合同包括：
   `descriptor`、`start`、`events`、`cancel` 和 `collect`。能力未知时必须
   fail closed；Provider 原生 run ID 与幂等键用于区分重试，断线后禁止盲目
   重放。
5. HostExecutor 请求只携带执行 ID、Workspace/root 身份摘要、生成的
   Worktree/branch、白名单 profile ID、受限任务载荷、policy、deadline 和
   cancel epoch。Host 端必须重新验证 Host/Workspace/root containment；
   Gateway 不接受调用方任意 command、cwd 或 env。
6. 持久状态至少包含
   `queued → dispatching → running → cancel_requested → terminal`。只有
   Provider 的显式终态事件或 Host 确认退出才能结算成功/取消；断线、超时、
   Gateway 重启或取消竞态在无法确认时必须进入 `outcome_unknown`，不得自动
   replay。
7. 每次可写执行使用独立 Worktree/branch；source checkout 永不作为 cwd。
   `readonly` 不得产生写操作；`workspace`/`full` 仍不是操作系统沙盒，只有
   经过单独批准的 Host sandbox 才能声明更强隔离。
8. Gateway 只接收有界、脱敏的结构化结果、状态和 artifact 引用。patch、日志
   和摘要均有限额；Review/apply 仍需要人工确认。

## Consequences

- WP8.3a 先实现内部 adapter/backend TypeScript 合同、运行状态 CAS 和 fake
  adapter 竞态测试，不接 ACP、不启动真实模型、不开放任意 SSH command。
- 之后先做单机 Codex native structured adapter，再通过 HostExecutor RPC 做
  WSL Tier-1，最后才做真实开发机 Tier-2；ACP 只有在成本/能力对比后才引入。
- 取消接口表示“请求取消”，不是立即结算。只有观察到 runner 退出或 Provider
  终态，UI 才能显示 canceled；否则必须显示 unknown 并阻止重放。
- 现有 fixture executor、Worktree receipt 和 acceptance profile 元数据继续
 作为测试与审查边界，不能宣传为真实多 Agent 执行已完成。

## Rejected Alternatives

- 让 ACP server 充当所有 Provider、Host 和传输的统一核心：上游迭代快、代码面
  大、部署与故障域扩大，且无法替代跨主机安全传输。
- 直接把任意 CLI argv 包装进 SSH `runRemoteAsync`：无法确认远端进程终止、
  断线后的结果和重连查询，也容易把 cwd/env/凭据边界交给调用方。
- 用 PTY 屏幕抓取推断完成或审批：语义不稳定，且与共享 TUI/结构化客户端的
  owner、approval 和 reconnect 状态不一致。
