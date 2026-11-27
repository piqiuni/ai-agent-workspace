# 开发进度

- 更新时间：2026-11-28
- 总体状态：GitHub 跟踪初始化已完成；M0 的 WP0.1–WP0.4 已实现并验证
- 当前 Milestone：M0 · 开发底座
- 当前工作包：WP0.5 · 内存与进程数量基线
- 下一步：在固定测试主机记录空闲、打开会话、运行 Agent 三种条件下的内存和进程数
- 阻塞：无

## 已完成

- [x] 确认产品方向：Windows 桌面 App 首发、单主机 Gateway、项目优先导航。
- [x] 确认同 CLI 原生 fork、跨 CLI 上下文分支、App 管理 Gateway 的语义。
- [x] 将当前 `codex-hub` 源码复制为新仓库基线；排除 `node_modules`、构建产物、运行数据和 `.env`。
- [x] 将长期设计、执行计划、进度、开工提示词和 ADR 分离。
- [x] 创建私有 GitHub Repository、5 个 Milestones 和首批 14 个 Work Package Issues。
- [x] 推送初始提交 `9df0fb7` 到 `main`。
- [x] 创建 GitHub Projects v2 开发看板，关联仓库与 14 个工作包 Issue；按 Status 分列，状态统一为 Backlog、Ready、In Progress、Blocked、Review、Done。
- [x] 将 WP0 Issue 移至 Ready，其余工作包保持 Backlog。
- [x] 基线验证：`npm run typecheck` 通过、`npm test` 6/6 通过、`npm audit` 0 漏洞。
- [x] WP0.1：建立现有功能回归矩阵，区分自动覆盖、条件覆盖和真实 Provider/Agent 验收缺口。
- [x] WP0.2：Vite `/api`、SSE、媒体、Agent WebSocket、`/svc` WebSocket 与 HMR 均经运行验证到达正确服务。
- [x] WP0.3：冻结 API error/ownership/Provider vocabulary；加入按用户作用域的 JSON 写操作幂等处理、响应重放和 outcome-unknown 防重放。
- [x] WP0.4：定义 Project、Workspace、Conversation、ConversationFork 身份与关系；区分逻辑 Project ID 和 Provider-native project ID。

## 本轮变更

开始实现后，每轮按下面格式追加，不抄写所有历史任务：

### 2026-11-28 · 完成 GitHub 看板初始化

- 结果：创建 `AI Agent Workspace` Project 与 `开发看板` Board 视图，关联仓库与 WP0–WP13 共 14 个 Issue；状态按本地工作流分列，WP0 已设为 Ready。
- 文件：更新 `docs/development-plan.md`、`docs/github-workflow.md`、`docs/progress.md` 中的看板入口和状态。
- 验收/测试：已验证 Board 视图按 Status 分列、仓库关联成功、14 个 Issue 均已加入并映射到各自 Milestone；状态统计为 1 Ready、13 Backlog；`project` OAuth scope 已生效。
- 未完成与风险：产品代码尚未开始；本地开发代理拓扑仍待 WP0.1/WP0.2 验证。
- 下一步：从 WP0.1 开始建立现有功能回归清单。

### 2026-11-28 · WP0.1 回归基线

- 结果：建立 Hub 回归矩阵，明确 Codex/AGY 会话、SSE、发送、排队、打断、审批、媒体及 HTTP/WS 服务映射的当前覆盖状态与手测边界。
- 文件：新增 `docs/regression-checklist.md`；将 WP0.1 标记完成。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，6/6。该套件不覆盖真实 Provider/Agent 的发送、队列、审批和代理流量，清单已明确注明。
- 未完成与风险：Vite 配置未声明 Hub 代理；需在 WP0.2 运行时验证同源 `/api`、SSE 和两类 WebSocket 路径。
- 下一步：完成 WP0.2 本地开发拓扑。

### 2026-11-28 · WP0.2 本地开发拓扑

- 结果：修复 Vite dev server 未代理 `/api` 和 `/svc` 的缺口，新增 `CODEX_HUB_DEV_TARGET` 覆盖默认 Hub 地址；两条路径都支持 WebSocket upgrade。
- 文件：更新 `web/vite.config.ts`、`docs/regression-checklist.md`、`docs/development-plan.md`。
- 验收/测试：临时 Hub + Vite 实测 HMR WebSocket、同源 health/login、SSE headers、媒体上传下载字节一致、Agent WS 认证拒绝和 `/svc` WS 路由；`npm run typecheck`、`npm test` 6/6、`npm run build` 全通过。
- 未完成与风险：真实 Agent 的服务数据帧及公网 Tunnel 行为未测；不在本轮连接真实 CLI 会话。
- 下一步：开始 WP0.3，整理并冻结兼容 Hub API、owner、错误码与 Provider capability schema。

### 2026-11-28 · WP0.3 API 与 Provider 契约

- 结果：新增共享 Provider/ownership/error vocabulary；SessionSummary 保留 `liveOwner` 并新增 `ownership`；错误响应保留 `error` 并增加稳定 `code`。用户级 JSON mutations 支持 UUID `Idempotency-Key`、同请求响应重放、冲突检测、并行处理中提示及进程中断后的 unknown 结果保护。
- 安全边界：Agent token、service token 和任意命令输出不进入持久化操作缓存；multipart 请求绕过 JSON 幂等层；请求指纹使用服务端密钥。失败结果未知时返回 operation ID，不自动重放写操作。
- 文件：更新 `docs/API.md`、`docs/development-plan.md`、`docs/regression-checklist.md`；新增 `server/src/contracts.ts`、`apiErrors.ts`、`idempotency.ts`，调整 DB/API/session contracts 和 API client。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，9/9。测试覆盖 malformed JSON/未知路由错误码、UUID 校验、重放、同进程并发 202、key 重用冲突、按用户隔离、未决操作 unknown 和凭据/multipart 排除。
- 未完成与风险：能力 descriptors 已形成共享类型，但运行时发现及 Provider-specific 能力仍留给 WP3；native-external/linked-readonly 目前尚无真实执行来源。
- 下一步：开始 WP0.4，定义 Project、Workspace、Conversation、ConversationFork 的稳定 ID 与关联规则。

### 2026-11-28 · WP0.4 稳定实体身份

- 结果：冻结逻辑 Project、Workspace、Conversation 和 ConversationFork 的 ID 与关系规则。Project/Workspace/Fork 使用创建时生成并持久化的 UUID；Conversation 使用 Provider、Provider 实例、Host 与原生 ID 组成的版本化 tuple key。Workspace 的 cwd 是 Host 侧定位键，branch 为可变属性，Worktree 是独立 Workspace。
- 兼容边界：新增 `nativeProjectId`；现有 `projectId` 保持为 Provider-native project ID 的兼容别名，不混作逻辑 Project ID。会话逻辑项目通过 Workspace 关联；WP0.4 不提前创建数据库或伪造历史归属。
- 文件：新增 `docs/adr/0002-stable-entity-identities.md`；更新共享 contracts、Codex/AGY SessionSummary 映射、UI 项目分组、`docs/API.md`、产品设计、开发计划与回归清单。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，10/10。测试覆盖 Conversation key 的 tuple 区分、默认 Provider 实例规范化，以及 `nativeProjectId` 优先级和兼容别名。
- 未完成与风险：Project/Workspace/Fork 尚未持久化，旧会话到逻辑 Project 的匹配规则将在 WP2 实现；WP0.5 的资源基线仍未测。
- 下一步：执行 WP0.5，记录空闲、打开会话、运行 Agent 三种条件下的内存与进程数量。
