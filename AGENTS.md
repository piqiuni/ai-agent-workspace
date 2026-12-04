# 开发约定

## 当前状态（2026-12-04）

- 仓库：[piqiuni/ai-agent-workspace](https://github.com/piqiuni/ai-agent-workspace)（私有）。
- **开发模式演进**：前期 M0–M3 核心底座主体已完成收口，**后续开发统一进入 GitHub Issue 牵引模式**（详见 `docs/github-workflow.md`）：无 Issue 不开工，以 GitHub Issue 承载范围、文件所有权与验收标准（DoD），以 Project Board 驱动排期与并行开发。
- 当前快照、回归基线与待用户低频真机验收清单：见 `docs/progress.md`；前期 WP0–WP13 路线图与历史验收索引：见 `docs/development-plan.md`。

## 开始任务前

1. 阅读本文件、`docs/github-workflow.md`、`docs/ai-agent-workspace-design.md` 和 `docs/progress.md`。
2. **先锁定 GitHub Issue**（通过 `gh issue view <N>` 阅读目标、非目标、文件所有权与验收标准）。没有对应 Issue 时，先按 `.github/ISSUE_TEMPLATE/` 创建并确认范围，再开始改代码。
3. 一次只推进一个明确归属的 Issue；若通过 `/swarm` 多 Agent 并行，必须按 Issue 划分互不重叠的文件所有权并使用隔离工作区（`share` / 独立 worktree）。
4. 检查工作区和 Git 状态，保留已有改动；不覆盖、清理或回滚用户已有内容。

## 文档权威顺序

1. **产品意图、架构与安全边界**：`docs/ai-agent-workspace-design.md` 与 `docs/adr/`（新的架构取舍先写 ADR 再实现）。
2. **可执行任务、范围与验收契约**：**GitHub Issue**（遵循 `docs/github-workflow.md`）。
3. **前期路线图基线与历史 WP 索引**：`docs/development-plan.md`。
4. **阶段进度快照与低频真机验收清单**：`docs/progress.md`。
5. 调研资料不高于产品规范；采用参考实现前核对其当前源码、协议和许可证。

## 实现与工程纪律

- 复用当前控制面与 API，优先做小步兼容改动。
- **单文件 800 行软红线**：新增与重构源码文件原则上不超过 800 行；触碰存量超大文件时优先按域拆分为 barrel + 子模块。
- **桌面与网页共用 `web/` UI**：浏览器负责快速验证，Tauri dev 负责原生桥接验证；**不高频构建安装包**，仅在里程碑收口或用户明确要求时统一打包。
- **测试纪律**：优先写确定性单测、契约测试与 ephemeral-port HTTP 测试；**不新建零散 `scripts/smoke-*.mjs`**（复用既有 smoke 脚本）。
- **Provider 与会话主权**：通过 Provider capability 显式声明差异，未知保持 `unknown`；保持 CLI 原生 `/`、`@`、会话身份和认证；工作台引用默认只读。
- **核心 ADR 红线**：
  - `ADR 0017`：Codex 保留原生 `app-server`；ACP 仅作可选 Adapter，不作跨主机传输；不做自由群聊或自定义 Handoff。
  - `ADR 0018`：非 loopback 强制 `remote-secure`；Gateway 持有 SSH 能力，网页端不接触 SSH 私钥或任意本地文件路径。
  - `ADR 0019`：Worker 变更走“人工审查 → 快照确认 → `aiaw/candidate-*` 候选分支 → 显式清理”，不自动 merge/apply/push 或改写 source checkout。
  - `ADR 0022`（Option A）：任务中心只读不可变，不提供通用 retry，失败或未知结果绝不自动重放写操作。
- 不把密钥、Cookie、SSH 私钥、真实 token 或个人 `.env` 写入仓库、日志、Issue 或文档。

## 交付与同步要求

- 运行与改动匹配的类型检查（`npm run typecheck`）、全量单元测试（`npm test`）、构建（`npm run build`）及受影响的 Rust 测试（`cargo test --lib`）；无法验证的低频真机项归入独立 Acceptance Issue 或 `docs/progress.md` 顶部清单，不阻塞工程 Issue 关闭。
- Commit 与 PR 必须关联 Issue（`Refs #N` / `Closes #N`）；并行开发优先走 Issue 分支 + PR（套用 `.github/PULL_REQUEST_TEMPLATE.md`）。
- 文档随功能同提交（不再刷无实质变更的纯进度提交），并在对应 GitHub Issue 留言回写验证证据与 Project 状态。
- 用户要求讨论、审阅或给建议时，先提供分析，不擅自改代码；用户明确要求实现后再执行。
- 不自动公开仓库、发布 Release、部署生产或合并 PR，除非用户明确要求。
