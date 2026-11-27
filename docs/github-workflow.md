# GitHub 工作流

本仓库把本地 Markdown 计划与 GitHub 跟踪能力配合使用，避免把设计、任务和状态混成一份文档。

## 四种对象

| 对象 | 在本项目中的用途 | 例子 |
| --- | --- | --- |
| 设计文档 | 产品需求、架构和权限边界的权威来源 | `docs/ai-agent-workspace-design.md` |
| 开发计划 | 唯一完整待办清单、依赖关系和验收标准 | `docs/development-plan.md` |
| Issue | 一个可执行、可验收的工作包；记录讨论、实现进展和 PR | `WP0 · 开发底座与兼容基线` |
| Milestone | 一阶段目标；把相关 Issues 归组并观察阶段是否完成 | `M0 · 开发底座` |
| Project | 跨阶段看板；每天通过状态列找下一件事 | `AI Agent Workspace` |

文档负责保存完整背景和验收标准，Issue 是任务讨论与代码交付的入口，Project 只显示任务流转状态。不要只在看板卡片里写需求，也不要把 Project 状态当作代码已经验收的证明。

## 日常使用

1. 从 Project 的 `Backlog` 中选择最早、未阻塞且依赖已满足的 Issue；初始任务是 M0 的 WP0。
2. 开始处理时将 Issue 移到 `In Progress`，并在 Issue 留言记录本轮范围和分支/PR（若有）。
3. 按 Issue 中的验收标准实现和测试。发现设计变化时先更新 ADR 和设计文档。
4. 完成后更新 `docs/development-plan.md`、`docs/progress.md` 和 Issue；代码通过验收后关闭 Issue，并把卡片移到 `Done`。
5. 受阻时在 Issue 和进度文档同时记录阻塞原因、影响和解除条件，再将卡片移到 `Blocked`。

推荐的状态流转：

```text
Backlog -> Ready -> In Progress -> Review -> Done
                         |             ^
                         +-> Blocked --+
```

`Ready` 表示范围和依赖已清楚、可以开始；`Review` 表示实现基本完成，正在等测试、审查或用户确认。若 GitHub Project 的默认状态名称不同，应先修改 Project 字段选项以匹配上面的词汇，不要让文档和看板各说一套。

## Milestones

| Milestone | 范围 |
| --- | --- |
| M0 · 开发底座 | WP0 |
| M1 · Windows 桌面核心 | WP1–WP3 |
| M2 · Gateway 与远程入口 | WP4–WP6 |
| M3 · 跨 CLI 编排 | WP7–WP10 |
| M4 · 跨平台与加固 | WP11–WP13 |

Milestone 不设置未经验证的日历截止日期。阶段内的 Issue 全部验收后再关闭 Milestone。

## 安全与同步

- 仓库默认为私有；不要把 CLI 认证文件、`.env`、SSH 私钥、Cookie、真实 token 或会话 transcript 上传到 GitHub。
- 本地 `docs/progress.md` 是交接记录；GitHub Issue 和 Project 提供远程可见的状态镜像。每次交接时确保两边一致。
- GitHub Issues 和 Projects 不代替 Git 分支、测试、Diff 审查或部署审批。
- PR 描述使用 `Closes #编号` 关联 Issue；只有合并且验收通过后才视为完成。

## 入口

- Repository：[piqiuni/ai-agent-workspace](https://github.com/piqiuni/ai-agent-workspace)
- Project Board：[AI Agent Workspace · 开发看板](https://github.com/users/piqiuni/projects/1/views/2)
- Milestones：[M0](https://github.com/piqiuni/ai-agent-workspace/milestone/1)、[M1](https://github.com/piqiuni/ai-agent-workspace/milestone/2)、[M2](https://github.com/piqiuni/ai-agent-workspace/milestone/3)、[M3](https://github.com/piqiuni/ai-agent-workspace/milestone/4)、[M4](https://github.com/piqiuni/ai-agent-workspace/milestone/5)
- 当前阶段与下一步：见 `docs/progress.md`。
