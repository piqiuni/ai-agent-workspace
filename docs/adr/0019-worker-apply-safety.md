# ADR 0019: Worker Diff、审阅快照与候选分支边界

- Status: Accepted
- Date: 2026-12-04
- Work package: WP9.4

## Context

`worker-diff-v1` 是有界、脱敏、可截断的**展示**视图，不是可逐字节重放的补丁；
Worker 变更也可能是未提交的 worktree 内容或二进制文件。直接把展示 Diff 交给
`git apply`/merge，或在用户确认后改写 source checkout，无法证明“应用的就是
用户审过的内容”。ADR 0017 也明确不做自动 merge/push。

## Decision

1. 展示 Diff 保持只读；新增不可变 review snapshot，使用 Worker worktree 的完整
   Git tree hash（包含 tracked/untracked/binary 内容）作为 `expectedTreeHash`，
   不复用脱敏/截断展示 patch 的 hash。
2. 首片只支持 local Host。创建快照/候选分支要求：
   - terminal Worker、worktree 已注册、无 cleanup；
   - source 与 Worker 在同一 verified canonical repo；
   - source checkout 无未提交/未跟踪变更；
   - source branch = Worker base branch，且 **source HEAD 精确等于 Worker base
     commit**；源已前进时返回 `source_moved_since_worker`，要求 rebase/重跑。
3. 确认是显式一次性 CAS：`confirm:true` + reviewId + treeHash + sourceHead +
   workerHead 全部匹配；确认只授权该 snapshot，不授权后续变更。
4. 候选创建只写 Git commit object 与 `aiaw/candidate-<reviewId8>` ref；不得
   checkout、merge、push、reset source index 或改写 source 工作树。UI 不提供
   “合并到当前分支”按钮。
5. 拒绝 SSH/WS/Agent、截断/脱敏/二进制无法精确重放的路径进入候选创建；SSH
   明确 `platform_unsupported`，不伪造远程能力。
6. 未来若要“提升到当前 branch”，必须另立 ADR，具备 source lock、可验证恢复
   记录、精确 tree 相等校验和单独人工确认；本轮不开放。

## Consequences

- 用户可以先审 Diff、生成不可变快照、确认并得到隔离候选分支，再在 Git 工具里
  自行 merge；Gateway 不触碰当前 checkout。
- source 前进后 Worker 结果不会被误当成可应用补丁；需要 rebase 或重跑 Worker。
- 候选分支是本地 ref，不 push；清理仍走显式 Worktree cleanup。

## Acceptance Gates

1. 快照 tree hash 完整包含 tracked/untracked/binary 内容；源 checkout HEAD/
   index/工作树字节不变。
2. 一次性确认；hash/HEAD 不匹配、脏源、源前进、cleanup 后均拒绝。
3. 候选 commit tree 与确认 tree 完全一致；源 checkout 不变；重复候选拒绝。
4. 浏览器 smoke 完成快照→确认→候选分支；1440px 截图与 390px 无横向溢出。
