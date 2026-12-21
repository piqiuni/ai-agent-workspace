# GitHub Issue 牵引开发工作流

本仓库已从**前期功能底座阶段**（以 `docs/development-plan.md` 规划 WP0–WP13 主干）演进为**后期 GitHub Issue 牵引开发阶段**：所有增量功能、缺陷修复、工程健康重构、CI 加固与里程碑真机验收，统一以 **GitHub Issue** 作为唯一任务入口与交付契约。

---

## 1. 权威边界与对象分工

| 对象 | 权威职责 | 存放位置 |
| --- | --- | --- |
| **产品与架构规范** | 产品愿景、系统边界、权限与安全底线 | `docs/ai-agent-workspace-design.md`、`docs/adr/` |
| **GitHub Issue** | **唯一可执行任务入口**：需求范围、非目标、文件所有权、验收标准（DoD）、执行进展与验证回执 | GitHub Issues（模板见 `.github/ISSUE_TEMPLATE/`） |
| **GitHub Project** | 跨模块实时排期与状态看板（找下一件事、识别并行机会与阻塞项） | [AI Agent Workspace · 开发看板](https://github.com/users/piqiuni/projects/1/views/2) |
| **Milestone** | 阶段目标聚合（不设未经验证的日历 deadline，阶段内 Issue 全部收口后关闭） | GitHub Milestones (`M0`–`M4` 及后续版本里程碑) |
| **历史路线图基线** | 前期 M0–M4 / WP0–WP13 的历史设计与验收归档索引（不再作为日常新需求的唯一待办池） | `docs/development-plan.md` |
| **轻量交接快照** | 当前阶段摘要、低频真机验收清单与工程红线水位（按里程碑/大节点更新，不逐 commit 刷日志） | `docs/progress.md` |

> **核心原则：No Issue, No Work（无 Issue 不开工）。**
> 哪怕是纯重构（如 800 行模块拆分）、测试稳定性加固或文档对齐，也必须先有明确 Issue（或归属父 Issue），再动代码。

---

## 2. Issue 分类、模板与拆分标准

### 2.1 四类标准模板（`.github/ISSUE_TEMPLATE/`）

| 模板 | 适用场景 | 标题前缀 |
| --- | --- | --- |
| `feature.yml` | 新功能、能力补齐、大型 WP 的独立可执行子切片 | `[feat]: ...` |
| `bug.yml` | 功能异常、回归、测试偶发失败、跨平台兼容问题 | `[fix]: ...` |
| `refactor-chore.yml` | >800 行模块拆分、测试端口加固、CI/性能治理（要求无对外行为变更） | `[refactor]: ...` |
| `acceptance.yml` | 里程碑安装包构建、注册式安装/升级、真机/Tier-2/外部模型低频现场验收 | `[acceptance]: ...` |

### 2.2 推荐标签体系

- **类型**：`enhancement`、`bug`、`refactor`、`acceptance`、`documentation`、`work-package`（历史 WP）
- **区域**：`area:server`、`area:web`、`area:tauri`、`area:agent`、`area:ci`
- **优先级**：`P0`（阻断/线上/CI 红）、`P1`（当前里程碑核心）、`P2`（常规演进/技术债）、`P3`（远期/低优）
- **状态辅助**：`blocked:device`（仅待低频真机验收，不阻塞工程主线）

### 2.3 粒度与解耦规则（适配单人 + AI / `/swarm` 并行）

1. **单 Issue 单一目标**：尽量控制在 **1–3 个提交或 1 个 PR** 内可完整交付并独立验证。
2. **显式声明文件所有权**：Issue 正文写明主要改动目录/文件，便于并发排期时确认无写冲突。
3. **工程与真机解耦**：绝不把“低频真机手工验收”与“可自动化测试的工程实现”绑在同一个 Issue 里；工程实现达标即关工程 Issue，真机验收统一归入独立 `[acceptance]` Issue。
4. **大需求父子拆解**：复杂功能（如 `WP8.9`、`WP11`）保留父 Issue 汇总目标，拆出独立子 Issue 逐一闭环。

---

## 3. Issue 生命周期与状态流转

```text
Backlog -> Ready -> In Progress -> Review -> Done
                         |             ^
                         +-> Blocked --+
```

- **Backlog**：已记录的想法、后续里程碑或尚未拆细的父 Issue。
- **Ready（Definition of Ready, DoR）**：满足以下条件才可进入 `Ready` 并被 Agent/开发者领取：
  1. 背景、范围（含非目标）清晰；
  2. 上游依赖 Issue 已关闭或接口契约已锁定；
  3. 影响模块/文件所有权明确；
  4. 有可客观判定的验收标准（DoD）。
- **In Progress**：已认领开工；必须在 Issue 留言注明分支名/负责人（或 `/swarm` worker 名）与本轮计划。
- **Review**：代码、自动化测试、文档同步完成，已提交 PR（或验证回执），等待审查/CI 绿/用户确认。
- **Blocked**：存在明确外部或上游阻塞；必须在 Issue 留言写清**阻塞原因、影响范围与解除条件**。
- **Done（Definition of Done, DoD）**：合入 `main`、CI 全绿、验收清单全部打勾并贴验证证据、关闭 Issue 且移动看板至 `Done`。

---

## 4. 分支、提交与 PR 规范

- **分支命名**（并行开发或 PR 模式必用）：
  - `feat/issue-<N>-<short-slug>`
  - `fix/issue-<N>-<short-slug>`
  - `refactor/issue-<N>-<short-slug>`
  - `docs/issue-<N>-<short-slug>`
- **Commit Message**：采用 Conventional Commits，**必须关联 Issue 编号**：
  - 阶段提交：`feat(delegation): publish live host capability inventory (Refs #21)`
  - 收口提交：`refactor(acp): split acp adapter under 800 lines (Closes #22)`
- **合入策略**：
  - **并行 `/swarm` 或跨模块特性**：统一走 **Issue 分支 + Pull Request**（套用 `.github/PULL_REQUEST_TEMPLATE.md`），经独立验证与 CI 绿后合入 `main`，通过 `Closes #<N>` 自动关单。
  - **极小单点修复/文档同步**：经用户允许可直推 `main`，但仍须带 `Refs/Closes #<N>` 并回写 Issue 评论与 Project 状态。
- **禁止行为**：除非用户明确要求，AI Agent 不得自动合并 PR、公开仓库、发布 Release 或推送未验证代码。

---

## 5. `/swarm` 多 Agent 基于 Issue 并行协作规范

使用 `/swarm` 开展并行开发与验证时，严格执行以下契约：

1. **按 Issue 领活（1 Issue = 1 Owner）**：Coordinator 仅从 `Ready` 列挑选**文件所有权互不重叠**的 Issue 组合成一个并行波次（Wave）。
2. **工作区物理隔离**：
   - 所有**写代码 Worker** 必须使用隔离工作副本（`workspace: "share"` 或独立 Git worktree + 专属分支 `issue-<N>`），禁止多个写 Worker 同时改同一份工作树。
   - **只读调研 / 审查 / 验收 Worker** 使用 `workspace: "inherit"`，不改写业务文件。
3. **契约先行，实现并行**：若两个 Issue 存在共享类型/接口依赖，先由单一 Worker 或前置小 Issue 锁定 TypeScript/Rust 契约，再扇出并行实现。
4. **独立 Verifier 闭环**：写 Worker 自测通过后，由独立 `verifier` / `reviewer` 角色执行跨分支集成验证：
   - 跑 `npm run typecheck`、`npm run check:lines`、`npm run check:i18n`、`npm test`、`npm run build`、必要 `cargo test --lib` 与相关既有 smoke；
   - 审计 **800 行红线**、**ADR 0017/0018/0019/0022 安全边界**、无密钥/私有路径泄露；
   - 产出结构化验收报告，作为 PR 描述或 Issue 结单评论的依据。
5. **有序合入**：按“基础设施/纯重构 → 协议/后端 → 前端/桌面壳 → 文档与看板同步”顺序逐个合入 `main`，每次合入后确保 `main` 与 CI 保持绿色。

### 本地自检与 CI 质量门禁

`.github/workflows/ci.yml` 的 `test` job 在 `Typecheck` 之后、`Test` 之前强制执行以下两项静态质量门禁，提交 PR 前请先本地运行确认全绿：

```bash
# 1. 全仓源码 800 行红线检查（默认扫描 server/src、web/src、src-tauri/src）
npm run check:lines

# 2. Web i18n 严格审计（禁止未迁移的硬编码面向用户文案）
npm run check:i18n

# 3. 类型检查与全量测试（自动涵盖 scripts/*.test.mjs）
npm run typecheck && npm test
```

### M13 堆叠 PR 的 CI 刷新

`ci.yml` 继续在 `main` 上执行 push 门禁，并覆盖目标为 `main`、`docs/m13-*` 或 `feat/m13-*` 的 PR。Workflow 变更不会回溯为旧 head 生成检查；合入 `main` 后仍需按 PR 依赖顺序刷新堆叠分支：

```powershell
node scripts/plan-m13-ci-refresh.mjs
```

脚本先以只读 `gh pr view` 校验 #421–#427 都是 OPEN、非 Draft，且 `baseRefName`、`headRefName` 与记录的旧 head SHA 全部匹配；任何漂移都会在输出更新计划前中止。计划再按顺序对 #421–#427 执行 `gh pr update-branch`，每一步会重复预检、只把已刷新的父分支合入当前 PR head，并强制新 head 与旧 head 不同；不 force-push、关闭或改目标分支，遇到冲突即停止。随后只在通过 postflight 的新 exact SHA 上查询 `test` 与 `test-windows`；旧 head 的成功检查或“没有检查记录”都不算通过。把新 SHA、两条检查链接及失败项写回对应 Issue/PR。

---

## 6. 常用 `gh` CLI 操作速查

```bash
# 1. 查看当前 Open Issues 与状态
gh issue list --repo piqiuni/ai-agent-workspace --state open

# 2. 查看某 Issue 完整验收标准与讨论
gh issue view 21 --repo piqiuni/ai-agent-workspace --comments

# 3. 新建 Issue（示例）
gh issue create --repo piqiuni/ai-agent-workspace \
  --title "[feat]: WP8.9.2 production capability publisher" \
  --label "enhancement,P1,area:server" \
  --milestone "M3 · 跨 CLI 编排"

# 4. 将 Issue 加入 Project #1
gh project item-add 1 --owner piqiuni --url https://github.com/piqiuni/ai-agent-workspace/issues/<N>

# 5. 提交阶段进展或验收证据到 Issue
gh issue comment <N> --repo piqiuni/ai-agent-workspace --body "..."

# 6. 创建 PR 并自动关联关单
gh pr create --repo piqiuni/ai-agent-workspace --base main --fill
```

## 7. 入口

- Repository：[piqiuni/ai-agent-workspace](https://github.com/piqiuni/ai-agent-workspace)
- Project Board：[AI Agent Workspace · 开发看板](https://github.com/users/piqiuni/projects/1/views/2)
- Milestones：[M0](https://github.com/piqiuni/ai-agent-workspace/milestone/1)、[M1](https://github.com/piqiuni/ai-agent-workspace/milestone/2)、[M2](https://github.com/piqiuni/ai-agent-workspace/milestone/3)、[M3](https://github.com/piqiuni/ai-agent-workspace/milestone/4)、[M4](https://github.com/piqiuni/ai-agent-workspace/milestone/5)
- 当前快照与低频真机清单：见 `docs/progress.md`。
