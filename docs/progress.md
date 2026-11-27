# 开发进度

- 更新时间：2026-11-28
- 总体状态：开发计划、GitHub 仓库、Project 看板与任务跟踪初始化已完成；产品代码工作尚未开始
- 当前 Milestone：M0 · 开发底座
- 当前工作包：WP0.2 · 收敛本地开发拓扑
- 下一步：给 Vite 增加并验证到 Hub 的 `/api`、SSE、WebSocket 和 `/svc` 代理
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
- [ ] 验证浏览器 Vite 开发服务器与 Express Hub API 的代理拓扑。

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
