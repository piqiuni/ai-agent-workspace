# ADR 0029: 原生项目管理架构规范（Markdown / GitHub 双模、`gh` CLI 边界与工作区/Worktree 耦合）

- Status: Accepted
- Date: 2026-12-08
- Milestone: [`M5 · 原生项目管理与并行排期` (#6)](https://github.com/piqiuni/ai-agent-workspace/milestone/6) (`#217` / `#218`–`#226`)
- Related ADRs:
  - [ADR 0009 (Host Path Mapping)](0009-host-path-mapping.md)
  - [ADR 0017 (ACP Adapter and Gateway Worker Dispatch)](0017-acp-adapter-and-gateway-worker-dispatch.md)
  - [ADR 0018 (Remote Entry Security Posture)](0018-remote-entry-security-posture.md)
  - [ADR 0019 (Worker Apply Safety)](0019-worker-apply-safety.md)
  - [ADR 0022 (Task Retry Boundary)](0022-task-retry-boundary.md)
  - [ADR 0023 (Sovrel UI v2 Activity Bar, Paseo & Split Stage)](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md)
  - [ADR 0025 (Local Plugin Manifest & Collab Boundary)](0025-local-plugin-manifest-and-collab-channel-boundary.md)

## 1. Context

多 CLI / 多工作树研发过程中，项目往往面临两类高频协作摩擦：

1. **规划与代码执行割裂**：用户在聊天/Diff 过程中临时拆出的待办、Roadmap 阶段目标与真正开工时的主工作区 / Git Worktree / `TaskWorkspace` 分离，需要在第三方网页看板与本地 IDE 之间反复切换，难以对照验收清单（DoD）并在完成后直接回写结构化验收证据。
2. **探索期与团队协同期需求不同**：
   - 本地探索期希望零账号配置、可离线、`git` 随代码提交即可管理需求，且多分支/多 Agent 并行时绝对不能因共写单一 `backlog.md` 产生 Merge Conflict；
   - 团队或公开仓库协作期则希望直接复用宿主环境已有 `gh` CLI 登录态操作 GitHub Issues / Sub-Issues / Milestones / Projects v2，同时严格守住 **不在 SQLite 持久化 GitHub Token / PAT** 的安全底线。

本 ADR 冻结 **Milestone M5 (`#217`–`#226`)** 的统一领域模型、本地 Markdown 与 GitHub `gh` 双模适配器边界、三类会话与工作区/Worktree（协同 `#209`）耦合规则、Activity Bar 一级域 `plan` 契约以及 `MD -> GitHub` 单向晋升规范。

## 2. Decision

### 2.1 统一领域模型与单一事实源（SSOT）

服务端与前端共用一组平台无关领域类型（`server/src/pm/types.ts`、`web/src/lib/api/types/pm.ts`）：

- **`WorkItemStatus`**: `'backlog' | 'ready' | 'in_progress' | 'review' | 'blocked' | 'done'`
- **`WorkItemType`**: `'epic' | 'feature' | 'bug' | 'chore' | 'doc'`
- **`WorkItemPriority`**: `'p0' | 'p1' | 'p2' | 'p3'`
- **`WorkItem`**:
  - `id: string`、`ref: string`（Markdown 模式为 `MD-001`；GitHub 模式为 `#123`）
  - `title: string`、`type: WorkItemType`、`phase: string | null`
  - `status: WorkItemStatus`、`priority: WorkItemPriority`
  - `ownerFiles: string[]`（用于并行波次冲突检测的受控相对路径/前缀/glob）
  - `dependsOn: string[]`、`parentRef: string | null`、`githubIssue: string | null`
  - `dod: Array<{ text: string; checked: boolean }>`、`body: string`、`updatedAt: number`
- **`ProjectPmConfig`**: 项目级模式与路径配置（`mode: 'markdown' | 'github'`、`mdRoot`、`roadmapPath`、`githubRepo`、`githubProjectNumber`、`branchTemplate`、`worktreeRoot`）。
- **`WorkItemBinding`**: 将工作台运行态绑定到外部或 Markdown 工单（`projectId`、`workItemRef`、`role: 'intake' | 'primary' | 'worktree'`、`taskWorkspaceId`、`hostId`、`sessionId`、`provider`、`externalRef`、`branch`、`worktreePath`）。

**单一事实源不变式**：SQLite（`project_pm_configs` 与 `work_item_bindings`）仅保存轻量配置与关联绑定，**严禁在 SQLite 复制任务正文、DoD 全文或任何 GitHub OAuth / PAT 凭据**；任务正文始终直接由 `.sovrel/issues/*.md` 或 GitHub CLI 读取。

### 2.2 SQLite Schema 规范（`server/src/db/pmBindings.ts`）

启动时由 `initializeSchema(database)` 幂等调用 `ensurePmTables(database)`：

- `project_pm_configs (user_id, project_id)` 主键，`FOREIGN KEY(project_id) REFERENCES projects(id) ON DELETE CASCADE`；
- `work_item_bindings (id)` 主键，索引 `(user_id, project_id, work_item_ref)`，绑定删除策略支持按 `project_id` / `task_workspace_id` 安全清理，绝不跨用户越权读取或修改（严格校验 `user_id`）。

### 2.3 本地 Markdown Tracker 目录与围栏契约（`2A` 方案）

采用 **“一任务一文件”** 规避并行开发写冲突：

- 配置文件：`.sovrel/pm.json`
- 任务卡片：`.sovrel/issues/<id>-<slug>.md`（例如 `.sovrel/issues/001-plan-board.md`），采用零外部依赖严格 YAML Frontmatter：
  ```yaml
  ---
  id: MD-001
  title: Example work item
  type: feature
  phase: M5.1
  status: ready
  priority: p1
  ownerFiles:
    - server/src/pm/**
  dependsOn: []
  githubIssue: null
  ---
  ```
- 阶段进度：`docs/roadmap.md`（或配置的 `roadmapPath`），支持解析 Phase 完成统计与任务索引；附带索引 `docs/specs/*.md` 与 `docs/adr/*.md`。
- **路径安全围栏**：所有文件读取、写入与目录扫描必须经过 `server/src/mcpSkills/fsFence.ts`（`assertFencedPath` + `atomicWriteFile` + `readBoundedFile`），通过 `lstatSync` / `realpathSync` 拒绝任何符号链接逃逸、`..` 路径穿越与超限文件，且禁止自动扫描或覆盖用户未受控 Markdown 文件。

### 2.4 内置 Skill 套件与安全脚手架（`sovrel-pm-*`）

随仓库静态打包 3 个原生 `SKILL.md` 模板（零网络下载，不绕过 CLI 原生发现机制）：

1. `sovrel-pm-plan`：用于 `intake` 对话，引导梳理目标/非目标、`ownerFiles` 与 DoD 并输出可被前端抽取的结构化 Issue 草案块；
2. `sovrel-pm-triage`：在主开发流程中将衍生问题快速拆分记录为独立卡片而不污染主分支范围；
3. `sovrel-pm-deliver`：开发完成后对照 DoD 验证测试与门禁，并输出标准化验收回执。

脚手架初始化（`.sovrel/pm.json`、`.sovrel/issues/`、`docs/roadmap.md`、`.github/ISSUE_TEMPLATE/`）与 Skill 安装（`.agents/skills`、`.claude/skills`、`.codex/skills`）均须支持 **`dry-run` 冲突预检**，绝不静默覆盖用户已修改文件。

### 2.5 GitHub `gh` CLI 优先执行与安全边界（`1A` 方案）

- **零新凭据托管面**：不新增 GitHub Token 加密存储或内置 OAuth 令牌复制；完全依赖宿主机已有 `gh` 登录态。
- **能力探测（`githubCapabilities.ts`）**：
  - `gh --version` 解析 semver，判断是否满足原生 Sub-Issues `--parent` 支持（`>= 2.94`）；
  - `gh auth status` 检测当前登录态与所需 `repo` / `project` scope；缺少权限时返回结构化诊断与手工修复命令（例如 `gh auth refresh -s project,read:project`），绝不静默触发交互式浏览器登录。
- **命令白名单与防注入（`githubGhAdapter.ts`）**：
  - 全部调用必须通过 `execFile("gh", args, { shell: false })` 固定参数数组执行，严禁经由 shell 字符串拼接传参；
  - 读取接口配置有界 TTL 内存缓存并在写操作后精确失效；
  - 所有错误与日志输出执行 token/bearer/绝对敏感路径脱敏。

### 2.6 工作区、Worktree（协同 `#209`）与三类会话耦合规范

定义纯冲突检测函数 `detectOwnerFileConflicts(items)`：对 `ready` / `in_progress` 候选任务集合的 `ownerFiles` 规范化正斜杠路径后检测精确路径、目录前缀包含以及通配符（`*` / `**`）重叠，供 Wave 并行排期预警。

工作台连接三类显式绑定角色：

1. **`intake`（新对话建单）**：创建独立 `intake` 绑定与建单引导草稿；由用户人工确认草案后写入 Tracker 并关联源对话。
2. **`primary`（主工作区开工）**：将 WorkItem 绑定至项目主 `TaskWorkspace`，生成包含目标/非目标、`ownerFiles` 与 DoD 的 Composer 预填草稿。
3. **`worktree`（Worktree 并行开工）**：协同 `#209`（`createSessionWorktree` / `createSshSessionWorktree`）创建隔离分支（默认 `feat/issue-<ref>-<slug>`）与关联 `TaskWorkspace`，若存在 `ownerFiles` 冲突则先提示确认。

**人工审批边界（对齐 ADR 0017 / 0019 / 0022）**：无论 `intake`、`primary` 还是 `worktree`，系统**仅返回预填草稿并切换/创建受控工作区**，绝不自动替用户向 Codex / AGY / Claude Code 发送首条消息，绝不自动执行 `git push`、`gh pr merge` 或关闭未人工确认的 Issue。

### 2.7 Activity Bar `plan` 一级域定位与插件保留字

- 在 `web/src/views/shell/activityRegistry.ts` 注册内置一级域 `plan`（`order: 18`，位于 `workspaces` 与 `orchestrate` 之间），对应视图在切换至 `sessions` 时保持会话 DOM 与 SSE 流保活。
- 在 `server/src/plugins/schema.ts` 的 `RESERVED_PLUGIN_IDS` 中补充保留 `'plan'`（同步保护 `'workspaces'`、`'schedules'`），禁止第三方插件覆盖内置导航域。
- 前端全画布 `PlanView` 仅使用 `theme.css` 语义化颜色 Token，零硬编码色值、零静态过渡动画，并在 `zh-CN` / `en-US` 双语严格审计下通过。

### 2.8 单向晋升与快照导出（`#226`）

不支持高冲突风险的双向后台自动同步，改为显式、幂等的双向桥梁：

- **MD -> GitHub 单向晋升**：扫描本地 Phase 与 `.sovrel/issues/*.md`，自动跳过已含 `githubIssue` 映射的卡片（支持中断后断点续传且绝不重复建单），先生成 `dry-run` 预览清单，确认后调用 `gh` 创建并在本地卡片 YAML Frontmatter 原子回写 `githubIssue: "#N"`。
- **GitHub -> Markdown 快照导出**：将选定 Milestone / Project 的实时统计与完成摘要渲染为纯净 Markdown 快照（支持复制到剪贴板或通过 `fsFence` 受控写入 `docs/progress.md`）。

## 3. Consequences

- **优点**：
  - 探索期完全无需联网或配置 GitHub，零外设摩擦即可获得可并行的任务卡片 + Worktree + DoD 副屏闭环；
  - 团队期零新增 Token 暴露面，直接借力 `gh >= 2.94` 的原生 Sub-Issues 与 Projects v2；
  - 明确的 `MD -> GitHub` 单向晋升避免了离线 Markdown 与线上 GitHub 状态双向漂移。
- **约束与非目标**：
  - 本架构不代替远端企业级多用户同步数据库；多主机分布式协同依赖共享 Git 仓库或 `gh` 远端视图；
  - 本 ADR 及 M5 全程不涉及桌面键鼠自动化或浏览器操控功能（保留 `#29` 与 `#201` 处于未触发延后状态）。
