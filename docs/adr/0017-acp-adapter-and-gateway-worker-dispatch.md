# ADR 0017: ACP Adapter 与 Gateway 托管 Worker 调度边界

- Status: Accepted
- Date: 2026-12-03
- Work package: WP3.7 / WP8.8

## Context

Codex 的原生 `app-server` 链路已经覆盖结构化 turn、审批、owner、SSH PTY 和
observer；这些语义不应为了统一协议而被重写。AGY 目前使用原生 conversation ID
和 stream-json；其他 CLI 正在暴露 ACP（Agent Client Protocol）结构化流、权限
请求和上下文元数据。若把 ACP 直接塞进现有 Codex adapter，会让两个协议的生命
周期、审批归属和错误语义互相污染。

WP8 已有 `delegation_runtime_runs`、HostExecutor 和 ProviderAdapter 合同，但生产
Host 尚未发布可信 capability evidence，supervisor 没有显式启动/停止生命周期，
legacy `delegation_runs` 与 structured runtime 仍有双状态机风险。用户需要 Gateway
托管 `codex exec` Worker、横向 Worker Tab、结构化 `result.md`、预算熔断和上下文
水位；同时明确不做自定义 Handoff，完全保留各 CLI 原生上下文机制。

本 ADR 固定三个边界：Codex 保持原生 `app-server`；`agy` 与其他 CLI 走通用
`AcpProviderAdapter`；Gateway 托管 Codex Worker 时只观察和调度原生运行，不接管
或改写 CLI 上下文。

## Decision

### 1. Codex 原生链路冻结

1. Codex 会话继续使用现有 `app-server`、rollout、owner/CAS、审批和 PTY 路径。
   ACP 不得替换、包一层假 ACP，或把 `thread/start` / `turn/start` 重新映射为
   delegation runtime。
2. Codex 的原生 `/`、`@`、审批和输入所有权仍由 Codex 解释。工作台只做显式能力
   门禁和透传，不伪造命令目录、不重写上下文。
3. 新增 ACP 代码只能以独立 adapter 存在；Codex 回归测试、SSH PTY、审批重放和
   owner 测试不得因 ACP 下降。

### 2. `AcpProviderAdapter` 只属于 Gateway Adapter 层

1. ACP 客户端在 Gateway 内实现两种 transport：本机 stdio 与 SSH 远端 stdio。
   SSH 只复用 Host 配置中的连接方式，不要求开发机开放入站端口，也不把 ACP
   当作跨主机传输协议。跨主机仍走 Gateway/Hub 自有协议。
2. 浏览器不提交 command、cwd、env、SSH 参数或原始 stdin。所有 ACP 启动参数由
   Host、verified Workspace、Provider 配置和服务端策略派生；输入帧有大小、深度、
   超时和取消上限。
3. 每种 ACP Provider 必须有版本化 descriptor 和能力 inventory。未知方法、缺失
   字段、协议版本漂移、未通过 schema 校验或 transport 断线时 fail closed；断线
   显示 `outcome_unknown`，不得当作成功或自动重放。
4. 首批只接原生 `agy acp`。Gemini CLI、OpenCode、Cursor CLI、Copilot CLI 和
   `claude-agent-acp` 只预留显式注册位；没有验证 descriptor 的 adapter 默认禁用，
   不静默探测、不自动出现在可写 Provider 列表。
5. ACP 结构化 update、审批/权限请求、取消和终态必须映射为产品自己的有界事件
   投影。原始 JSON-RPC/stdout、绝对路径、进程参数和凭据不返回浏览器。

### 3. Gateway 托管 Codex Worker

1. Worker 只运行 Gateway 本机或受控 Host 上的 `codex exec` 子进程；每个 run 有
   独立任务目录、进程组和 stdout 文件，文件位于 `CODEX_HUB_DATA` 下的受控目录。
   stdout 不得整段塞进 HTTP 响应、SSE 或日志。
2. Worker 使用右侧受控 Inspector 面板（不是主会话 Tab）读取有界增量输出和状态；
   用户可停止、取消和回收进程。原始 stdout 文件路径不暴露给浏览器，只提供脱敏、
   截断后的读取通道。
3. 结束生成版本化 `worker-result-v1` 的 `result.md`，固定包含：

   ```text
   status: succeeded | failed | canceled | outcome_unknown
   changed_files: [...]
   commands: [...]
   tests: [...]
   failure_reason: string | null
   tokens_used: integer | null
   summary:
   <bounded summary>
   ```

   `tokens_used` 只从 CLI 尾部 `tokens used` 解析；缺失时为 `null`，不扫描对话
   估算，也不填 0 冒充。原始 `codex exec -o` 文本只作为 summary 素材，由 Gateway
   归一化写入该 schema；解析失败即拒绝，不猜测缺失字段。
4. Worker 只负责执行和收集证据，不自动 merge、不自动运行全局验收、不修改用户
   的真实 checkout。`readonly` 委派使用 `-s read-only`；`workspace/full`
   委派必须先在受控目录创建独立 Git Worktree/branch，再在该 worktree 内使用
   `workspace-write`。local checkout 落在 `CODEX_HUB_DATA/delegation-worktrees`；
   POSIX SSH checkout 落在 `<home>/.ai-agent-workspace/delegation-worktrees`
   （无 home 时 `/tmp/aiaw-worker-worktrees`）。非 Git Workspace 与 WS/Agent
   明确回退 `read-only` 并在 Inspector 标记，不静默伪称可写。
5. 可写 Worktree 在 Worker 终态后保留供人工审阅；只能通过显式
   `DELETE /api/delegations/:id/worker/:executionId/worktree` 清理。清理必须
   重新校验 Host/Workspace/verified root，路径由 execution id 派生，二次清理
   返回 `already_cleaned`。
6. 委派可绑定来源对话（`sourceHostId` / `sourceSessionId`）。Worker 摘要只能
   作为该对话的一条 user message 回注；不复制 Worker 上下文、不伪造 CLI
   resume，也不把原始 stdout 写入主对话。
7. Worker 写权限由服务端策略固定：`readonly` 拒绝 dispatch；`workspace/full`
   只有在独立 Worktree 存在时才使用 `workspace-write`，任何权限都不会映射为
   `danger-full-access`；缺少 Worktree 时明确标记 read-only fallback。同一
   Workspace 可并行多个隔离 Worker，Host=2 / global=4 继续约束。

### 4. 调度模式与 supervisor 生命周期

1. 默认模式是“一键半自动门禁”：每个 dispatch 需要用户显式确认，确认只授权一次
   运行；未确认的任务永远不会启动进程。
2. “托管连续调度”必须由用户显式开启，并配置预算：最大并行 Worker 数
   （`maxWorkers`）、最大累计运行数（`maxRuns`）、最大累计 Token、最大墙钟时长。
   任一预算耗尽时停止新 dispatch、保留已有 run 的取消入口和审计
   状态，不静默续跑。
3. supervisor 只驱动 `delegation_runtime_runs`，单一真源；新路径不再写 legacy
   `delegation_runs`，旧表只保留读取兼容。启动时必须显式调用
   `recoverAbandonedDelegationRuntimeRuns()`，shutdown 必须有界调用
   `stopDelegationSupervisor()`。
4. Gateway 重启或强杀后，dispatching/running 运行标为 `outcome_unknown`；不重放、
   不重复占用配额。委派存储拆分到 `server/src/db/delegations.ts` 时保持 `db.ts`
   barrel 兼容。

### 5. 上下文水位与成本归因，不做自定义 Handoff

1. 不实现自定义 Handoff、上下文复制、隐式摘要或跨 CLI 上下文改写。每个 CLI 的
   原生 resume/context 机制保持原样。
2. 上下文体积、步数和 Token 只来自 Provider 协议元数据或 CLI 原生输出。不可得
   时显示 `unknown`，不通过扫描 transcript 估算。
3. Tab/顶栏只显示轻量水位提示：`>300k` 和 `>400k` 进入平台期变色提醒；对话级
   成本归因面板显示来源、模型、Token 与预算状态，不把成本写回 Provider 上下文。

### 6. 输出防火墙

1. Worker stdout、ACP 事件和错误信息统一经过大小上限、深度上限、绝对路径脱敏和
   凭据模式过滤；原始文件权限仅当前 Gateway 用户可读。
2. 日志不记录完整 prompt、原始 stdout、SSH 私钥、Cookie、token 或环境变量。
3. 需要人工排查时只显示 run ID、阶段、退出码、有界摘要和可下载的脱敏证据。

## Non-goals

- 不把 Codex 改写成 ACP Provider。
- 不实现自由群聊、网状 Agent 通信或通用工作流编排。
- 不把 ACP 当作跨主机传输层，也不新增 Relay。
- 不自动 merge、自动 push、自动清理用户分支或自动执行全局 E2E。
- 不做自定义 Handoff，不接管 CLI 的原生上下文。
- 不在本阶段开放所有 Provider 写权限或自动发现未验证 CLI。

## Consequences

- ACP 与 Codex 是两条独立、可分别关闭的 adapter 路径；任何一条协议漂移都不会
  污染另一条。
- Gateway 需要新增 worker 文件生命周期、进程回收、预算账本和输出防火墙测试；
  这些成本换来可审计的托管执行，而不是把 shell 暴露给浏览器。
- 半自动门禁默认开启会增加一次人工确认，但避免无人值守的连续执行失控。
- 上下文水位依赖 Provider 元数据；协议不提供时用户会看到未知，而不是看似精确
  的估算。

## Acceptance Gates

1. ACP local/SSH fixture 完成 `initialize → session/new → prompt → update →
   cancel/terminal`，浏览器无 raw stdio、进程参数、绝对路径或凭据。
2. `agy acp` 至少一条隔离会话完成 prompt、审批、取消，并返回协议暴露的
   steps/context；缺失字段为 `unknown`。
3. Codex 既有 app-server/审批/owner/PTY 回归全绿，ACP 未参与 Codex 路径。
4. Worker run 的 stdout 有界、落盘隔离、进程可回收；`result.md` 通过 golden test，
   `tokens used` 只解析不估算。
5. 默认模式未确认 dispatch 零进程；连续模式预算熔断可观察，重启后无重放。
6. 1440×900 与 390×844 的 Worker Inspector、水位提示和成本面板无溢出、无 pageerror。

## References

- [ADR 0003a: Provider capability and native slash boundary](0003a-provider-capability-and-native-slash-boundary.md)
- [ADR 0006: Remote Codex PTY shared transport](0006-remote-codex-pty-shared-transport.md)
- [ADR 0012: Delegation provider executor boundaries](0012-delegation-provider-executor-boundaries.md)
- [ADR 0014: Codex SSH PTY topology](0014-codex-ssh-pty-topology.md)
- [docs/development-plan.md](../development-plan.md): WP2.7 / WP3.7 / WP8.8

## Implementation

2026-12-03 阶段 2 / WP3.7 已落地首个 ACP 垂直切片：

- `server/src/providers/acp.ts` 实现版本化 ACP v1 stdio JSON-RPC 客户端、local 与
  SSH 远端进程、line/frame 上限、请求超时、取消、进程退出清理，以及
  session/update、tool_call、usage_update、config_option_update 和
  session/request_permission 的有界投影。
- Codex 仍走 `app-server` / `native-structured`；ACP descriptor 为
  `adapterMode: "acp"`，只在 local/SSH Host 的 `agy` 上启用，不改 Gateway
  鉴权、SSH 管理、Workspace 路径校验或服务代理。
- `agy acp` 会话使用现有 rail / 横向 Tab / Composer / SSE 路由：
  `agy:<sessionId>` 同时支持原生 AGY 历史索引与 ACP 会话；审批进入现有
  session approval 路由与 Approval Inbox；`usage`/`config` 事件驱动前端
  上下文、Token 成本、步数与思考强度选择器。
- `AcpProviderRegistry` 声明 `agy`、Gemini CLI、OpenCode、Cursor CLI、
  Copilot CLI、`claude-agent-acp`；只有 `agy` 开放 session/new。其他入口默认
  禁用，不会自动探测或静默启用。
- 证据：`server/test/acp-adapter.test.ts`（本地 fixture，消息、思考、工具、
  审批、usage、配置、取消、进程回收）；`scripts/smoke-acp.mjs`（真实
  Gateway HTTP/SSE + Approval Inbox + 1440/390 UI）；`scripts/smoke-acp-ssh.mjs`
  （WSL sshd 真实 SSH stdio + 审批/usage/配置/取消）。
- 仍未验证：本机未安装真实 `agy` 二进制，因此没有对真实 AGY 账号/模型发起
  请求；真实 `agy acp` 版本漂移、真实 Tier-2 开发机和长期进程回收仍需用户
  真机反馈。其他 ACP CLI 仍是注册表预留，不作为本阶段可写 Provider。

2026-12-03 阶段 3 / WP8.8 **Done** 已落地 Gateway Worker 垂直切片：

- 生命周期：启动显式 `recoverAbandonedDelegationRuntimeRuns()`；shutdown 有界
  `stopDelegationSupervisor(2000)`；`delegation_runtime_runs` 去掉
  `delegation_id UNIQUE` 并做原子迁移，允许终态后的新执行代次。
- 单一路径：`server/src/delegationSupervisor.ts` 托管本地/SSH `codex exec`，
  每次 run 独立目录、stdout/stderr 文件（0600）、进程终止与取消；`db.ts` 已
  拆出 `server/src/db/delegations.ts` 并保持 barrel 兼容。
- 输出防火墙：`worker-result-v1` 归一化（golden test）、summary 30 行/4 KiB、
  `tokens used` 仅解析 stdout/stderr 尾部；日志读取有 2 MiB 总量上限并经过
  绝对路径与凭据脱敏。
- 预算与恢复：`maxWorkers`（并行）、`maxRuns`（累计）、`maxTokens`、`maxWallMs`
  严格整数校验（400），预算耗尽暂停；重启后 abandoned run 标为
  `outcome_unknown` 且不再占配额，终态委派可重新 reserve。
- 来源会话：委派创建时可绑定 `sourceHostId` / `sourceSessionId`；
  `POST /api/delegations/:id/worker/:executionId/reinject` 将裁剪摘要作为真实
  user message 回注主会话，Semi-auto 由用户显式点击，Continuous 在 Worker
  成功后自动回注；回注本身不携带 Worker 原始 stdout。
- 上下文水位：rollout `token_count` 映射为 `SessionUsage`，SSE `usage` 事件驱动
  `SessionUsageMetrics`，300k/400k 变色提醒；Worker Inspector 成本归因按来源
  会话展示 Worker 次数、累计 tokens、步数与峰值上下文；缺失保持 unknown。
- 真实验收：`scripts/smoke-worker-reinject.mjs` 通过 Gateway 真实 `codex exec`
  跑通 Semi-auto 显式回注与 Continuous 自动回注，主会话均收到摘要消息。
- 边界：本地与 POSIX SSH Git checkout 的 `workspace/full` 委派已在独立 Git
  Worktree 内执行并可由显式 cleanup 回收；两个 Worker 同 Workspace 的并行
  隔离 smoke 已通过，源 checkout 保持不变。WS/Agent 与非 Git Workspace 以
  明确标记的 `read-only` 回退运行；真实 merge/apply 仍只有 preflight 合同。
