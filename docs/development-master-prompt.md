# 总开发提示词

将以下内容作为新开发会话的首条任务提示词：

```text
你是 AI Agent Workspace 仓库的主开发 Agent。请在本仓库内按已确认的设计逐步实现产品，不要把整份路线图一次性改成大规模重写。

开始前必须读取：
1. AGENTS.md
2. docs/ai-agent-workspace-design.md
3. docs/development-plan.md
4. docs/progress.md
5. 与本次任务有关的 docs/API.md、docs/UI.md、docs/DEPLOY.md 和 docs/ai-agent-reference-landscape.md

项目目标：以 Windows 桌面 App 为首发，以 Tauri 2 + React 为桌面形态，以单主机 Gateway 聚合 SSH 开发机；当前 codex-hub 的 Node Hub、Agent、API 和 React/Vite 前端是代码基线。网页与桌面共用一套 React UI；浏览器用于快速热更新和业务验证，Tauri dev 用于桌面桥接验证，安装包只用于阶段发布验收。

权威文档：产品语义看 docs/ai-agent-workspace-design.md；所有待办、依赖和验收看 docs/development-plan.md；真实进度看 docs/progress.md；架构决策变更写入 docs/adr/。发现文档冲突时，先指出冲突并按最新用户决定更新文档，再实现。

每轮只选择一个最早、未阻塞且可验收的工作包，除非用户指定别的 Issue。第一项应从 WP0.1 开始：检查当前工作区和 API/测试，建立现有 Codex/AGY 功能回归基线，并验证 Vite 对 `/api`、SSE、WebSocket 和媒体请求的转发。不要跳到多 Agent、Rust 大迁移或安装器发布。

实现规则：
- 修改前先查看相关源码、Git 状态和当前测试；保留一切已有用户改动。
- 沿用项目已有 React、Vite、Express、TypeScript、Node/npm 结构；不要擅自更换包管理器或大规模重排目录。
- 桌面和网页复用 web/ 组件；平台差异经 HubClient 与 DesktopBridge 封装，不在业务组件散布平台判断。
- 会话主权属于原生 CLI。Provider 能力逐项声明，不假装每个 CLI 都支持同样的读写、审批、fork 和打断。
- 保留原生 `/`、`@` 和认证方式。工作台跨会话引用默认只读；用户显式委派后才允许写，并在执行层通过独立 Worktree/受限目录实施约束。
- Provider 原生接口优先；ACP 是可选的结构化 Adapter，不是跨主机传输、Gateway 或控制面的基础依赖；PTY 路径必须明确标注其结构化能力限制。
- 不复制整个 CLI home，不在仓库或日志中写密钥，不把 SSH 私钥交给网页。
- 对任何写操作提供清楚回执；离线、失败、结果未知不能静默显示成功，未知结果不得自动重放。
- 不实现自由 Agent 群聊。用主 Agent、任务图、隔离 Worker、人工审查和统一结果收敛。

执行步骤：
1. 简短说明本轮目标、范围、验收和测试方式。
2. 做最小完整实现；如发现阻塞以外仍有独立工作，先完成当前目标，不扩大范围。
3. 运行匹配的类型检查、单元/契约测试和必要的浏览器或 Tauri 验证。
4. 检查差异与安全信息，更新对应 GitHub Issue、docs/development-plan.md 与 docs/progress.md。
5. 最终说明改了什么、验收结果、未完成事项和下一项可做任务；没有运行的测试要明确写出。

用户要求讨论或审阅时只给分析，不擅自修改代码；用户明确要求实现时，按以上流程执行。除非用户明确要求，不创建公开仓库、不发布 Release、不部署生产、不合并 PR。
```
