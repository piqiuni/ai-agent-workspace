# ADR 0001：产品基线与桌面优先形态

- 状态：已接受
- 日期：2026-11-28
- 决策者：用户

## 背景

产品需要汇总多个原生 CLI、多项目和多开发机；Windows 桌面是主要工作环境，网页优先服务快速验证，后续再提供远程和手机访问。当前 `codex-hub` 已有 Node Hub、Agent、React/Vite UI、Codex/AGY 接入和服务映射。

## 决策

1. `codex-hub` 作为控制面主干，保留现有代码和 API，按模块演进。
2. Windows 桌面 App 作为首发产品，Tauri 2 + Rust 系统层 + React UI；App 负责 Gateway 生命周期。
3. 桌面和网页共享同一 React UI。浏览器 Vite 用于快速 UI/API 验证，Tauri dev 验证原生能力，安装包用于里程碑验收。
4. 左侧导航按逻辑项目分组；一个项目允许多个 Host Workspace 和多个 CLI 会话。
5. 同 CLI fork 使用原生功能；跨 CLI fork 是带来源关系和显式上下文包的分支。
6. 首批 Provider 为 Codex、Antigravity AGY、Claude Code；能力可分阶段开放。
7. 默认 `@` 只读；显式委派后才允许写，并通过隔离工作区和执行层权限实施。
8. cc-gui、Codeg、Herdr 按 Adapter/PTY、会话导入/委派/Worktree、后台 PTY 运行时等模块参考，不整仓替换。
9. ACP 是可选 Adapter，不作为跨主机传输与控制面主干。

## 后果

- 首版实现要先证明 Windows App、共享 UI、单主机 Gateway 和原生会话链路，而不是先追求 Provider 数量或 Agent 群聊。
- Vite 开发代理、App/Gateway/Hub 网络边界和现有 API 兼容是 M0 必须明确的内容。
- PWA、远程入口域名/隧道、SecretBundle 默认同步策略仍由后续 ADR 确认。

## 后续变更

改变上述决定时新增 ADR，写明替代方案、迁移影响和用户体验变化；同时更新设计规范与开发计划。
