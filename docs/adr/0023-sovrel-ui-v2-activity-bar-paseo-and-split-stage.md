# ADR 0023: Sovrel UI v2 架构蓝图（Activity Bar、Paseo 导航、无边框顶栏与轻量双分屏）

- Status: Accepted
- Date: 2026-12-04
- Related ADRs: [ADR 0001](0001-product-baseline.md), [ADR 0004](0004-single-instance-window-state.md), [ADR 0007](0007-host-telemetry.md), [ADR 0016](0016-device-identity-pairing.md), [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md), [ADR 0019](0019-worker-apply-safety.md), [ADR 0022](0022-task-retry-boundary.md)

## Context

Sovrel（已完成品牌重塑与透明圆角图标升级）当前工作台沿用早期三栏布局：左侧单栏通过 `RailModeTabs` 在 Projects / Sessions 之间切换，40px 顶栏混放了审批 Inbox、任务中心、Worker 入口、设置按钮与三合一右侧 Inspector，Windows 桌面端仍使用系统原生标题栏（`decorations: true`）。

随着多机遥测、手机/PWA 配对、WP8.9 委派与 Codex Worker 调度、以及 AGY 原生 Swarm 只读观察（`#35`）等能力逐步落地，既有界面结构暴露出四类核心摩擦：

1. **入口重复与顶栏高噪**：审批 Inbox、任务中心、Worker 与设置同时出现在顶栏、边栏底部或桌面托盘，40px 顶栏拥挤且职责不单一。
2. **多主机与多 Worktree 导航失焦**：`RailModeTabs` 割裂了项目与会话上下文，`workspaceTabs` v1 全局平铺持久化在跨工作空间切换时造成 Tab 堆叠与上下文污染。
3. **桌面窗口割裂**：Windows 原生标题栏与暗色工业风 40px 顶栏双层叠加，浪费垂直视口空间且视觉不统一。
4. **编排、监控与对照审阅空间受限**：全局编排与节点运维被挤压在弹窗或窄抽屉中；多会话/代码变更对照缺少轻量分屏能力。

本 ADR 确立 **Sovrel UI v2** 的正式信息架构、窗口壳层、导航持久化、分屏模型、四合一 Inspector 与视觉语言，并明确共享契约及既有 ADR 安全边界。

## Decision

### 1. 48px 最左功能图标栏（Activity Bar）与 `ActivityRegistry`

在桌面与平板视口（`>= 768px`）最左侧引入 **48px 固定宽度 Activity Bar**，通过声明式 **`ActivityRegistry`** 注册一级功能域，避免在 `ConsoleView` 中硬编码分支扩散：

- **顶部主功能域（4 个注册位）**：
  1. **`sessions`（① 原生会话，默认常驻保活）**：承载 Paseo 工作空间左二栏、主舞台（工作空间 Tab 栏 + 单栏/双分屏 Transcript/Terminal/Service）与右侧四合一 Inspector。切换至其他全画布域时，`sessions` 域通过容器隐藏保活（不卸载 DOM、不断开活跃 SSE/PTY 流、不丢失 Composer 草稿与滚动状态）。
  2. **`orchestrate`（② 规划编排全画布）**：全宽画布承接委派管理（WP8.9）、Codex Worker 调度、AGY Swarm 总览、任务中心与记忆管理。任务中心严守 [ADR 0022](0022-task-retry-boundary.md)（无通用重试）；Worker 与审阅严守 [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md) / [ADR 0019](0019-worker-apply-safety.md)（不自动合并、不改写底层 CLI 上下文）。
  3. **`nodes`（③ 远程与监控全画布）**：全宽画布承接多机 CPU / GPU / 内存 / 硬盘遥测（[ADR 0007](0007-host-telemetry.md)）、Host 管理与连接诊断、手机/PWA 设备身份配对（[ADR 0016](0016-device-identity-pairing.md)）及 Web 服务映射。
  4. **`extensions`（④ 扩展槽位）**：保留声明式扩展槽位用于未来能力接入。**插件运行时协议与跨 Agent 协作聊天室**不在本 ADR 中授权实现，必须由后续专属 ADR 明确权限模型、隔离边界与消息所有权，并严守 [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md)（不接管或篡改原生 CLI 上下文）。
- **底部固定操作区（仅 2 项）**：
  - **`审批 Inbox`**：展示未决审批红点计数（消费既有 `AttentionSnapshot` / 审批投影，不在客户端伪造审批状态）。
  - **`⚙ 设置`**：纯设置入口（账号、主题、语言、快捷键、本地 Gateway 状态与日志），不再混杂监控与编排页面。
- **40px 顶栏彻底去重**：从 `WorkspaceHeader` 移除 `审批 Inbox`、`任务中心`、独立 `Worker` 按钮和 `⚙ 设置` 图标，使全局导航归于 Activity Bar，顶栏仅服务于当前工作空间与窗口控制。
- **移动端适配（`< 768px`）**：隐藏左侧 48px Activity Bar，自动转为底部原生风格 **Tab Bar**，适配 `100dvh` 与 `env(safe-area-inset-bottom)`，全部触控目标保持 `>= 44px`。

### 2. Paseo 纯净工作空间导航与 `workspaceTabs` v2

左二栏收敛为 Paseo 风格的纯净工作空间树，单一职责为「选择主机与工作空间/Worktree」：

- **两级树状层级**：
  - **一级 Host**：展示主机名与实时在线状态灯（在线 / 离线 / 禁用），支持折叠/展开与 Host 快捷管理；
  - **二级工作空间 / Worktree**：按路径归组展示已纳管工作空间与 Git Worktree，单行呈现聚合状态徽标（运行中、待审批、未读）；
  - **补充入口**：每个 Host 分组下保留 **`+ 添加工作空间`** 操作，以及默认折叠的 **「未纳管目录」** 分区以收纳未显式导入的活跃目录。
- **废除 `RailModeTabs`**：移除原有的 Projects / Sessions 模式切换标签。历史会话与归档会话查找迁移至 40px 顶栏右侧的 **「历史/归档会话下拉」**（保留快速筛选、归档切换与 `Ctrl+K` 键盘入口）。
- **`workspaceTabs` v2 分桶持久化与 v1 兼容迁移**：
  - 持久化版本升级为 `WORKSPACE_TABS_VERSION = 2`，存储键为 `codex.prefs.workspaceTabs.v2.<userId>`；
  - 按 **`workspaceKey = `${hostId}::${normalizedCwd}``** 分桶存储 `{ tabs, activeId, closed }`（无明确工作目录的会话或独立服务 Tab 归入 `${hostId}::__ungrouped__` 兜底桶），切换工作空间时自动切换并恢复对应桶内 Tab 栏；
  - 首次读取若缺失 v2 记录但存在 `codex.prefs.workspaceTabs.v1.<userId>`，按已知会话的 `(hostId, normalizedCwd)` 幂等迁移至 v2 分桶（无法归属的条目放入兜底桶），不破坏原始 v1 键。

### 3. Windows 无边框一体化顶栏

- **Tauri 窗口配置**：`src-tauri/tauri.conf.json` 主窗口设置 `"decorations": false`（保留窗口缩放边界与系统阴影），兼容 **Windows 11 Snap Layout** 及 `tauri-plugin-window-state` 位置/尺寸/最大化恢复（[ADR 0004](0004-single-instance-window-state.md)）。
- **40px 顶栏融合**：在 40px `WorkspaceHeader` 中划分拖拽区（`data-tauri-drag-region`，双击切换最大化/还原；所有可点击按钮、输入框与下拉均显式豁免拖拽）并在最右侧融合 **`[─]`（最小化）、`[□/❐]`（最大化/还原）、`[×]`（关闭/隐藏至托盘）** 窗口控制按钮。
- **关闭语义不回归**：`[×]` 走标准窗口关闭请求，继续触发 [ADR 0004](0004-single-instance-window-state.md) 的「隐藏到系统托盘」，绝不直接强杀托管 Gateway；真正退出仍通过托盘 `Quit` 或设置内显式退出。
- **Web / PWA 自动隐藏**：窗口控制组件通过 `desktopBridge.hasNativeShell` 判定；非 Tauri 浏览器与 PWA 环境下不渲染任何窗口按钮，不留多余右侧占位。

### 4. 顶栏减噪与四合一右侧 Inspector

- **40px 顶栏右侧收敛**：仅保留会话级动作（含「历史/归档会话下拉」）、**四合一右侧 Inspector 分段开关**（`变更 | 终端 | 预览 | 编排`），以及仅在 Tauri 桌面端渲染的窗口控制按钮。
- **四合一 Inspector 语义**：
  - `changes`（变更）：文件变更、Diff 与产物列表；
  - `terminal`（终端）：当前会话受控终端 / PTY 视图；
  - `preview`（预览）：媒体预览与 Web 服务预览；
  - `orchestration`（编排，兼容原 `worker` 模式位）：**智能适配**当前焦点会话——当焦点为带原生 Swarm 的 AGY 会话时展示 **AGY Swarm 只读监控面板**（`#35`）；当焦点为 Codex 或关联 WP8.9 Delegation Worker 时展示 **Codex Worker 面板**。
- **保持 opt-in 原则**：右侧 Inspector 默认关闭；流式文本、审批事件或 Swarm 更新不会强行撑开面板，关闭面板不构成会话变更。

### 5. 主舞台轻量左右双分屏（Primary / Secondary 2-Pane Split）

- **最多 2 栏焦点分屏**：主舞台支持单栏与 `primary | secondary` 左右 2 栏双分屏，不引入嵌套分屏树或多层 Dock，保持状态模型简单可靠。
- **共享工作空间 Tab 栏**：两栏共享当前工作空间顶部的 Tab 栏，通过 Tab 上的分屏按钮或快捷键 **`Ctrl+\`** 开启/切换副屏；副屏提供一键关闭按钮回到单栏。
- **拖拽调宽与焦点联动**：两栏之间提供可拖拽分割线调整宽度比例（保底单栏最小宽度防止内容挤压）；点击任一栏切换 **`focusedPane`**，右侧四合一 Inspector 始终跟随当前焦点栏的会话上下文。
- **窄屏退化（`< 1100px`）**：当视口或主舞台可用宽度 `< 1100px` 时自动退化为单栏（仅渲染当前焦点栏），避免出现横向滚动条或不可用窄列。

### 6. Sovrel 蓝青冷静工业风视觉基线

- **视觉定位**：对标 Linear / Zed / Paseo，低噪、冷静、信息高密度、细 1px 边界与清晰层级面；应用内不放置营销文案或冗余说明段落。
- **品牌色与双主题同源**：以中性冷灰阶（Slate / Zinc）为底面，主强调与活跃状态呼应 Sovrel 蓝青双轨图标（Cool Blue / Cyan-Teal 双轨语义），深色（Dark-first）与浅色（Light）主题共享同一套 CSS 语义变量（`web/src/styles/theme.css`），正文与次要文本对比度维持 WCAG AA（`>= 4.5:1`）。
- **动效收敛**：遵循 `prefers-reduced-motion`，仅使用低成本 `transform` / `opacity` 过渡，隐藏域与后台标签不运行常驻动画。

### 7. AGY 原生 Swarm 只读采集与输出防火墙边界（`#35` 共享架构约束）

- **只读观察，严守 ADR 0017**：Sovrel 对 AGY 原生 Swarm 只做只读状态投影（成员、计划、有界消息板），不提供从 Web 端直接写 AGY Swarm 内部状态、伪造 Coordinator 消息或绕过原生对话流的通道。
- **输出防火墙与脱敏上限**：Agent / Server 采集层必须对 AGY Swarm 原始记录执行字段白名单映射、路径与凭据脱敏、成员数/消息条数/单条字符数/总响应字节数硬上限截断（例如成员上限、消息上限、单条消息截断、总负载截断），原始 SQLite 路径、绝对本机路径、环境变量与凭据片段不得泄漏到 HTTP 或 SSE。
- **统一实时通道**：Swarm 详情通过 `GET /api/hosts/:id/agy/conversations/:cid/swarm` 按需拉取，活跃会话 SSE（`/api/hosts/:id/agy/conversations/:cid/stream`）复用 `swarm_update` 事件推送增量或摘要，不另起平行长连接。

## Layout Hierarchy

```text
+---------------------------------------------------------------------------------+
| [48px] | [260px Paseo Rail] | [40px Frameless WorkspaceHeader + [-][□][×]]      |
| Act.   | Host A (●)         |---------------------------------------------------|
| Bar    |  ├─ repo-main [2]  | [Workspace Tab Bar (v2 bucketed) + Split Ctrl+\]  |
| ① 会话 |  ├─ wt-feature     |---------------------------------------------------|
| ② 编排 |  ├─ + 添加工作空间 | Primary Pane       || Secondary Pane   | [Right]  |
| ③ 监控 |  └─ ▸ 未纳管目录   | (Focused)          || (Optional,       | 4-in-1   |
| ④ 扩展 | Host B (●)         | Transcript / Term  ||  >= 1100px)      | Inspector|
| ------ |  └─ api-service    | Composer           ||                  | 变更|终端|
| 📥 审批|                    |                    ||                  | 预览|编排|
| ⚙ 设置 |                    |                    ||                  |          |
+---------------------------------------------------------------------------------+
  (>= 768px: 左侧 48px Activity Bar | < 768px: 隐藏左侧 Bar，转为底部原生 Tab Bar)
```

## Consequences

- **正收益**：全局域导航、工作空间切换、窗口控制与会话主舞台职责彻底解耦；Wave A（`#35` 后端 / 无边框顶栏 / Activity Bar 壳层）、Wave B（Paseo 导航 / 双分屏）、Wave C（`#35` 前端 / 视觉总精修）可按清晰文件边界并行推进，合入冲突风险最小化。
- **迁移成本与回归要求**：
  - `workspaceTabs` v2 必须附带单测覆盖 v1 → v2 迁移与 `workspaceKey` 归一化（兼容 Windows `\` 与大小写路径归一）；
  - 无边框窗口在 Windows 桌面端需验证最大化、还原、双击顶栏、Snap Layout、关闭隐藏至托盘及 `window-state` 恢复；
  - 既有 9 个 browser smoke 与响应式断点检查（1440px / 820px touch / 390px mobile）需同步更新选择器并保持零横向溢出。
- **明确非目标**：
  - 不实现无限递归分屏或自由浮动面板；
  - 不为任务中心引入通用重试（[ADR 0022](0022-task-retry-boundary.md)）；
  - 不在未立专项 ADR 前实现插件执行沙箱或跨 Agent 协作聊天室；
  - 不修改 Codex 原生 `app-server` 链路或对任何 CLI 实现自定义 Handoff（[ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md)）。
