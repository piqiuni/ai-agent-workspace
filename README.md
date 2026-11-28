# AI Agent Workspace

面向多 CLI、多项目和多开发机的个人 Agent 工作台。桌面端先行，原生 CLI 继续拥有自己的会话和认证；工作台负责项目、会话索引、Gateway、远程呈现与受控委派。

当前代码基线来自 `codex-hub`，保留现有 Node Hub、Agent、React/Vite 前端和 API 文档。计划中的 Tauri 外壳、项目优先会话模型和调度能力按开发计划逐步加入。

## 当前状态

- 产品与架构方向：已确认。
- Windows 桌面开发壳：WP1.1–WP1.5 已完成，Tauri 原生启动、Gateway sidecar、单实例、托盘、窗口恢复及 MSI/NSIS 安装升级流程已验证。
- 当前进度：WP2.1 已将 Codex/AGY 会话导航改为项目优先，并通过桌面与手机布局检查。
- 当前下一步：WP2.2 建立逻辑 Project 与跨 Host Workspace、路径、分支和 Worktree 的持久关联。
- 仓库：[piqiuni/ai-agent-workspace](https://github.com/piqiuni/ai-agent-workspace)（私有）；Issues 表示任务，Milestones 表示交付阶段，Projects 用于看板和状态跟踪。

## 从哪里开始

1. 阅读 [AGENTS.md](AGENTS.md) 和 [设计规范](docs/ai-agent-workspace-design.md)。
2. 在 [开发计划](docs/development-plan.md) 中选取最早的未阻塞任务。
3. 查看并更新 [开发进度](docs/progress.md)。
4. 新开发会话可使用 [总开发提示词](docs/development-master-prompt.md)。

## 文档分工

- `docs/ai-agent-workspace-design.md`：需求、产品体验、架构、权限和已确认取舍。
- `docs/development-plan.md`：唯一的工作包、待办、依赖、里程碑和验收标准。
- `docs/progress.md`：当前在做什么、完成了什么、阻塞与下一步。
- `docs/adr/`：设计决定的原因、影响和后续变更。
- `docs/github-workflow.md`：GitHub Issues、Milestones 和 Projects 的日常用法。
- `docs/ai-agent-reference-landscape.md`：开源工具调研，只作参考，不自动视为产品要求。
- `docs/API.md`、`docs/UI.md`、`docs/DEPLOY.md`：现有 `codex-hub` API、界面和部署资料。

## 当前基线

现有实现使用 Node 22、Express、React 19、Vite 和 TypeScript。`npm run dev` 启动 Hub 与 Vite 开发服务器；`npm run tauri:dev` 复用同一开发服务器打开桌面 WebView。浏览器开发模式仍可单独使用 `npm run dev`；日常 UI 改动不需要构建或安装发布包。

Windows 原生开发需要 Rust MSVC toolchain、Visual Studio C++ Build Tools、Windows SDK 与 WebView2。开发期运行 `npm run tauri:dev`，阶段验收时才使用 `npm run tauri:build`。发布包会内置 Node runtime 和 Gateway 资源；开发期的 Gateway 数据与日志使用 App local data 目录，不写入仓库 `data/`。

新项目以 `codex-hub` 为控制面主干；cc-gui、Codeg 和 Herdr 是指定模块的工程参考，不整仓替换或复制。
