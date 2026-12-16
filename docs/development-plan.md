# 开发计划

- 更新时间：2026-12-04
- 状态（2026-12-04）：M0 Done · M1 In Progress · M2 In Progress · M3 In Progress · M4 Backlog。
- 回归：自动发现 153 个测试文件，`npm test` 990/990，主 chunk 250.52 kB；
  typecheck、build、`cargo test --lib`（50 passed/1 ignored）通过；未构建安装包；
  0.1.30 已注册安装并完成 14/14 + 13/13 + 安装态 UI/性能验收，0.1.52 候选包
  隔离验收 14/14。
- 工程健康（2026-12-04，两波）：第一波将 `server/src/db.ts` 1403→44 行（barrel
  + 按域模块）、`web/src/views/ConsoleView.tsx` 2222→759 行（composition root
  + console hooks/components）、`web/src/views/ProjectWorkspaceSettings.tsx`
  1959→346 行（settings/projects sections+hooks）；第二波将
  `web/src/lib/api/types.ts` 1646→16 行（barrel + 14 个 API 域类型模块，最大
  305 行）、`server/src/userMemoryIndex.ts` 1425→49 行（barrel + 6 个 memory
  模块）、`server/src/db/delegations.ts` 1190→50 行（barrel + 7 个 delegation
  模块）。服务页签回归通过每页签不同 `LazyPanel` key
  （`service:<tabId>`/`terminal:<tabId>`）修复；11 个现有 smoke 脚本适配当前
  rail/header/DOM/locale 状态，未新增脚本。测试端口新增 1..65535 校验与重试，
  14 个 HTTP fixture suite 使用已验证端口。回归 153 文件 990/990，typecheck、
  build（主 chunk 250.52 kB）与 `cargo test --lib`（50 passed/1 ignored）通过；
  无安装器/版本变更。
- 红线跟踪（下一波 >800 行，18 个）：`server/src/providers/acp.ts`（1396）、
  `server/src/routes/sessions.ts`（1289）、`server/src/delegationRuntime.ts`（1242）、
  `server/src/rpc/host-connection.ts`（1155）、`web/src/components/Composer.tsx`
  （1138）、`server/src/delegationWorkerDiff.ts`（1102）、
  `web/src/views/HostDialog.tsx`（1068）、`server/src/sessions.ts`（1059）、
  `server/src/delegationWorkerChecks.ts`（1048）、
  `web/src/components/TranscriptItem.tsx`（1010）、
  `web/src/views/DelegationReviewDialog.tsx`（966）、`server/src/claudeTerminal.ts`
  （962）、`server/src/codexTerminal.ts`（918）、
  `web/src/views/ApprovalInboxDialog.tsx`（882）、`web/src/views/SettingsDrawer.tsx`
  （879）、`server/src/memoryEntryEdit.ts`（872）、`server/src/agents.ts`（838）
  与 `server/src/claude.ts`（817）；`server/test/api.test.ts`（7361）为测试
  夹具，另行评估。
- CI/test 确定性：approval-inbox smoke 改为自包含项目 import/seed、固定 locale、
  当前选择器与状态转换等待；API tests 使用 OS-assigned ephemeral ports；
  i18n audit 使用精确 `PATH_LITERALS` allowlist。Linux + Windows CI 通过。
- 已完成收口：WP2 Done、WP2.7 Done、WP3 Done（工程/合同级）、WP3.7 Done、
  WP4 Done（工程/合同级）、WP5 Done（工程级）、WP8.8 Done、WP9 Done、WP10 Done、
  WP5.2d D0/D1 Done、WP6 Done。ADR 0022 Option A 已接受（无通用
  任务 retry），ADR 0019 边界保持（人工审查 → 快照确认 → 候选分支 →
  显式放弃/清理；真实 merge/push 由人工 Git 执行）。
  三阶段边界见 [ADR 0017](adr/0017-acp-adapter-and-gateway-worker-dispatch.md)。
- 详情：[docs/progress.md](progress.md)（当前状态/阻塞/下一步）、[docs/adr/](adr/)（设计取舍）。
- 规则：本文档作为前期功能开发阶段（M0–M4 / WP0–WP13）的路线图基线与历史验收索引；后续增量功能、缺陷修复、工程健康重构与真机验收统一以 **GitHub Issue** 为唯一任务牵引入口（见 [docs/github-workflow.md](github-workflow.md)），Milestone 聚合阶段目标，Project Board 驱动流转状态。
- 历史补充（截至 2026-12-02）：新增真实 WebSocket `HostConnection(kind: "ws")` native lifecycle fixture，覆盖 initialize、`codex/native/start|events|collect|cancel`、method-missing 和断线 `outcome_unknown`；API fixture 进一步覆盖显式 `providers: ["codex"]` 的 WS Host 从 dispatch confirmation 到 runtime start、events/collect、状态查询和终态 cancel 拒绝；新增独立的 `HostConnection.subscribeObserved()` 只读观察通道，验证通知脱敏、未知方法丢弃、取消订阅、listener 隔离和断线重连后的连接代次边界；新增测试专用 deterministic event-stream fixture，通过固定顺序的 `turn/started`、`item/started`、`item/completed`、`turn/completed` 验证 server-push 观察路径、错误/绝对路径脱敏和 raw/observed 通道边界；新增前端 `codexObserver.ts` 只读消费 helper，严格校验 descriptor 白名单、重连重新握手和事件投影；新增 `smoke:ssh-observer` 的 Tier-2 只读隔离 preflight，远端仅检查隔离目录、分支和 `codex --version`，明确输出 `protocol=unavailable`，不启动 app-server；新增 `smoke:local-observer`，在临时 `CODEX_HOME` 下真实启动本机 Codex app-server，仅执行 `initialize`、`initialized`、`thread/list`，不发模型请求或写入会话；新增 `smoke:local-turn-observer`，在同样隔离的真实 app-server 上由测试 harness 使用 loopback synthetic model 触发一次受控 turn，再由生产 observer parser 验证四类 turn/item 通知、bounded projection 和绝对路径脱敏；仍不代表真实外部模型或 SSH Tier-2 已完成。
- 最新回归：`npm test` 153 文件 990/990（工作树）、`npm run typecheck`、
  `cargo test --lib`（50 passed/1 ignored）与 `npm run build`（主 chunk 250.52 kB）
  通过；smoke 回归覆盖 `smoke:workspace-tabs`、`smoke:settings-groups`、
  `smoke:host-dialog`、`smoke:delegation-inbox`、`smoke:approval-inbox`、
  `smoke:tasks-center`、`smoke:device-pairing` 与 `smoke:worker-review-ui`。

## GitHub 跟踪

- Repository：[piqiuni/ai-agent-workspace](https://github.com/piqiuni/ai-agent-workspace)
- Project Board：[AI Agent Workspace · 开发看板](https://github.com/users/piqiuni/projects/1/views/2)
- Issue 索引：

| 工作包 | Issue | 工作包 | Issue |
| --- | --- | --- | --- |
| WP0 | [#1](https://github.com/piqiuni/ai-agent-workspace/issues/1) | WP7 | [#8](https://github.com/piqiuni/ai-agent-workspace/issues/8) |
| WP1 | [#2](https://github.com/piqiuni/ai-agent-workspace/issues/2) | WP8 | [#9](https://github.com/piqiuni/ai-agent-workspace/issues/9) |
| WP2 | [#3](https://github.com/piqiuni/ai-agent-workspace/issues/3) | WP9 | [#10](https://github.com/piqiuni/ai-agent-workspace/issues/10) |
| WP3 | [#4](https://github.com/piqiuni/ai-agent-workspace/issues/4) | WP10 | [#11](https://github.com/piqiuni/ai-agent-workspace/issues/11) |
| WP4 | [#5](https://github.com/piqiuni/ai-agent-workspace/issues/5) | WP11 | [#12](https://github.com/piqiuni/ai-agent-workspace/issues/12) |
| WP5 | [#6](https://github.com/piqiuni/ai-agent-workspace/issues/6) | WP12 | [#13](https://github.com/piqiuni/ai-agent-workspace/issues/13) |
| WP6 | [#7](https://github.com/piqiuni/ai-agent-workspace/issues/7) | WP13 | [#14](https://github.com/piqiuni/ai-agent-workspace/issues/14) |

三阶段子 Issue：

| 阶段 | 工作包 | Issue | 父工作包 |
| --- | --- | --- | --- |
| 阶段 1 | WP2.7 主题与交互收口 | [#18](https://github.com/piqiuni/ai-agent-workspace/issues/18) | WP2 [#3](https://github.com/piqiuni/ai-agent-workspace/issues/3) |
| 阶段 2 | WP3.7 通用 ACP Adapter 与原生 `agy acp` | [#19](https://github.com/piqiuni/ai-agent-workspace/issues/19) | WP3 [#4](https://github.com/piqiuni/ai-agent-workspace/issues/4) |
| 阶段 3 | WP8.8 Gateway 托管 Codex Worker 与上下文水位 | [#20](https://github.com/piqiuni/ai-agent-workspace/issues/20) | WP8 [#9](https://github.com/piqiuni/ai-agent-workspace/issues/9) |

- Milestone 规则：[M0](https://github.com/piqiuni/ai-agent-workspace/milestone/1)、[M1](https://github.com/piqiuni/ai-agent-workspace/milestone/2)、[M2](https://github.com/piqiuni/ai-agent-workspace/milestone/3)、[M3](https://github.com/piqiuni/ai-agent-workspace/milestone/4)、[M4](https://github.com/piqiuni/ai-agent-workspace/milestone/5)

## 文档与 GitHub 的分工

| 内容 | 唯一来源 | 用途 |
| --- | --- | --- |
| 产品需求、架构、权限语义 | `docs/ai-agent-workspace-design.md` | 判断“应该做成什么” |
| 工作包、依赖、验收标准 | 本文 | 判断“下一步做什么” |
| 当前状态、阻塞、下一步 | `docs/progress.md` | 判断“现在做到哪里” |
| 架构决策及变更理由 | `docs/adr/` | 判断“为什么这样设计” |
| 开源软件能力与实现参考 | `docs/ai-agent-reference-landscape.md` | 提供实现线索，不覆盖产品规范 |
| 现有接口和部署 | `docs/API.md`、`docs/DEPLOY.md` | 兼容现有 `codex-hub` |

GitHub 用法：Issue 是一项可以验收的任务；Milestone 是一阶段目标；Project 是跨 Milestone 的看板和过滤视图。每项实现先对应一个 Issue，Issue 关闭前同步更新本文和进度记录。不要把所有工作塞进一个大 Issue，也不要把 Project Board 当作设计规范。

## 状态流转与完成定义

状态统一使用 `Backlog`、`Ready`、`In Progress`、`Blocked`、`Review`、`Done`。只有代码、验收和进度记录都齐全，才能标记 `Done`。遇到阻塞时在 Issue 和 `progress.md` 写明原因、影响范围和解除条件。

每项任务完成时：

1. 运行该任务要求的测试或检查，并记录结果。
2. 检查差异，确认没有密钥、构建物、无关重构或意外数据。
3. 更新本文件中的任务状态、GitHub Issue 和 `docs/progress.md`。
4. 如改变产品取舍，先新增 ADR，再同步设计规范。

## 里程碑

| Milestone | 目标 | 主要工作包 |
| --- | --- | --- |
| M0 · 开发底座 | 浏览器开发稳定连接真实 Hub；接口和基线可回归 | WP0 |
| M1 · Windows 桌面核心 | Tauri App 可启动，共享 UI 以项目为中心管理 Codex/AGY/Claude 会话 | WP1–WP3 |
| M2 · Gateway 与远程入口 | Windows App 管理 Gateway；SSH 环境、手机网页、审批和服务预览可用 | WP4–WP6 |
| M3 · 跨 CLI 编排 | 跨机器只读引用、显式委派、Worktree、记忆文件可审查 | WP7–WP10 |
| M4 · 跨平台与加固 | Windows/Linux/macOS 发布、安全同步和可靠升级 | WP11–WP13 |

不预设日历日期。先按依赖和验收推进，完成某个可用切片后再估算下一阶段。

### 阶段排期（2026-12-03）

| 阶段 | 工作包 | 状态 | 前置依赖 | 目标 |
| --- | --- | --- | --- | --- |
| 阶段 1 | WP2.7 主题与交互收口 | Done | WP2.4a、WP2.5 | 浅色模式、主题 token、3 个真机交互回归 |
| 阶段 2 | WP3.7 通用 ACP Adapter 与原生 `agy acp` | Done | WP2.7、WP3.1a/b、WP4.2f/g、ADR 0017 | 结构化 ACP 流与审批，Codex 保持原生 app-server |
| 阶段 3 | WP8.8 Gateway 托管 Codex Worker 与上下文水位 | Done | WP8.3a、WP8.5j、WP2.7；非 Codex 另依赖 WP3.7 | 单一 runtime 真源、预算熔断、Worker Inspector、原生上下文观测 |

## WP0 · 开发底座与兼容基线

**优先级：P0。依赖：无。**

- [x] WP0.1 建立现有功能回归清单：Codex/AGY 列表、会话读取、实时 SSE、发送、排队、打断、审批、媒体和 HTTP/WS 服务映射。覆盖差异与验收约束见 `docs/regression-checklist.md`。
- [x] WP0.2 收敛本地开发拓扑：Vite HMR 请求 `/api`、SSE、WebSocket 和媒体请求都到达同一 Hub；记录端口、启动命令与验证结果，见 `docs/regression-checklist.md`。
- [x] WP0.3 冻结兼容 Hub API 契约：补充稳定错误码、区分会话 ownership 与 active writer、定义 Provider capability vocabulary，并为用户级 JSON 写操作加入 Idempotency-Key 重放与未知结果保护；见 `docs/API.md`。
- [x] WP0.4 定义 Project、Workspace、Conversation、ConversationFork 的稳定标识和关联规则；项目是逻辑实体，工作区包含 Host、cwd、branch，契约与兼容边界记录在 ADR 0002。
- [x] WP0.5 建立内存与进程数量基线，记录测试主机、空闲/打开会话/运行 Agent 三种测量条件；实测方法、结果与限制见 `docs/resource-baseline.md`。

**验收：**浏览器能通过开发服务器操作真实 Hub API；现有 Codex/AGY 流程无回归；类型检查和测试通过；不把 `.env`、数据目录或依赖目录加入 Git。

## WP1 · Windows Tauri 开发壳

**优先级：P0。依赖：WP0.1–WP0.3。**

- [x] WP1.1 创建 Tauri 2 工程，复用 `web/` React UI；`npm run tauri:dev` 连接 Vite `devUrl` 并启动 Hub/Vite，不为每次 UI 修改构建安装包。
- [x] WP1.2 实现可配置的 `HubClient` 和 `DesktopBridge` 边界；网页与 Tauri 使用相同业务组件，网络、存储、剪贴板和外链 API 经统一接口进入。
- [x] WP1.3 App 启动、探活、停止本机 Gateway/Node sidecar；窗口关闭与退出行为明确，崩溃有日志和可见错误。
- [x] WP1.4 实现单实例、托盘和基础窗口恢复；快捷唤出轻对话框在 WP1.6 单独验收。
- [x] WP1.5 创建 Windows 安装包并做一次干净环境安装/卸载/升级 smoke test。

**WP1.2 验收：**业务 API、SSE、媒体 URL 共用可配置 `HubClient`；浏览器默认 `DesktopBridge` 与可注入桌面实现使用同一契约；React 组件不直接访问 localStorage、剪贴板或外链打开 API；类型检查、单元测试和生产构建通过。

**WP1.3 验收结果：**

- Gateway 由 Tauri 状态管理器启动、探活、重启和显式退出回收；默认绑定 `127.0.0.1:8060`，健康响应必须包含 `product: "ai-agent-workspace"`。
- 开发模式的 React/Vite 页面与 Gateway 分离，发布模式将 Node runtime、Hub、网页和生产依赖打包到 `gateway/` 资源目录。
- 主窗口关闭只隐藏窗口；托盘 `Quit` 才退出 App 并停止 App 管理的 Gateway；Gateway 崩溃通过日志和状态轮询呈现可重试错误。
- 首次管理员创建受 `CODEX_HUB_ALLOW_INITIAL_SETUP` 控制，并使用 SQLite 事务避免并发初始化创建多个管理员。
- 验证：`npm run typecheck`、`npm test`（14/14）、`npm run build`、`cargo check`、`npm run tauri:build`；Tauri dev 与 release exe 均验证 Gateway health 200。
- 设计取舍见 [ADR 0003](adr/0003-gateway-lifecycle.md)。

**WP1.4 验收结果：**

- Tauri 注册单实例插件；重复启动只唤醒并聚焦已有主窗口，不创建第二个 App/Gateway 实例。
- 托盘左键和 `Open AI Agent Workspace` 菜单恢复主窗口；关闭窗口继续隐藏到托盘，`Quit` 触发正常 App 退出路径。
- 注册窗口状态插件并开放 `window-state:default` capability，窗口位置、大小、最大化状态由插件持久化恢复。
- 快捷唤出轻对话框不纳入本工作包，留在 WP1.6；不影响首个桌面闭环。
- 验证：`cargo check`、`npm run typecheck`、`npm test`（14/14）；Tauri dev 重复启动实测 App 进程数 1、Gateway listener 数 1。

**WP1.5 验收结果：**

- 发布版本提升到 `0.1.1`；MSI 与 NSIS 安装包均由 `npm run tauri:build` 生成。
- NSIS：在无既有安装注册项的隔离目标目录安装 `0.1.0`，启动后 Gateway health 为 200；覆盖升级到 `0.1.1` 后 health 返回版本 `0.1.1`；静默卸载退出码 0，程序目录清理且用户 Hub 数据保留。
- MSI：静默安装 `0.1.0`，注册表显示版本正确且 Gateway health 返回 `0.1.0`；同目录升级到 `0.1.1` 后注册版本和 health 均为 `0.1.1`；静默卸载退出码 0，程序目录清理且 Hub 数据保留。
- 安装包在本机隔离安装目录完成冒烟测试；不是独立 Windows 虚拟机/全新用户配置文件测试。安装日志保存在本机临时目录，不纳入仓库。
- 验证：`npm run typecheck`、`npm test`（14/14）、`cargo check`、`npm run tauri:build`；MSI 0.1.1 约 39.44 MiB，NSIS 0.1.1 约 25.59 MiB。

**WP1.5a Windows 安装隔离验收脚本：**新增 `scripts/windows-install-acceptance.mjs`，
默认 fail closed，要求显式 `--package`；acceptance 还要求调用方传入独立核对的
`--expected-sha256`。使用无管理员 `msiexec /a` 解包到临时目录，再以清理过继承
`CODEX_HUB_*` 的进程环境、独立 `CODEX_HUB_DATA` 和隔离端口启动自带 Gateway；
分别校验 ProductVersion/FileVersion、包 SHA、payload、health（`version` 必须等于
包名版本）、首次启动 UI 和优雅退出；构建前 `prepare:tauri-gateway` 断言
`package.json` 与 `src-tauri/tauri.conf.json` 版本一致，单侧改版本会直接终止打包。
dry-run 只输出诊断信息，`accepted=false`。现有 App/Gateway 仅观察不触碰；
shell launch 报告 `unsupported`，因为产品数据目录固定，脚本无 `%LOCALAPPDATA%`
读写路径且不执行 `taskkill`。全部 13 个 gate（含 health `version` 与包名版本一致）
在进程清理和临时目录删除后才计算。
修订后的脚本与 0.1.11 MSI 已通过，见 `docs/windows-install-acceptance.md`；
该切片不替代未签名候选的注册式安装/卸载/升级、NSIS 和真实桌面会话验收。

## WP1.5b · Windows 首次使用闭环（下一优先级）

- [x] 首次创建管理员后幂等建立或引导配置唯一的 Local Host；重启不得重复创建，失败时提供可恢复入口。
- [x] 新建首个 Codex 会话前检查 Host 上 Codex CLI 的路径、版本与登录/运行就绪状态；仅在 CLI 明确缺失时阻止创建并说明安装/配置路径，未知、未登录或探测失败显示警告并允许尝试，不展示误导性的“可用”状态。
- [x] 新用户隔离验收覆盖（浏览器级即时帧，证据 `artifacts/wp15b-firstuse-browser-20261201/`）：创建管理员 → 配置/发现 Local Host → 检查 CLI readiness → 选择已验证 Workspace → 创建会话；缺少 CLI 和未登录两种路径均可诊断，修复后能重新检查。
- [x] 首个会话的首条消息与刷新恢复（2026-12-01，隔离 loopback synthetic turn）：Edge 发送 `Synthetic first message`，loopback 收到恰好 1 次 `POST /v1/responses`，即时帧显示用户消息与 `Synthetic loopback reply.`；重载后 rail 索引 1 条 `Synthetic first message`，点击重开可见回复。证据 `artifacts/wp15b-firstuse-turn-20261201/evidence.json`。未捕获 Running 帧，未验证外部真实模型；当时的 AGENTS/environment 额外投影已由结构化 `chatProjection` 过滤修复，不得据此宣称模型可用或正式桌面验收。
- [x] Tauri 首启**测试变体**实测（2026-12-01，T1）：临时 `--config` 只覆盖独立 identifier、绝对 `appDirectoriesOverride` 和隐藏窗口标题，`--no-bundle` 构建；真实 Tauri 窗口/WebView2/Gateway/托盘/全局快捷键均在隔离根下启动。证据 `artifacts/windows-0.1.15-tauri-first-launch-t1-20261201/TEST-INFO.txt`。该变体不是用户安装版本。
- [x] 把 T1 手工步骤固化为仓库内验收脚本 `scripts/tauri-lifecycle-acceptance.mjs`：
  强制显式隔离 identifier、绝对 app root、非 8060 端口；检查变体元数据、Gateway
  health、tray/hotkey 窗口、单实例转发、强制终止后的 Job Object 回收与端口释放，
  并比对生产 profile 摘要。托盘 Quit 需要人工点击，脚本不伪造。
- [x] 用该脚本在 `0.1.17` T1 变体实测 13/13 并归档
  `artifacts/windows-0.1.17-20261201/lifecycle-acceptance.json`：托盘/热键窗口、
  单实例转发、强制终止后 Gateway 回收、端口释放、生产 profile 摘要不变。
  修复了脚本 `processById` 对已退出 PID 的 pwsh 退出码缺陷。
- [x] 真实托盘 Quit、注册式 MSI 安装/升级/卸载、已安装 App 桌面首启：0.1.23
  安装到 `C:\Program Files\AI Agent Workspace`，首启 health 200/setup required=false；
  UpgradeCode 升级保留用户数据；托盘菜单 `Quit` 经 UIA 真实点击两次通过
  （Gateway stopped、8060 释放、无残留）。证据
  `artifacts/tray-quit-20261202/`。
- [ ] NSIS 运行态、签名包与全新用户/VM 首启仍待验收；T1 不替代这些边界。

**WP1.5b 已实现切片（2026-12-01）：**

- Local Host 采用显式恢复/引导入口 `POST /api/hosts/local-default`，不在 setup、login
  或页面挂载时隐式写库。`ensureDefaultLocalHost` 在 SQLite immediate transaction 内
  复用首个 local Host 或创建一个默认 `Local`，重复调用返回同一 Host 与
  `created=false`；若该 Local Host 已被 disabled，则重新启用并返回 `restored=true`。
  无启用 Host 的 ConsoleView 提供 “Set up this computer” 幂等按钮；手动 Add
  host 仍保留在 Projects/rail 中，空态不重复放置第二个入口。setup 已完成后重试
  返回 409 时，SetupView 显示登录引导而不重复创建。
- Codex readiness 复用 `POST /api/hosts/:id/providers/:provider/probe`：local/SSH Host
  在 `<cli> --version` 后执行一次有界 `<cli> login status`，`ProviderProbe.loginStatus`
  只返回 `authenticated | unauthenticated | unknown | null`，不返回原始 CLI 输出或 API
  key 文本，也不声称网络/模型可达。分类先看输出再看退出码，exit 0 伴随 not-logged-in
  文本仍为 `unauthenticated`，裸 exit 0 为 `unknown`。Host 配置变更推进 probe epoch，
  旧配置上的 in-flight 探测不会回写或复用。SSH Host 上 Gateway 本机 `ssh` 启动失败
  归为 `unknown`（transport 未就绪），只有远端 shell 真正找不到 CLI 才是 `missing`。
  NewSessionDialog 展示版本、配置路径（SSH 空值显示 Host 默认 CLI，local 显示
  Gateway 默认）与登录态；CLI 缺失时阻断创建并给出安装/配置指引，未登录或状态未知
  只显示警告而不硬锁 session（CLI 可能通过 API key/环境认证）。自动 readiness probe
  使用 `force:false` 复用 60 秒有效缓存；Check again 使用 `force:true` 强制重新探测。
  Workspace 选择直接展示 verified/unverified/failed，未 verified 时禁用 Create session
  并提供 Verify workspace，不再等到提交后才失败；offline/auth-required Host 不提供
  Verify 按钮，文案要求先重连或登录再手动验证，不声称重连后会自动验证。
- Workspace verification 服务端的失败结果仍可记录为 failed，但只有确定性路径拒绝
  （`invalid_path`、`path_unverified`、`path_outside_scope`）才能覆盖已有 verified
  映射；transport/auth/capability 等非确定性失败返回错误，但保留已有 verified 映射
  和媒体 refs。成功与失败写回都复核探测前的 Host `updatedAt`、Workspace 身份/`cwd`
  和 PathMapping；状态已变化时丢弃迟到结果。成功分支冲突返回
  `409 { code: "conflict" }`，不写映射、不改 Host 语义、不删媒体 refs。
- UI 空态只在搜索/筛选生效且匹配数为 0 时显示 `No matching sessions`；有匹配但没有
  打开会话时显示 `No session open` 和真实计数。窄屏 drawer 关闭时主工作区保留索引
  部分失败摘要与 Retry，桌面继续由 rail 承载，避免重复提示。
- 验证：新增 `web/test/codex-readiness.test.ts` 并登记到 `npm test`；
  provider-probe 覆盖 exit 0 假阳性与配置变更竞态，workspace verification 覆盖提交前
  阻断、offline/auth-required 不可验证、保留 verified 映射。本轮收尾新增
  `server/test/workspace-verify-race.test.ts` 8/8：Host 编辑、映射更新、Workspace
  删除/迁移/`cwd` 变化、Host disable、identity 重配均使迟到的成功结果返回
  `409 { code: "conflict" }` 且不写映射/配置/媒体，正常提交路径覆盖最新响应对象。
  复跑 `npm test` 453/453、`npm run typecheck`、`npm run build`、
  `npm run smoke:providers`（Edge 1440px/390px/820px touch、empty workspace、
  search-state copy、partial-index warning）与 `git diff --check` 通过。
  Windows 0.1.15 MSI/NSIS 位于 `artifacts/windows-0.1.15-20261201/`，MSI 14/14
  隔离验收、unsigned、未注册安装、未启动桌面 App。真实 Gateway+Edge 首次使用点击流
  已在隔离浏览器完成：`artifacts/wp15b-firstuse-browser-20261201/evidence.json`
  记录 setup → Local → verified Workspace → 缺 CLI 硬阻断 → 恢复真实 CLI 未登录
  警告 → Check again → 新建 `Untitled session`；未发送消息、未发起模型请求、重载后
  索引 0，不声称持久化索引/已登录/模型可用/Tauri 首启。未使用真实凭据、真实 CLI
  probe 或模型请求。
- 未完成边界：首个会话的首条消息与刷新恢复已用隔离 loopback synthetic turn 验收，
  但未见 Running 帧、未验证外部模型，重开额外上下文块的定位仍未完成；远端真实
  Host 未覆盖；Tauri 正式首启隔离验收仍未开展（T1 仅为测试变体）。T1 已实测
  测试变体的隔离桌面运行方式，但尚未固化为仓库脚本，也不覆盖正式 MSI 桌面首启、
  托盘 Quit、单实例转发或升级/卸载。WP1.5b 因此保持 In Progress；Issue #17 /
  Milestone M1 / Project In Progress 随本轮 docs-only commit/push 同步。

**WP1.5b T1 Tauri 首启测试变体实测（2026-12-01，非正式验收）：**

- 来源：干净 `HEAD 9d61863`（`0.1.15`）；产物仅在
  `artifacts/windows-0.1.15-tauri-first-launch-t1-20261201/`，未重打 MSI/NSIS、
  未注册安装、未启动已安装 App。
- 变体：identifier `com.piqiuni.aiagentworkspace.t1acceptance`、绝对
  `appDirectoriesOverride`、标题 `AI Agent Workspace [T1 first-launch acceptance
  0.1.15]`、`visible=false`、`--no-bundle`；exe SHA-256
  `0C8D4AA5D7CB86F1586DC9FE3DFC0F0DDD15208C7431B04D4036D22F4A7A59A4`。
- 实测：隔离 Gateway `23996` health `0.1.15`、`setup-status={"required":true}`；
  真实 `Tauri Window`（标题一致、隐藏）、`tray_icon_app`、`global_hotkey_app`；
  `msedgewebview2.exe --user-data-dir=<app-root>\EBWebView`，History/Cache 含
  `127.0.0.1:23996`；`CTRL+SHIFT+SPACE` 启动前空闲、运行中探测 `1409` 已占用。
- 隔离：生产 `%LOCALAPPDATA%\com.piqiuni.aiagentworkspace` 625 项元数据运行前/
  中/后 SHA-256 均为 `B966B3BD...`；8060 前后均空闲。
- 终止：强制结束父进程后 Gateway 子进程存活、`23996` 仍监听；已按测试 PID
  定向清理后端口释放。正常托盘 Quit 未测。
- 不覆盖：正式 MSI 桌面首启、注册式安装/升级/卸载、托盘 Quit、单实例转发、
  全新用户/VM、完整 DOM 交互；不得作为用户安装版本交付。

**WP1.5b 首个会话 loopback synthetic turn 验收（2026-12-01，浏览器级；非外部模型）：**

- 环境：隔离 Hub `127.0.0.1:6830`、loopback Responses
  `127.0.0.1:6829/v1/responses`、独立 `CODEX_HUB_DATA`/`CODEX_HUB_WEB`/
  `CODEX_HOME` 与 workspace；真实 Windows Codex CLI `0.171.0-alpha.13.2`；
  剥离 `ALL_PROXY`、`HTTPS_PROXY`、`HTTP_PROXY`。证据
  `artifacts/wp15b-firstuse-turn-20261201/`（`evidence.json`、`01-setup.png`、
  `02-workspace-verified.png`、`05-first-turn.png`、`06-first-session-indexed.png`、
  `07-reopened-session.png`、`hub.log`、`harness.mjs`）。
- 流程：setup → Local Host → logical project → verified Workspace → Codex session →
  Composer 发送 `Synthetic first message` → loopback 仅 1 次 `POST /v1/responses` →
  即时帧显示用户消息、`Synthetic loopback reply.` 与 Idle → 重载后 rail 索引 1 条
  `Synthetic first message` → 点击重开可见回复；`pageErrors=[]`。
- 边界：合成 turn 完成过快，未捕获 Running 帧；`externalModel=false`，未验证外部
  模型、真实网络或真实凭据。历史上重开后额外渲染的 AGENTS/environment 上下文已
  在 2026-12-16 由结构化 `chatProjection` provenance 过滤修复；回归覆盖
  `server/test/chat-projection.test.ts`。不代替正式 MSI/Tauri 桌面首启、
  安装/升级/卸载验收。

## WP1.6 · Windows Quick Compose

**优先级：P1。依赖：WP1.1–WP1.4、WP3.4 capability descriptor。**

- [x] `Ctrl+Shift+Space` 全局快捷键切换轻量独立窗口；不抢占 Windows `Alt+Space`。
- [x] 轻窗口复用 Web UI，通过搜索选择最近会话；开发态复用 Vite origin，发布态固定使用已就绪的本机 Gateway URL。
- [x] 发送按 Host/Provider descriptor fail closed；首批仅允许明确声明 `send=supported` 的 Codex/AGY，Claude 与未知能力不可写。
- [x] 原生 slash 能力不支持时拒绝 slash 候选，不改写正文；普通消息继续走现有 Provider API。
- [x] 覆盖搜索、能力拒绝、slash 防护、AGY 发送及 1440px/390px 布局的 Edge smoke。

**WP1.6 验收结果：**

- Tauri 按 `Ctrl+Shift+Space` 显示/聚焦或隐藏 Quick Compose；Gateway 未就绪时回到主窗口。已存在窗口复用，不重复创建。
- 快捷视图通过 `?quick=1` 复用 Web App 与现有认证/API；不新增 Hub 写 API，也不接管 Provider 的原生输入语义。
- 验证：`npm run typecheck`、`npm run test:quick-compose`、`npm run smoke:quick-compose`、`cargo check` 通过。真实 Windows 快捷键窗口交互仍需在已登录桌面会话中人工确认；安装包构建不等同于安装/升级验收。

**WP1 整体验收：**无需手工启动命令行即可打开 App；UI 修改可在浏览器和 Tauri dev 里快速反馈；安装包只在阶段验收使用；Gateway 不因关掉主窗口而意外丢失运行任务。

## WP2 · 项目优先的会话工作台

**优先级：P0。依赖：WP0.3–WP0.4。状态：Done（2026-12-04，WP2.1–WP2.7）。**

- [x] WP2.1 左侧全局导航改为项目优先；项目内展示会话，Host/Provider 以徽标、筛选和详情呈现。
- [x] WP2.2 支持一个逻辑项目关联多个 Host Workspace、路径、分支与 Worktree。
- [x] WP2.3 新建会话时显式选择 Provider、Host、Workspace、模型和该 Provider 的权限模式。
- [x] WP2.4 统一 Codex、AGY、Claude 的会话索引、搜索、最近活动、未读/运行/失败状态和归档。
- [x] WP2.4a 侧栏会话行收敛为一个标题加一行 Provider/Host/状态/时间元数据；筛选保持闭合披露并显示
  active 数量；归档动作在触控设备常驻而非 hover-only；右侧 Inspector 初始与切换会话后默认关闭；
  AGY 蓝点仍按服务端状态显示。AGY 运行到结束的状态收敛是未验证状态规范，本 UI 切片未改状态逻辑。
  验收以桌面和 390px 浏览器检查为准，不以协议 smoke 代替。

**WP2.4a Quiet workbench 视觉收敛：**新增共享 `surface` / `surface-raised` / `surface-hover` /
`line-strong` / `line-accent` / `text-soft` / `danger-text` token，用于 composer、选中会话行、
workbench 错误文本与 Inspector 层级；rail 保留顶部、搜索带和底部边界，仅去掉 provider tabs 与
filter disclosure 的叠加横向分隔线；composer 的 permission/model/effort chip 改为透明低强调，
hover/focus 才出现边框，Send 保持唯一实心 accent，pending Steer 改为 ghost；Inspector 标签
保留 sentence case，统一为弱化 section / 强 session title / 12px 500 detail label 层级；会话标题
普通态 13px/400、选中态 500，选中背景使用 `surface-raised` + `line-strong` 边框，不保留 accent
inset；coarse-pointer 下 composer toolbar icon button、permission/model/effort chip 与 archive
动作均为 44px 高，chip 至少 44px 宽；390px/820px 结构与共享断点不变，仅 coarse-pointer
hit area 增大。`--faint` 提升到 `#858585`，picker path、
empty、placeholder 与 menu hint 改用共享 muted/faint token；数值检查下 `--faint` 在实际 surface
上最低 4.54:1，`--muted` 最低 4.91:1。验证：`npm run typecheck`、`npm run build`、
`node scripts/smoke-provider-ui.mjs`（1440px、390px、820px touch）与 `git diff --check`；浏览器
smoke 不包含像素级 contrast、字体渲染或物理触控验收。WP2 总项仍不完成。

**WP2.4a 第二轮 Rail/Composer 收敛：**会话行固定预留归档按钮尾槽，hover 只改变按钮显示，不再
改变行内 padding；标题、Provider/Host/时间元信息的层级更清晰，Provider 使用小色点标识；
Composer 调整输入区与工具排的间距、chip 尺寸和圆形发送按钮，窄屏继续保留 16px 输入字号与
触控尺寸。没有迁移操作、重排 Host 控件或改变会话状态/API。验证：`npm run typecheck`、
`npm run build`、`npm run smoke:providers`（1440px/390px/820px touch），另以临时浏览器
harness 确认 hover 前后会话时间元素位置不变；全量测试随后通过。截图保存在本机忽略目录
`artifacts/ui-snapshots-20261201/`，不纳入仓库。

**WP2.4a 第三轮 Rail/Composer/Inspector 收敛：**Rail 恢复未选会话标题 400、选中标题 500 的
层级，增加当前可见会话数，并收紧桌面 rail 顶部、筛选、项目行和两行会话节奏；Composer
桌面输入高度降至 38px、手机维持 40px/16px，禁用发送按钮改为低强调描边，菜单限制在视口内并
支持 Escape；抽屉和 Inspector 增加视口宽度约束、滚动隔离与安全区，触控关闭按钮至少 44px。
未改变会话/API 语义，保留原有 smoke 选择器。验证：`npm run typecheck`、`npm run build`、
`npm run smoke:providers`（1440px/390px/820px touch）、`npm test`（421/421）、
`git diff --check`；截图保存在忽略目录 `artifacts/ui-snapshots-20261201-next/`。
未验证物理触控或已安装 Windows App。此视觉切片属于 WP2.4a，不改变 WP2 总项状态。
- [x] WP2.5 Codex 同 Host 原生 fork 使用原生能力；跨 Host/Provider 的 Codex 与 AGY 分支使用带来源关系、可审查快照的上下文分支。
- [x] WP2.6 父子会话、委派任务和归档状态一致联动；归档级联与离线状态需明确，未完成的远端委派操作不得假报成功。

WP2.6 边界：归档是 Hub 元数据，Host 离线时也可确定地更新；不向 CLI 发送未确认支持的 archive 命令。父子 fork 的级联归档由 Hub 关系图追踪，取消归档不覆盖子会话自己的归档选择。离线委派队列与 pending-settle 属于 WP8 的真实委派运行时，不在没有委派执行器时伪造任务。

**WP2.6 验收结果（2026-12-04）：**

- 新增只读 `GET /api/sessions/relations?identityKey=...`：当前用户、严格
  identity 解析、只读 SQLite 关系邻域；availability 复用既有 Hub evidence，
  不打开 Host、不做 Provider RPC，离线 Host 不阻塞关系读取。归档仍只写 Hub
  元数据，不向 CLI 发送或伪造 archive。
- 来源解析区分 `bound | unbound | invalid`；畸形/失去归属的绑定永不显示为活动
  来源。会话索引新增有界 `delegationCount`（单次分组读取上限 1000）；任务
  投影为委派附加 `sourceConversationId/sourceResolution/sourceArchived`，不复制
  归档链接。回归覆盖 A→B→C 归档链、多根组合、子会话自身归档不被覆盖、
  委派来源投影、invalid/unbound 与离线零 RPC。
- UI 将 CodexWorkerPanel 拆入 `web/src/components/worker/*`，新增懒加载
  `SessionRelationSection`；来源已归档/离线/不可达时禁用导航并解释原因；
  Rail 显示委派数量徽标。无伪委派队列、无自动 archive RPC。
- 验证：148 文件 937/937；typecheck、build（主 chunk 277.22 kB，
  `SessionRelationSection` 12.68 kB）通过；未构建安装包。Issue #3 与 Project
  卡转为 Done。

**验收：**一个项目下可辨认不同 CLI 和机器的会话；跨 CLI 分支能回到源会话；归档和失败状态不会在侧栏漂浮；搜索可按项目、Provider、Host、状态筛选。

**WP2.1 验收结果：**

- 侧栏以项目组为首层，项目组内按最近活动排序显示会话；Host 来源、Provider、状态、未读、搜索、折叠和“显示更多”仍可用。
- 优先用 Provider 原生项目 ID 归组；没有原生 ID 时使用最长且遵循目录边界的 Workspace 根路径。Windows 路径匹配不区分大小写。
- 分组键包含 Host ID，避免不同机器上相同原生项目 ID 或相同路径名被误合并。AGY 会话共用项目优先的分组呈现。
- 此工作包只完成导航和既有信息的归组；跨 Host 的逻辑 Project/Workspace 关联与持久化仍属于 WP2.2。
- 验证：`npm run typecheck`、`npm test`（17/17）、`npm run build`、`git diff --check` 通过；Edge 桌面 Codex/AGY 与 390px 移动 AGY 抽屉选取流程通过，未发现浏览器运行时错误或水平溢出。

**WP2.2 验收结果：**

- 新增用户隔离的逻辑 Project、Workspace CRUD API 与 SQLite 持久化。Workspace 按 Host + 绝对路径定位，记录 branch、checkout/worktree 类型和可选父 Workspace；项目删除只解除关联，不删除 Workspace。
- Settings 可创建/重命名/删除逻辑项目，跨 Host 添加与移除 Workspace，修改项目关联、branch、Worktree 类型和父子关系；未归组 Workspace 可再分配。Host 与路径是 Workspace 的稳定定位信息，不在此处提供迁移编辑。
- 侧栏按明确配置的 Workspace 根路径归入同一个逻辑项目；嵌套路径采用最长匹配，同 Host 重复路径、跨 Host 父节点和 Worktree 循环会被拒绝。相同原生会话 ID 通过 Host 复合键保持独立可选。
- 验证：`npm run typecheck`、`npm test`（18/18）、`npm run build`、`git diff --check` 通过；集成测试覆盖多 Host 关联、重复路径、路径验证、Worktree 关系、跨用户隔离、解绑保留和跨 Host 分组。Edge 浏览器以隔离 Hub 数据验证 1440px 桌面及 390px 手机设置视图，无横向溢出或运行时错误。
- 边界：路径是否真实存在、分支是否属于该目录由 Host 上的 CLI/Agent 负责校验；当前只保存用户显式登记的映射，不根据目录名猜测归属。

**WP2.3 验收结果：**

- 侧栏“+”与空会话状态均可打开新建会话窗口；用户可选择 Provider、Host、已登记 Workspace、模型和权限模式。创建后会话立即选中并进入对应 Provider/Host 列表。
- Codex 通过现有 app-server `thread/start` 创建会话，Workspace 必须属于当前用户且位于所选 Host；模型与 Provider 原生审批/沙盒参数透传。AGY 复用原生 Agent 启动路径，模型和权限由 Provider 管理。
- Claude Code 的会话创建入口明确禁用，API 返回不支持状态；不伪装为可创建。其只读发现和 PTY 控制仍按 WP3 单独接入。
- 验证：`npm run typecheck`、`npm test`（18/18）、`npm run build`、`git diff --check` 通过；API 集成测试覆盖 Codex 权限参数、模型/Workspace 参数、跨 Host Workspace 拒绝及不支持的 Provider。浏览器 smoke 覆盖创建参数与 390px AGY 弹窗，无横向溢出或运行时错误。
- GitHub：WP2 Issue #3 继续 Open / In Progress；WP2.4–WP2.6 尚未完成，整个工作包不能关闭。

**WP2.4 验收结果：**

- 新增用户隔离的统一会话索引和 Hub 会话状态 API；Codex、AGY 与 Claude 条目在侧栏按项目/最近活动混排，支持搜索、Host/Provider 标签、未读、状态与活动/归档视图。
- 会话身份继续使用 Provider + Host + native ID；Workspace 关联遵循明确登记的路径映射。归档/已读仅为 Hub 元数据，不改动原生 CLI 历史；已读水位只增不减。
- Claude Code 首阶段仅在本机和 SSH Host 扫描元数据，不存完整 transcript；扫描候选和 JSONL 尾部均有上限，状态维持 `unknown`。读取、发送、打断、终端和创建入口保持禁用，服务端也拒绝 Claude 合成会话写操作。
- Host 设置支持清除自定义 Claude 数据目录；未配置时使用默认目录。SSH 扫描需要远端 `python3`；Agent/WS Claude 发现及真实用户数据兼容验收未完成，保留给后续 Provider Adapter 工作。
- 验证：`npm run typecheck`、`npm test`（19/19）、`npm run build`、`git diff --check` 通过；Edge 使用合成 API 数据验证桌面与 390px 手机列表、只读状态和布局，无运行时错误或水平溢出。未读取真实 Claude 会话。
- GitHub：WP2 Issue #3 和 Project 卡保持 Open / In Progress；WP2.5、WP2.6 仍待完成。

**WP2.5 验收结果：**

- 会话工具栏支持发起 fork；同 Host Codex 使用 app-server 原生 `thread/fork`，不把原生失败静默降级为上下文导入。Codex 跨 Host、Codex/AGY 跨 Provider 分支通过新目标会话发送有界上下文快照。
- 上下文快照只包含用户与助手文本，不含工具活动、推理、审批、文件/媒体或工作区状态；界面先展示将发送的确切内容。创建时重新读取源会话并校验预览 hash，避免确认后上下文变化仍被写入。
- `ConversationFork` 持久化来源、目标 Host/Provider/Workspace、类型、状态和实际传递文本；目标索引暴露 `forkOrigin`，详情可查看传递内容并跳回来源。API 记录按用户隔离。
- Claude Code 当前只有元数据扫描能力，无法读取 transcript，fork 入口不可用；不伪称支持。
- 验证：集成测试覆盖原生 fork、跨 Host 上下文快照、工具项过滤、预览过期冲突、来源索引/详情、实际目标内容、Workspace cwd 和跨用户隔离；类型检查、全量测试、构建和差异检查结果记录在 `docs/progress.md`。
- WP2.6 父子会话归档/离线 pending 尚未完成；WP2 Issue #3、Milestone M1 和 Project 状态继续保持 Open / In Progress。

**WP2.3a 项目内新建任务与 Host 范围下沉：**Rail 项目头的 New task 入口携带
`logicalProjectId` 打开新建会话对话框；对话框用 `newSessionScope` 按逻辑项目收窄 Host 与
Workspace。项目上下文 fail closed：`initialProjectId` 已失效时返回空范围并显示项目不可用，
不再静默放开到全局；项目上下文不再提供 "Provider default location"，多个 Workspace 必须
显式选择，未选、非本项目或非本 Host 的 Workspace 由 `projectLaunchGate` 拦截并禁用
Create，`create()` 内二次守门。全局新建仍保留 Provider 默认位置。没有会话但有 Workspace
的逻辑项目可从 Settings 的 Logical projects 列表用 `New task in <项目>` 进入，与 Rail
共用同一个打开回调并收起设置抽屉。未新增 native project 入口，Rail 的 Host filter 仍未
传入对话框。验证：`npm run typecheck`、`npm test` 387/387、`npm run build`、
`npm run smoke:quick-compose`、`git diff --check`。剩余缺口：Rail 仍按会话派生，零会话
项目只能在 Settings 进入；真实项目按钮的组件级/E2E 覆盖缺失。

**WP2.6a 归档溯源与子会话可识别：**会话索引与 PATCH `/api/sessions/state`
新增只读 `archivedBy`（用户隔离、最多 20 条、稳定插入顺序）与
`archivedByUnresolved`；`parseConversationIdentityKey` 对持久化字符串做严格
版本/元组校验，畸形链接不进入 `archivedBy` 但会标记 unresolved，客户端不得把
空 `archivedBy` 当作“自身归档”。侧栏为 ready fork 显示来源徽标；由祖先归档进入
归档视图的会话改用“与祖先一起归档”的控件与文案，取消归档始终以服务端真实结果
为准并解释需恢复哪个层级。归档仍是 Hub 元数据，Host 离线时可确定更新，不调用或
伪造原生 CLI archive。委派任务与 `pending-settle` 尚无真实执行器（WP8），本切片
不创建虚假队列状态；父会话到委派子任务的来源链仍需在 WP8 落地，WP2.6 主项保持
未完成。

本轮修复祖先级联的派生链接根因：`inheritConversationArchive` 只允许自身
`conversation_state.archived=1` 的祖先成为链接来源。此前“A 归档 → B 派生归档 →
从 B fork C”会额外写入 B→C，恢复 A 后 B 解除归档而 C 仍被 B 的陈旧链接扣住，
`archivedBy` 也会错误指向未归档的 B。回归覆盖：C 的 `archivedBy` 仅含 A，
恢复 A 后 B 与 C 同时回到活动列表且 C 的 `archivedBy` 为空。验证：
`npm run typecheck`、`server/test/unit.test.ts` 21/21、
`server/test/api.test.ts`、`web/test/session-archive.test.ts` 5/5、
`npm test`、`npm run smoke:providers`（1440px/390px/820px touch）。

## WP2.7 · 主题与交互收口（阶段 1）

**优先级：P0。依赖：WP2.4a、WP2.5；阻塞 WP3.7。状态：Done。实现已随 0.1.30 落地，本轮完成验收复核。**

- [x] WP2.7.1 完整浅色模式：`System / Light / Dark` 三态；`:root[data-theme="light"]` 与深色语义 token 对齐（rail/canvas/raised/hover/line/text/accent/danger/ok/warn）；主题相关硬编码颜色从 `web/src/styles/components.css` 清零；xterm 终端配色随主题切换。
- [x] WP2.7.2 主题偏好：默认 `system`，支持 `system | light | dark`，持久化 `codex.prefs.theme`；入口首帧应用 `data-theme`，避免 FOUC；Settings → Appearance 提供分段切换。
- [x] WP2.7.3 修复空态 `Open terminal` 死按钮：无可用会话时禁用并给出 tooltip，或有明确引导动作；不允许静默无反馈。
- [x] WP2.7.4 修复 `Show Changes` 假激活：禁用或面板未展开时 `aria-pressed="false"`，且不渲染 `.is-active` 高亮。
- [x] WP2.7.5 `Set up this computer` 完成后自动执行一次轻量 CLI 探测；引导卡第 1 步立即反映真实状态，无需用户再次点击 `Check CLI`。
- [x] WP2.7.6 实现证据：提交 `2b41ef6`；已安装 0.1.30 的 1440×900 / 390×844 浅色/深色截图、中文默认、Settings 主题/语言与 `pageErrors=[]` 见 `artifacts/windows-0.1.30-20261202/installed-acceptance.json`。
- [x] WP2.7.7 正式复核：`components.css` 主题颜色字面量为 0；Light/Dark 1440×900、390×844 Playwright 截图无白底白字、无残留暗色块、无横向溢出；`npm test` 683/683、`npm run typecheck`、`npm run build`（主包 347.30 kB）通过；CI Linux + Windows 双绿（run [46934425103](https://github.com/piqiuni/ai-agent-workspace/actions/runs/46934425103)）。代码提交 `3db0711`，平台路径测试修复 `348cb55`。

**可量化验收：**

- 自动检查 `components.css` 中主题相关 `#hex` / `rgba()` 颜色字面量为 0；`theme.css` 同时定义 light/dark 两套语义 token 并通过测试。
- 关闭主题后重开 App 主题保持；`prefers-color-scheme` 变化时 `system` 模式实时跟随，首帧无白闪。
- 禁用态按钮/文本在浅色与深色底上 WCAG 对比度 ≥ 4.5:1；1440×900 与 390×844 均无横向溢出。
- 空态 `Open terminal`、`Show Changes`、`Set up` 自动探测三个回归测试通过；`npm run typecheck`、`npm test`、`npm run build` 全绿。

**边界：** 本阶段只收口主题与交互，不新增 ACP、委派执行或远程入口；不改变 Provider/API 语义。

## WP3 · Provider Adapter 和原生交互

**优先级：P0。依赖：WP0.3、WP2 的最小索引。状态：Done（2026-12-04，工程/合同级；真实 TUI、外部模型与 Tier-2 验收见 `docs/progress.md` 低频清单）。**

- [x] WP3.1 Codex 使用现有 app-server/rollout/owner 路径；保留原生 `/`、权限请求、stream、排队和打断能力。工程/合同级完成；真实外部模型、SSH Tier-2 与真实 TUI paste 进入低频真机验收。
- [x] WP3.1a structured runtime capability gate：local、SSH 默认 proxy/显式 Codex、
  以及显式声明 Codex 的 WS Host 可进入 runtime 评估；未声明或不匹配的 Host
  继续 fail closed。该项不代表真实 Provider 已验收。
- [x] WP3.1b 真实 Codex app-server 只读协议观察：先冻结版本化
  `initialize`/`thread`/`turn/*` descriptor 与能力探测，严格限制为 read/stream
  观察和有界、脱敏的失败事件；未知方法和 schema 继续 fail closed。不得把
  `thread/start`/`turn/start` 映射为 delegation runtime，直到真实 event-stream
  合同完成版本化验收。当前已完成本机 synthetic-model turn/item smoke 与
  Codex-only 只读活动带、同一 HostConnection 内最多 200 条的内存重连 replay、
  buffer gap/reset 合同与 1440px/390px UI smoke；真实外部模型、SSH Tier-2、
  Provider 版本漂移及 Gateway/HostConnection 替换恢复进入低频真机验收。
- [x] WP3.1c Codex SSH PTY 切片 A：远端 loopback app-server + SSH local forward +
  Gateway 本地 node-pty TUI；明文 capability token 只在 Gateway 内存/子进程 env，
  远端仅 SHA-256；显式 managed-websocket、online、Gateway CLI 可解析、远端
  serverVersion 完全一致才开放；本地 TUI 使用专用空目录，远端 cwd 仅校验；
  PTY 退出后重开重新获取 target/version/Workspace 并原子替换；SSH 终端提示
  `@` 来自 Gateway 本机。WSL 真实拓扑 smoke 通过（0.172.0）。
  未完成：真实审批重放/owner 竞争、强杀后远端 app-server HUP 验收；`ssh -tt`
  远端 TUI 保留为后置 spike。
- [x] WP3.1d Codex SSH 终端 Gateway HTTP/WS 闭环：新增
  `scripts/smoke-codex-ssh-terminal-http.mjs`，HTTP 建 terminal + 鉴权终端
  WebSocket 输入 `/`、`status`、Enter 并读 TUI 输出；断线 exit、重开、DELETE
  清理、优雅关闭回收隧道与远端 app-server、8060 与默认凭据不变。过程中修复
  `notLoaded` 重开 502 与 Windows conhost 占用 spawn 目录两个真实 bug。
- [x] WP3.2 AGY 复用现有原生 conversation ID 与 stream-json 接口；写操作按 Host 所有权路由。工程/合同级完成；真实用户模型/凭据验收进入低频清单。
- [x] WP3.3a Claude Code transcript 读取与本机原生 PTY 可写续接：已完成 bounded transcript、
  `claude:<nativeId>` 精确身份校验、verified Workspace cwd、显式 `claudeBin`/`CLAUDE_CONFIG_DIR`
  和 `claude --resume <nativeId>` ConPTY/WebSocket 输入输出；Claude 自己处理 `/`、`@` 与权限提示，
  Hub 不伪造 Composer `send`、approval 或 input owner。本机 Host 对话框现可直接配置
  `claudeBin`；Host API 校验长度/控制字符并支持空值清除，Provider descriptor 在没有
  `CODEX_HUB_CLAUDE_BIN` 时也可报告本机 `terminal=supported`。该配置切片已通过隔离
  API 集成、表单单元、Host 对话框与合成 PTY smoke 验证：非法值 400、空白清除、
  descriptor 随 Host `claudeBin` 翻转，SSH Host 仍保持 `terminal=unsupported`。
  真实用户 Claude 会话验收与 SSH Claude PTY 仍属于未完成的 WP3.3c，不因此改变 WP3 状态。
- [x] WP3.3a-1 Claude 本机 PTY 输入回执隔离测试：抽出 `writeClaudeTerminalInput`，
  覆盖 ack、非法/超大帧、backlog、PTY 未运行与 write 异常；能力文案明确 ack
  不代表 turn 完成，`send=unsupported` 与 SSH 边界不变。
- [x] WP3.3b Claude 真实 CLI 隔离 smoke：通过真实隔离 Gateway、登录 Cookie、Host/Workspace
  验证、鉴权 WebSocket 和 PTY 路由，使用独立 `CLAUDE_CONFIG_DIR`、合成会话和测试 binary
  验证精确 `--resume` 参数、输入回执、退出/重启重连和 transcript JSONL 回写；该 smoke
  不使用真实账号、默认 `HOME`、默认凭据或真实项目，真实用户会话仍需单独验收。
- [x] WP3.3c Claude SSH PTY：`ssh -tt` + 远端 verified canonical cwd + 显式 Host
  `claudeBin` + transcript 绑定的 native session；原始字节转发，ack 不代表 turn
  完成；断线 HUP + PID/argv 双重匹配回收。WSL sshd 隔离 smoke 覆盖 sshTty/resume/
  reconnect/disconnectCleanup/deleteCleanup/transcript 与 Gateway 密钥不外泄。
  剩余边界：远端 resize 为 no-op，回收 best-effort，机器断电/Gateway 强杀未覆盖，
  真实用户 Claude 账号未验收；Codex SSH PTY 仍属 WP3.1。
- [x] WP3.4 每个 Provider 声明 discover/read/stream/send/interrupt/approval/fork/slash/mention/terminal 等能力；UI 按能力呈现，不伪装统一支持。工程/合同级完成，矩阵测试见 `server/test/provider-input-capability.test.ts`。
- [x] WP3.4a 原生输入通道描述：descriptor 增加 `nativeInput.slash/mention`
  （`native-pty | native-transcript | unsupported | unknown`），与结构化
  Composer 能力分开；Codex/Claude 本机 PTY、SSH、AGY 的矩阵已用测试固定。
- [x] WP3.4b 剩余能力逐个 Provider 的真实协议差异进入低频真机验收，尤其 fork/approval/mention；自动化契约固定 `unknown` 不升级为支持。
- [x] WP3.5 原生 `/` 命令从 Provider 提供；输入默认原样透传，工作台不重写命令语义。API fixture 断言结构化发送逐字保留原生 `/` 形状草稿。
- [x] WP3.6 原生 `@` 与工作台 `@session` 选择器分离；工作台引用以显式 chip 插入，不吞掉 CLI 原有输入。`@file` 只在 descriptor 明确 `mention: unsupported` 时由工作台接管。
- [x] WP3.6a 原生输入能力矩阵与显式终端交接：Provider descriptor 分开描述
  structured 与 native PTY，未验证通道保持 `unknown`；新增
  `ComposerInputHandoff` 与 `terminalHandoff`，bracketed paste 只写入精确 draft
  且不附加 Enter，结构化发送按原文提交。Codex app-server 链路不变；真实 TUI
  paste 接收进入低频真机验收，WP3.6 / WP3 工程/合同级完成。

**验收：**Codex/AGY 原有控制不回归；Claude transcript 与 PTY 控制状态分别标注。
Claude 的 PTY 写入只表示原始字节已写入终端，不等价于结构化 turn 完成或 Provider 独占；
不依赖屏幕抓取伪造结构化事件。

**WP3.1b 当前切片：**新增 `server/src/codexProtocolObserver.ts` 与版本化
`codex-app-server.v2` descriptor。观察器只接受明确的 `turn/started`,
`turn/completed`, `item/started`, `item/completed` 通知，输出 bounded 的
thread/turn/item 身份、状态、item 类型和脱敏错误；不保留原始 params/transcript，
不发送任何 Provider 写请求。未知方法、缺失身份、未知状态和非法 schema 均返回
`null`。`HostConnection.subscribeObserved()` 将观察器接到独立订阅面，原有
`subscribe()` raw notification 语义保持不变；观察 listener 异常不会影响 transport。
新增 `GET /api/hosts/:id/codex/observer` Host 级 SSE，只发送
`observer-descriptor` 和 `codex-observed`，支持可选 `threadId` 过滤；每个
`HostConnection` 保留最多 200 条已脱敏观察事件。SSE `Last-Event-ID` 使用连接
epoch + 单调序号，当前连接内可重放；cursor 非法、超前、缓冲溢出或连接替换时
发送明确 `observer-reset`。缓冲只在内存，不跨 Gateway 重启；不转发 raw
params/transcript，也不提供任何写入口。连接关闭时取消订阅，未知 Host、非法
`threadId`、disabled Host 和连接失败分别返回明确的 404/400/409/502。API fixture
已覆盖错误边界、descriptor、合法 started/failed 事件、thread 过滤、错误/绝对路径
脱敏、断线后 cursor 重放及 raw 字段不泄露；UI smoke 覆盖 1440px/390px。SSE 建连
成功不等于 Provider/runtime 成功。真实 Provider 外部模型/SSH event stream、
版本兼容和 Gateway 重启恢复仍待验收。

**WP3.1 当前验收进度：**

- Host observer SSE 已实现 bounded replay：每个 HostConnection 保留最近 200 条
  脱敏结构事件；`Last-Event-ID` 游标绑定连接 epoch，非法/future/
  connection-replaced/buffer-overrun 时明确 reset。API 集成测试验证客户端断开后
  重连可取回同一失败事件与原 cursor；reset 不伪装为状态快照。
- Observer 消费端严格校验 v2 descriptor 与 cursor，历史 gap 时清空本地活动并提示；
  Edge smoke 在 1440px/390px 验证只读活动及零写请求。
- 合成 app-server 集成 fixture 已覆盖空闲会话发送的 model/effort/readonly 参数、运行中 steer、`thread/queue/add`、活动 turn interrupt、无活动 turn 拒绝，以及外部 writer 冲突后的排队回退。
- 合成 app-server fixture 已覆盖 SSE 首次 snapshot、turn 增量通知和 `Last-Event-ID` 重连重放；断开连接会在 Provider 异步读取期间清理监听器。
- 合成 app-server fixture 已覆盖会话内审批请求、pending 列表、跨会话回执拒绝，以及正确会话将相同 JSON-RPC ID 和 decision 回传给 Provider。
- 本机 Codex CLI `0.172.0` 在隔离临时 `CODEX_HOME` 下完成真实 app-server `initialize` 与空 `thread/list`；未使用真实用户会话、未发起模型请求。
- `/` 边界：app-server `turn/start` 接收的是用户输入，不等价于交互式 TUI 的 slash 命令解析；当前协议检查未发现 TUI slash 命令目录或分发方法。Composer 不再展示伪装成原生命令的本地命令菜单；Codex descriptor 明确声明 `slash: unsupported`，形如 `/command` 的草稿在发送、排队和 steer 前会被拦截并说明当前 Composer 不支持原生 slash 命令，避免静默当普通 prompt 发送。descriptor 声明 `supported` 或 `unknown` 时不拦截、不改写草稿；描述读取失败时保留保守拦截。多段 Unix 路径（如 `/home/project/file`）不匹配此拦截。此保护不代表原生命令已接入。
- `@` 边界：工作台继续提供 `@file` 工作区文件选择；其他 Provider 原生 mention 语法不由通用 Composer 重写。
- WP3.4 已增加只读 runtime capability descriptors：`GET /api/providers` 和按 Host 的 Provider 查询；当前采用保守静态能力，Codex 原生 `slash`/`mention` 标为 unsupported，AGY 未验证能力标为 unknown，Claude 写路径标为 unsupported。New Session 与 Composer 已消费该描述；只读会话控件和更多 Provider 行为仍需继续统一。
- WP3.4/WP3.5 前端切片：新增纯 `web/src/lib/providerCapability.ts`，统一把 `CapabilitySupport` 映射为 Supported / Unknown / Not supported 与稳定 tone；Composer 只在 capability 非 `supported` 时显示状态 chip，`send`/`interrupt` 的 `unknown` 保持写入关闭。原生输入按 Provider 声明分流：`slash: unsupported` 才拦截并解释，`supported`/`unknown` 原样透传；工作台 `@file` picker 仅在 `mention: unsupported` 时接管 `@`，`supported`/`unknown` 不吞原生命名；descriptor 读取失败时保留既有兼容行为。该切片不新增 Provider 命令 API，也不证明未知通道的 CLI 解释行为。
- New Session 按 Host 能力筛选可创建目标，Composer 按所选 Host/Provider 的能力控制发送和打断；Claude 仅支持索引发现，未支持 transcript 读取。原生 `/` 不会因为 descriptor 更新而被普通消息接口放行。
- Windows 本机 Edge 已用隔离 Hub 和多 Host fixture 验证 1440px、390px 的新建目标筛选、Claude 禁用状态、`/model` 不发送、Codex 工作区 `@file` 选择。命令为 `npm run smoke:providers`；不替代真实 CLI 验收。
- Provider 描述通过已存在的连接报告运行状态，不在查询时探活。实测隔离 Hub 通过本机真实 Codex `0.172.0` 握手取得版本，断线后清除版本并标为离线；未使用真实账户或提交模型请求。AGY/Claude 不推断原生版本，仍待单独验证。
- 隔离 PTY smoke 已在 Windows ConPTY / Codex `0.172.0` 验证 `--no-daemon` 和 TUI `--remote` 连本机 app-server 两条路径：原生 `/` 补全、执行 `/status`、原生 `@` 文件候选。复跑见 [`scripts/codex-pty-smoke/README.md`](../scripts/codex-pty-smoke/README.md)。
- 同一隔离会话实测：原生 TUI 附着时结构化客户端仍可提交；该连接重建后，TUI 可提交且新连接收到同一会话的完成事件。不能用共享 app-server 的连接状态或 `active writer` 回退来实现通道互斥。
- Codex 结构化审批使用 Hub 生成的申请 ID，绑定原始连接及会话；关闭连接、Provider 标记已处理或已提交决策时失效，重连不重放旧审批。实测 Hub 直连复用原生 ID 不串单，并用实际 Agent 进程连接合成 app-server 验证转发及上游断线清理；旧 Agent 需升级才可转发结构化审批。
- Gateway 创建或 fork 的 Codex 会话登记结构化写入权。发送、steer、排队、打断和审批检查通道归属；在写入结果不明时保留 operation ID，阻止后续写入重放及换手。旧会话仍走兼容路径，不声明独占。
- 内部换手守卫不再接受调用方提供的布尔检查结果；它直接读取 `thread/read` 的 loaded/active 状态与 active flags、分页读取 `thread/queue/list`，并检查 Gateway 当前连接上该线程的待处理请求。状态缺失、未加载、协议未知、队列读取失败或游标异常均拒绝换手。
- 隔离共享会话 smoke 用本机 Codex CLI `0.172.0` 实测：重连客户端能看到 `thread/read` 从 active 到 idle、`thread/queue/list` 从有项目到空；门控模型响应确保检查发生在活动 turn 中，并确认被删除的队列项未执行。测试只使用临时 `CODEX_HOME`、回环 app-server 和合成端点。
- 隔离共享会话 smoke 还触发了原生 TUI 发起的合成 shell 审批；另一结构化客户端通过 `thread/read` 观察到 `waitingOnApproval`，待批准命令未执行。模型端点仅绑定回环地址，子进程使用临时 `CODEX_HOME`。
- SSH 共享会话候选拓扑已有 command 与 file-change approval 的端到端验收：`scripts/smoke-codex-ssh-approval.mjs` 将隔离 Linux Codex `0.172.0` app-server 仅绑定远端 loopback，通过临时 SSH local/remote forward 同时连接 Windows TUI 与 observer。command approval 仅在 provider 公布 `cancel` 后回执原 JSON-RPC request ID；file-change approval 按 `0.172.0` 的 `itemId`、`turnId`、`threadId`、`startedAtMs` 参数和独立 response schema 回执 `cancel`。两个 turn 均到达终态并回到 idle，合成 command/file marker 在回执后和 app-server 停止后均不存在。验证要求 Windows/Linux CLI 版本匹配（本次均为 `0.172.0`）；Windows app 内置 `0.171.0-alpha.13.2` 对 Linux `0.172.0` 时未能 attach。此为隔离验证，不代表 Gateway 产品 SSH PTY 已实现或可启用。
- SSH HostConnection 可按 Host 显式选择受管共享 app-server transport；未设置时仍使用现有 `codex app-server proxy`。受管路径让远端 Codex app-server 只绑定 loopback，Gateway 通过专用 SSH local forward 连接其 WebSocket；该 WebSocket 是 thread/queue/approval 等结构化操作的唯一 Host transport。token 明文仅留在 Gateway，远端收到 SHA-256；SSH 子进程关闭时按唯一 PID 文件和进程参数 token hash 精确清理远端 app-server。
- Windows-to-WSL 产品 Gateway smoke 已通过：启动真实 `server/dist/index.js`，通过 HTTP API 创建隔离 SSH Host、远端 Workspace 和 Codex thread；强制终止 Gateway 子进程树中的唯一 SSH local-forward 后，确认 Host 变为 offline、旧 app-server 进程和 listener 消失。下一次模型列表请求触发重连，`fresh=1` 经新连接读取到相同 thread ID 与 cwd，Host 回到 online 且仅一个 runtime。随后停止隔离 sshd，确认 Host offline 且远端 runtime 清理；重建 `/run/sshd` 并重启 sshd 后，再次读取到同一 thread/cwd 和唯一 runtime。正常 stdin `shutdown` 退出码为 0 并清理 replacement runtime。Full approval fixture 也通过。复跑说明见 README “隔离 SSH smoke”。
- Gateway 正常退出现在停止新 HostConnection 获取，等待现存 Host cleanup 与 HTTP server close；HTTP client/WebSocket 最多等 2 秒后强制关闭，整体超过 7 秒 grace period 会以失败退出，给 SSH child 回收及有界远端 cleanup 留出时间。Tauri sidecar 等待时间调整为 9 秒。此验收不代表进程被强杀或机器断电也能清理远端 runtime。
- `server/test/codex-input.test.ts` 的确定性 HostConnection fixture 现在覆盖 command 与 file-change approval 的原生 ID 回执、错误 thread 拒绝、Provider resolve、transport disconnect 失效，以及 reconnect 后相同原生 ID 映射到新的 Hub ID。该 fixture 不模拟实际 Codex CLI/app-server 的请求分发。
- 新增 `server/src/codexNativeAdapter.ts`：单机 Codex 委派只允许固定的 `codex/native/start|events|cancel|collect` 结构化请求，descriptor 为 `native-structured`，并在 transport 前校验 ID/cursor、严格校验事件与结果 schema；不接 ACP、PTY、shell、任意 SSH command、HTTP 路由或真实模型。`server/test/codex-native-adapter.test.ts` 覆盖固定方法、坏响应、取消未知结果和非法输入。
- 该 adapter 仅完成 ProviderAdapter 边界，不代表 WP3.1 或 WP8 已可自动调度；下一步是把它接入受控的单机 HostExecutor/WSL Tier-1 fixture，并继续保持真实 acceptance runner 关闭。
- Gateway 层 stale approval 已有真实产品 smoke：触发 managed SSH pending command approval 后终止唯一 local-forward，SSE 收到 `request-invalidated`，旧 Hub approval ID 回执返回 404，重连后的 `/requests` 与 SSE `request-state` 均为空。由于 managed disconnect 会销毁远端 app-server，这不等价于同一 Provider 实例的 approval replay；独立 Provider replay 仍需单独的持久 app-server fixture。
- 同一 app-server 的 Provider approval replay 已有独立 SSH fixture：observer A 收到 command approval 后断开其 WebSocket，observer B resume 同一 thread 并收到同一审批的 request ID 与完整 payload；只在 B 收到的 decisions 含 `cancel` 时回执。turn 到达终态、thread 回到 idle、marker 不存在，且断连前后 app-server PID 相同。另一条用例由 A 持有审批、断开后由 B 取消，再由 observer C resume，确认已解决审批没有再次重放。Windows/Linux CLI 均固定为 `0.172.0`；本版本两轮观察到原生 request ID 相同，但不把此行为外推为跨版本协议保证。
- managed SSH 远端清理在 pending approval 下先按 PID/token hash 精确发送 `TERM`，等待短窗口后仍匹配同一 token 的进程再发送 `KILL`，避免 approval 阻塞导致 runtime 残留。该路径已有真实 product-only smoke 和 cleanup 命令断言。
- 仍未验收：其他 server-request/elicitation/user-input 类型、本机 TUI attach 到 SSH managed app-server、断连时 owner/queue/handoff 与并发换手、Gateway 强杀/重启、SSH PTY 的远端 cwd 和 PTY 生命周期。因此 SSH PTY 仍保持关闭。
- PTY 子进程异常退出后，重复打开不再直接重新 launch：对仍由 `pty` channel 持有的受管会话先以 SQLite owner fence 锁定输入，再经该 Host 的 canonical observer 核对 thread idle、queue 为空及无 pending request；任一结果不明确或有活动时拒绝恢复。服务层测试覆盖 active turn、approval、queue、pending request、observer failure 与检查期间并发写入。
- 输入仲裁现在由 SQLite 状态机和 CAS 管理：写请求 reservation 阻止并发写者，dispatch 前持久化 operation ID；明确成功/拒绝释放占用，未知结果保留为 `outcome_unknown`。换手检查期间持久化 `switching`，成功切换时递增 owner epoch。
- Gateway 启动恢复把残留 `dispatching` 标为 `outcome_unknown`，不会重放；未 dispatch 的 `reserved` 与只读检查中的 `switching` 可安全回到 `ready`。带 operation ID 的 `switching` 表示人工核对进行中，Gateway 重启后回到 `outcome_unknown`。旧版 `unresolved_operation` 列会迁移到新状态。
- 新增 Gateway 本机受管 Codex TUI：`node-pty` ConPTY 启动原生 `codex resume --remote`，xterm.js 在共享 React UI 中按需加载。HTTP 创建/归还端点绑定 Hub 登录用户；WebSocket 校验同源 Origin 与 HttpOnly 登录 Cookie。每个会话只允许一个终端连接，重连只恢复观察，不自动重放未确认输入。
- PTY 输入与结构化消息共用 SQLite owner/CAS 守卫；用户显式打开 TUI 才将输入权从 `structured` 换到 `pty`，显式“Return control to chat”在确认 idle、无审批、无排队项后换回并结束 PTY。关闭面板/断开 WS 只 detach，Gateway 退出会杀掉受管 PTY。PTY `input-ack` 仅代表输入已写入终端，不表示 CLI 或模型已处理。
- 真实 Windows ConPTY / Codex `0.171.0-alpha.13.2` 隔离 smoke 验证首次结构化消息、原生 slash 补全、`/status`、只读会话信息、显式换手和再次查询 owner。测试使用临时 Hub/`CODEX_HOME`/Workspace 和回环合成 Responses fixture；没有登录或请求外部模型。此前的 Rust smoke 另验证原生 `@file` 候选。
- Gateway 重启验收：隔离 Windows ConPTY / Codex CLI `0.172.0` smoke 真实关闭 Hub，重启并复用同一临时 SQLite/`CODEX_HOME`/Workspace；确认 owner 仍为 `pty/ready`、新 Gateway 创建新 PTY/terminal ID、原生 TUI 恢复同一 session 并执行 `/status`，最后显式归还结构化输入权。`recoverAbandonedCodexInputOperations()` 不重置 `channel=pty`；PTY 进程本身不跨进程保留，而由用户重新打开时在 Hub 确认换手状态后恢复。测试不读取真实认证或发起外部模型请求。
- 空的新建会话在 Codex 首条消息前没有本地 rollout：终端 endpoint 会拒绝启动，且 owner 保持 `structured`；聊天发送首条消息时，仅对 Codex 明确返回的“尚未 materialized / no rollout”错误允许直接启动首轮，不放宽其他未知 Provider 错误。
- unknown 输入有显式恢复入口：终端展示 operation ID，用户确认此前输入可能已送达且不会重发后，服务端以保留该 ID 的 CAS 锁执行实时核对。只有 thread/read 明确 idle、无待处理请求且完整队列为空才清除 unknown；Host 离线、状态异常、活动 turn、审批、队列、错误 ID 或并发核对均失败关闭。恢复后保留原输入 channel、递增 owner epoch；重启中断核对则仍为 unknown。
- SSH PTY 前置条件与边界见 [ADR 0006](adr/0006-remote-codex-pty-shared-transport.md)：SSH Host 默认仍用 `codex app-server proxy`，可显式选择受管远端 loopback app-server + SSH 本地端口转发，让 Gateway observer 和原生 TUI 连接同一实例。直接 `ssh -tt codex resume` 未证明共享 turn/approval 状态，不能启用。隔离 smoke 已在 Windows/Linux Codex CLI `0.172.0` 版本匹配时验证 observer 的 `initialize`/`thread/start`、TUI 输入/完成事件、command 与 file-change approval 的正确 `cancel` 闭环，以及 Gateway local-forward 断开重连和 sshd 停止/恢复后的同 thread/cwd 恢复；两个 approval marker 均不存在，正常 Gateway shutdown 回收远端 runtime。独立持久 app-server fixture 现已验证 command approval 在 observer WebSocket 断开后由另一 observer resume 并取消，以及已解决审批不再重放；这不是 Gateway 重启恢复测试。旧隔离运行错误回执 `decline` 后的命令结果仍未知，不能由新 fixture 追认。其他请求类型、owner/handoff、Gateway 强杀/重启和 SSH PTY 远端 cwd/生命周期仍待验证；不启用产品 SSH PTY。
- 当前 PTY 仅支持 Gateway 本机的 Hub 管理 Codex 会话；Gateway 重启后的本机 PTY 恢复已通过隔离 smoke，旧/外部会话、SSH Host、Claude/AGY PTY 尚未验证。不能将终端回执当作 turn 完成或独占 Provider 控制。WP3.1 工程/合同级完成，真实外部/SSH 验收见低频清单。
- WP3.1b 只读请求清单与 handoff diagnose：新增纯 `server/src/requestInventory.ts`，按 app-server `ServerRequest` 方法固定分类 `approval` / `user-input` / `elicitation` / `tool` / `auth` / `attestation` / `other`；`GET /api/hosts/:id/requests` 兼容加入 `inventory`；新增只读 `GET /api/hosts/:id/sessions/:sid/input-control/diagnose`，复用 `inspectCodexHandoffState` 返回活动 turn、队列、按 method 分类的 pending requests、owner 状态与 blockers。该路由不写 switching/transfer、不 resume、不应答请求。Approval Inbox 将原先的“其他请求数量”改为 Host/thread/method/时长/Open 只读行；审批 decision 仍只走原会话 composer 和既有写路由。

## WP3.7 · 通用 `AcpProviderAdapter` 与原生 `agy acp`（阶段 2）

**优先级：P1。依赖：WP2.7、WP3.1a/WP3.1b、WP4.2f/WP4.2g、ADR 0017。状态：Done。**

- [x] WP3.7.1 Gateway Adapter 层新增通用 ACP 客户端：本机 stdio 与 SSH 远端 stdio 两种 transport；版本化 descriptor、能力 inventory、严格 schema/帧大小/超时/取消；未知方法、缺失字段、版本漂移 fail closed。
- [x] WP3.7.2 Codex 原生 `app-server` 链路保持不变：不把 Codex 迁到 ACP、不替换 Gateway 控制面、不改现有 owner/approval/PTY 语义；ACP 与 Codex 并存且可按 Host/Provider 选择。
- [x] WP3.7.3 首批接入原生 `agy acp`：结构化 update 流、审批/权限请求、取消、终态、真实上下文体积与步数元数据（如果协议提供）；不可用字段显示 unknown，不从猜测或文本抓取补齐。
- [x] WP3.7.4 SSH ACP 只经 Gateway：浏览器不提交 command/env/cwd，不开放开发机入站端口；SSH 子进程和远端 agent 生命周期可回收，断线映射到 unknown 而非成功。
- [x] WP3.7.5 配置化扩展预留：Gemini CLI / OpenCode / Cursor CLI / Copilot CLI / `claude-agent-acp` 以显式 adapter 注册；未验证 descriptor 默认禁用，不静默探测或自动启用。
- [x] WP3.7.6 证据与测试：ACP contract fixture、local stdio smoke、WSL SSH stdio smoke、审批/取消/断线、原始 stdout 不泄漏；1440/390 UI 显示结构化流与真实能力；`npm test` 688/688、`typecheck`、`build` 全绿；CI 双绿 run [46945097482](https://github.com/piqiuni/ai-agent-workspace/actions/runs/46945097482)。

**WP3.7 已完成切片（2026-12-03，提交 `aa5dd1f`）：**新增 `server/src/providers/acp.ts` 与
`ACP_PROVIDER_REGISTRY`。ACP v1 stdio 客户端支持 local/SSH、超时、取消和进程
回收；`session/update` 映射为消息/思考/工具/usage/config；审批进入现有
session approval 与 Approval Inbox；rail `/agy/conversations`、全局 session
index、SSE、Composer 与横向 Tab 复用现有 AGY 路径。前端加入上下文/Token
成本/步数与 `thought_level`/model 选择器。证据：`server/test/acp-adapter.test.ts`、
`scripts/smoke-acp.mjs`、`scripts/smoke-acp-ssh.mjs`；WSL sshd 真实 SSH stdio
通过。边界：本机未安装真实 `agy`，其他 CLI 仍为注册表预留。

**可量化验收：**

- 同一 ACP fixture 在 local 与隔离 SSH 上通过 `initialize → session/new → prompt → update → cancel/terminal`；浏览器侧只收到脱敏结构化事件，无 raw stdio/进程参数/绝对路径。
- `agy acp` 至少一条真实隔离会话完成 prompt、审批和取消，并返回协议暴露的 steps/context 元数据；协议缺失时字段为 `null`/`unknown`。
- Codex 回归：既有 app-server 单测、SSH PTY、approval、owner 测试不下降；ACP 代码路径未参与 Codex 会话执行。
- 未验证的 CLI adapter 不会出现在可写 Provider 列表；UI 明确区分 structured ACP 与 PTY 兼容路径。
- ADR 0017 的边界被测试固定：无自定义 Handoff、无跨主机 ACP 传输、无浏览器 shell。

**边界：** 不替换 Codex `app-server`；不实现通用工作流编排；不把 ACP 当作跨主机传输层；不开放任意 Provider 写权限。

## WP4 · Windows 单主机 Gateway 与环境管理

**优先级：P1。依赖：WP1、WP3 至少一个可运行 Provider。状态：Done（2026-12-04，工程/合同级；真实 Tier-2、外部模型与安装包验收见 `docs/progress.md` 低频清单）。**

- [x] WP4.1 Windows App 负责 Gateway 生命周期；SSH 配置和私钥只留在 Gateway 主机。工程/合同级完成：Tauri sidecar 启停/探活、Host 配置与凭据边界不进入浏览器。
- [x] WP4.2 管理 SSH Host：添加、探测、启停、Provider 能力、路径映射、重连状态和错误详情。工程/合同级完成；WP4.2a–g 与 e1–e12 切片共同覆盖，真实 Tier-2 进入低频验收。
- [x] WP4.2a disabled Host 生命周期：公开状态固定为 `disabled`，描述不创建连接，probe/telemetry 在采样前返回 409 conflict；启用后恢复正常探测与采样。
- [x] WP4.2b Host 状态真实性：列表返回 `lastAttemptAt`、`lastErrorAt`、`errorKind`；Agent Host 使用持久化心跳时间，不再伪造 `Date.now()`。
- [x] WP4.2c Provider CLI 能力探测：local/SSH Host 可显式探测 `--version`，返回 available/missing/unsupported/unknown，并按 Host/Provider 缓存。
- [x] WP4.2d disabled Host 全链路守卫：连接、远端执行、媒体、服务代理、AGY、终端和 WebSocket 隧道在禁用后统一拒绝，不产生副作用。中心连接/子进程原语、Agent/AGY/Claude 适配器与 sessions/media/services/terminal 路由在 `enabled === false` 时返回 409 conflict/disabled，不产生 spawn、WS 或文件读写；服务 WebSocket 在 upgrade 阶段先关闭、不拨号上游。残余缺口：禁用后对既有 `HostConnection` 持有者的强制拆除未独立验证。
- [x] WP4.2f Tier-2 SSH 集成安全骨架：新增参数化 dry-run/preflight harness，强制专用账号、每轮唯一远端根、独立 `CODEX_HOME`/workspace/branch/SSH key/known_hosts 和临时 app-server 模式；默认不联网，显式 `--preflight` + `CODEX_SSH_TIER2_ALLOW_NETWORK=1` 才执行一次只读检查。WP4.2f-1 增加 `--profile <alias>` / `CODEX_SSH_TIER2_PROFILE` 与本机 `.env` profile，显式环境覆盖 profile；未知/重复键、profile 内的 `RUN_ID`/`ALLOW_NETWORK` 和缺失 profile 均在 SSH 前拒绝，`{runId}` 只由显式 8-32 hex `CODEX_SSH_TIER2_RUN_ID` 展开（ADR 0011）。WSL 继续作为 Tier-1；完整 Gateway 会话/审批生命周期留待后续切片。
- [x] WP4.2f-2 Tier-2 接入手册与本机只读检查：新增 `docs/tier2-zgca-pro6000-setup.md`，固化专用非 root 账号、每轮唯一 `runId`/远端根/分支/`CODEX_HOME`/SSH key/known_hosts 和临时 app-server 的隔离边界；`scripts/verify-tier2-profile.ps1` 只检查本机 profile 与 Git 忽略状态并调用官方 dry-run，不启动 ssh、不创建用户、不写远端文件。本轮未连接真实主机，真实 Tier-2 仍需专用 profile 与人工批准后执行。
- [x] WP4.2g SSH Host 配置完整性：浏览器 `HostInput`/`HostDialog` 补齐 `sshKnownHostsPath` 与 `codexSshTransport`（默认 `proxy`，`managed-websocket` 仅作为高级 transport）；非 SSH Host 不提交这两项，不改变 HTTP-only 服务预览或 UI SSH WebSocket/HMR capability gate。验收：`web/test/host-form.test.ts` 6 项、`npm run smoke:host-dialog`（创建/编辑字段回写、非 SSH 不泄漏字段、390px 无横向溢出）、`npm run typecheck`、`npm test`（231/231）；`codexSshTransport` 不参与 Host 身份比对，缺少该字段的旧 SSH 行保存或切换 transport 后仍保留 verified `path_mappings`/`media_refs`，只有 `sshTarget` 等身份变化才撤销；可选 SSH 字段以 `null` 或空白显式清空，非 SSH Host 不接收也不回显。未连接真实主机；WP4.2 工程/合同级完成，真实 Tier-2 进入低频验收。
- [x] WP4.2e Host 路径映射：按 ADR 0009 固化 Host 语义、Workspace 相对引用和 verified mapping，并接入媒体、会话、exec、fork 与 PTY 授权。工程/合同级完成，浏览器不提交 `hostRoot`/`localRoot`。
- [x] WP4.2e-1 Host 路径语义与 Workspace 相对解析：新增 `HostPathSemantics` 契约和纯函数 `server/src/hostPath.ts`，只读解析 `workspace:<id>/<relative>`；显式传入 Host 语义，拒绝 bare path、NUL、`..` 越界、绝对路径混入、错误平台、设备路径和跨 Workspace，覆盖 posix、win32 drive 与 UNC。持久化 `PathMapping`、verified mapping、设置 UI 和写委派仍未实现。
- [x] WP4.2e-2 Host 语义暴露与媒体只读安全切片：`HostConfig`/Host 描述增加只读 `platform`、`caseSensitivity`、`homePath`，默认 `unknown`/`unknown`/`null`，不由浏览器 `HostInput` 写入、不从 Gateway OS 推断；媒体 GET 移除 WS/Agent 失败后读取 Gateway 本地文件的回退，固定脱敏错误；已知平台时用 `hostPath` 词法校验错误平台、`..` 与 `~`（仅 Host 上报 home）。持久化 `PathMapping`、verified mapping、Host 上报写入与设置 UI 仍未实现。
- [x] WP4.2e-4 verified workspace root：新增 `path_mappings` 表、`PathMapping` 契约和 `POST /api/workspaces/:id/verify`。local Host 由 Gateway 自身 adapter 做 `stat`/`realpath` 报告；SSH Host 通过有界只读 `pwd -P`、`uname -s`、`$HOME` 报告；WS/Agent 固定 `platform_unsupported`。浏览器不提交语义；成功写 `verified`，失败写 `failed`，Host 身份变化或禁用时清除映射。本切片尚未把 verified mapping 接入媒体、会话、fork、exec 或 PTY。
- [x] WP4.2e-5 media scope enforcement：`media_refs` 增加 `scope`/`workspace_id`；上传保持 trusted-upload scope，`POST /api/hosts/:id/media/ref` 必须带 `workspaceId` 且只允许 verified `PathMapping` 内的路径；token 读取和 `localImage.media` 在每次解析时复核 Workspace 归属与根目录；`localImage.path` 必须显式带 `workspaceId`，裸路径拒绝；Workspace 删除/失效/换根与 Host 身份变化会撤销 scoped token。session cwd 已在 WP4.2e-7 接入，exec cwd 已在 WP4.2e-8 接入；fork/PTY 与写委派仍待接入。
- [x] WP4.2e-6 symlink realpath containment：workspace-scoped token 读取、`/media/ref` 铸造和 `localImage` 解析在词法 scope 后追加 Host 侧 realpath 校验。local 使用 `fs.realpath`，SSH 使用有界只读 `realpath`/`readlink -f`，WS/Agent 明确 `platform_unsupported`；Workspace 内 symlink 指向根外返回 403，目标不存在或根变化返回 409。上传 scope 不变。
- [x] WP4.2e-7 session cwd scope：新会话带 `workspaceId` 时必须取得该 Host 的 `verified` PathMapping，并把映射中的 canonical `hostRoot` 作为 Codex `thread/start.cwd` 与 AGY conversation cwd。Workspace 不存在或跨 Host 返回 404，未验证返回 409 `path_unverified`，失败发生在 Provider 调用之前；WS/Agent 无法生成 verified mapping，因此不能伪造 session cwd authority。
- [x] WP4.2e-8 exec cwd scope：`POST /api/hosts/:id/sessions/:sid/exec` 的显式 `cwd`、会话缓存 `cwd` 或显式 `workspaceId` 都必须落到当前用户与本 Host 的 verified mapping。旧 Terminal 的裸 `cwd` 只允许精确匹配 verified `hostRoot`；缓存 summary 只作为查找键，实际执行路径取映射根并通过 Host realpath containment。无 cwd 且无缓存 cwd 时保留 Provider 默认目录。所有路径拒绝发生在 `connectionFor`、`agentExec` 与 Provider `command/exec` 之前。
- [x] WP4.2e-9 fork target scope：`GET /api/sessions/forks/preview` 与 `POST /api/sessions/forks` 的 target Workspace 必须属于当前用户与 target Host，并取得 verified `PathMapping`。cross-Host/不存在保持 `404 not_found`，未验证返回 `409 path_unverified`，语义不足返回 `409 platform_unknown`/`platform_unsupported`。preview 暴露 canonical `targetWorkspaceRoot`，native fork、context fork、AGY 目标会话与返回 session 均使用该根；拒绝发生在读取 source、写入 fork 记录或调用 Provider 之前。
- [x] WP4.2e-10 PTY cwd scope：本机 Codex 原生终端的 `thread/read.cwd` 不再直接作为 PTY 工作目录，也不再使用 Gateway `fs.statSync` 猜测有效性。目录必须精确匹配当前用户与本 Host 的 verified `PathMapping.hostRoot`，再经 Host 侧 realpath containment 得到 canonical 根；未注册、映射失败、目录已删除或跨 Host 均返回 `409 path_unverified`。恢复已退出的 PTY 会重新授权，Workspace 删除或映射撤销后拒绝 relaunch。非 local Host 在建立连接前拒绝；WS/Agent 不借用 Gateway 文件系统。
- [x] WP4.2e-11 Workspace verification 设置界面：项目 Workspace 管理复用 `GET /api/workspaces` 的 `verification`，逐条显示 `localRoot`、`hostRoot`、state、`verifiedAt` 和 adapter error；`Verify path` 只按 Workspace ID 调用 `POST /api/workspaces/:id/verify`，浏览器没有 `hostRoot`/`localRoot` 输入。WS/Agent 显示 `Unsupported`，缺失 Host 显示 `Host missing`，禁用 Host 显示 `Host disabled`；SSH 仍可验证并在离线/失败时显示原因。`localRoot` 持久写入协议由 WP4.2e-12 补齐。
- [x] WP4.2e-12 local-only `localRoot` 元数据：`commitVerifiedPathReport` 只对 `local` Host 的 verified 映射写入 adapter 报告的 canonical `hostRoot`；SSH/WS/Agent 的 `localRoot` 固定为 `null`，浏览器提交的 `localRoot`/`hostRoot` 被忽略。该字段是只读 Gateway-local 元数据，不参与路径解析或授权，`hostRoot` 仍是会话、fork、exec、PTY 与媒体的唯一授权根；把远程根绑定到 Gateway 本地路径仍需要独立契约。设置 UI 仅对 verified local 映射显示值，远程 Host 显示不适用；删除 Workspace 或 Host 身份变化时照旧清除映射。ADR 0009 增加 Proposed 状态下的修订说明。验证：`server/test/workspace-local-root.test.ts`、`server/test/api.test.ts`、`web/test/workspace-verification.test.ts`，全量 143 文件 898/898 通过。
- [x] WP4.2e-3 opaque media refs：上传和显式 Host 文件挂载返回持久化、随机的 `media=<token>`；token 绑定用户与 Host、支持重启后读取、Range 和文本 `/file`，跨用户/跨 Host/过期 token 统一返回 404；默认拒绝裸 `path`，legacy 读取仅在显式开关下保留。该 token 只是间接寻址句柄，不替代 verified Workspace 授权；transcript 路径不会批量铸造持久 ref。
- [x] WP4.3 通过 SSH/Agent 串联开发机，不要求开发机公网入站端口；保留当前 codex-hub Agent 兼容。工程/合同级完成；真实 Tier-2 `zgca_pro6000` 专用 profile 进入低频验收。
- [x] WP4.3a Agent Host 低频遥测：`GET /api/hosts/:id/telemetry` 对 Agent Host 复用现有 outbound Agent `exec` 通道执行有界只读 `/proc`/`df` 脚本，不需要开发机公网入站端口；15 秒缓存、stale/offline 语义不变。WS Host 继续 unsupported；非 Linux 或 Agent 未连接/执行失败返回 unsupported/offline，不伪造指标。
- [x] WP4.3b Settings 环境汇总与显式资源采样：Settings > Hosts 显示 online 汇总、
  每台 Host 的遥测状态与 CPU/内存/磁盘百分比、错误分类、Probe 与 Refresh resources。
  打开 Settings 不再自动调用 `/api/hosts/:id/telemetry`，未采样行显示
  `Resources not sampled`；显式刷新最多 2 并发，跳过 disabled/offline/auth-required。
  `effectiveTelemetryStatus` 把超过 `expiresAt` 的 `fresh` 投影为 `stale`，过期缓存不再
  显示为 Fresh。Probe 复用既有 `POST /api/hosts/:id/probe`，启用 Host 后采样其资源。
  验证：`web/test/environments-summary.test.ts` 8/8、`npx tsc -p web/tsconfig.json --noEmit`、
  `npm run build:web`、`npm run smoke:host-dialog`（含“打开 Settings 零 telemetry 请求、
  显式 Refresh 产生 telemetry 响应”断言）。无 schema 变更；WP4.3 工程/合同级完成。
- [x] WP4.3c Agent connector 生命周期、pending 边界与遥测真值：新增
  `LifecycleController` / `stop()`；pending RPC 每 Host 256、全局 1024、单类
  256 封顶，审批去重历史 2000 条封顶；`bye` 结算 pending，不再 8 秒自动重放
  RPC。非 local Agent alias 遥测返回 `unsupported`，不误报 `offline`。
  `smoke:agent-lifecycle` 覆盖 local/WSL 与 `--profile` fail-closed；真实
  `zgca_pro6000` 未运行，专用隔离 profile 缺失时继续拒绝 Tier-2。WP4.3 工程/合同级完成，
  真实 Tier-2 进入低频验收。
- [x] WP4.3d Agent 平台遥测真值：Agent hello 上报本地 runtime platform 并持久化
  到 Host config；Windows local runtime 明确返回 `unsupported` 与固定原因，未知
  平台使用有界 5 秒一次性 Node probe，macOS/其他平台同样 unsupported，Linux
  路径不变；unsupported 指标保持 null，WP4.5 排除而不按 0 排名。WP4.3 工程/合同级完成，
  真实 Tier-2 进入低频验收。
- [x] WP4.4 加入低频主机遥测：在线、CPU、内存、磁盘和数据更新时间；GPU 按厂商/驱动能力可选上报。
- [x] WP4.4a 收敛可信遥测契约：Windows 不伪造 CPU 0%，SSH 采样异步且同 Host 并发去重，错误信息脱敏，非 Linux 明确为 unsupported，客户端显示 fresh/stale/offline/unsupported 与 expiresAt。
- [x] WP4.4b HostDialog 资源自动刷新：首次读取后按 15 秒周期刷新；请求代次保证
  latest-response-wins，迟到响应和 effect cleanup 不会覆盖新状态。自动刷新不占用
  手动 Probe/Save 的 busy 状态。新增 `web/test/host-dialog-telemetry.test.ts`，
  验收定向测试 1/1、typecheck/build 通过。真实 SSH telemetry smoke 仍需专用非 root
  target，不由现有 `zgca_pro6000` root alias 代替。
- [x] WP4.5 将资源展示用于人工选择和调度建议；初期不自动把任务发往机器。只读建议与显式 Host 选择已落地，不自动派发或迁移任务。
- [x] WP4.5a 只读调度建议 API：`GET /api/hosts/recommendation` 复用 Host 列表与 15 秒 telemetry 缓存，仅对 enabled local/SSH Host 按 CPU/内存/磁盘余量排序，返回 score、稳定 reasons、telemetry freshness 与 `excluded`；disabled/WS/Agent/stale/offline/error 明确排除，样本过期即使 status 为 fresh 也按 stale 处理。纯计算模块不写 DB、不建连接、不启动 Provider、不改变任务路由，人工仍须显式选择 Host。
- [x] WP4.5b 新建会话人工选择接入：打开 `NewSessionDialog` 时读取只读建议；仅在用户没有指定或手动选择 Host 时预选第一名，并在 Host 选项中显示 headroom 分数。建议失败不阻塞手动选择，过期/离线 Host 不会成为推荐结果。
- [x] WP4.5c Agent Host 候选与排除原因：`GET /api/hosts/recommendation` 和纯排序器在 Agent telemetry 可用的前提下纳入 enabled Agent Host；仍要求 fresh、未过期、有资源信号才排名。non-Linux/unsupported、offline、stale、error、缺失样本继续进入 `excluded`，WS 保持 unsupported。前端沿用 New Session 的显式 Host 选择与“可改选”提示，不自动派发、不迁移任务。
- [x] WP4.6 Gateway 离线、认证过期、SSH 失败和操作结果未知都可区分，写操作不自动重放。工程/合同级完成；Provider 侧原生 approval 重放语义进入低频协议分析。
- [x] WP4.6a approval dispatch outcome：pending request 回执改为 `accepted | stale | outcome_unknown`。transport 在写入时抛错或关闭返回 409 `operation_outcome_unknown`，同时消费 Hub handle，绝不自动重放。Provider 是否会在 endpoint 重连后重放同一原生 approval request，无法从现有 fixture 判定，需 Astra High 协议分析；本切片不猜测该语义。
- [x] WP4.6b SSH/WS 传输失败分类：`probe.ts` 识别真实 `ChildProcess` 关闭文本 `app-server exited (code=255, signal=none)`、WebSocket `websocket error at <url>` 与 `transport closed`，统一归为 `unreachable`；同时覆盖 OpenSSH 的 `Connection refused`/`Could not resolve hostname`/`No route to host` 等大写措辞和 `exited (code=127, signal=none)` 的 `cli-missing`。Gateway 自身缺失 `ssh` 可执行文件不再误报为 Host 缺少 Codex CLI，归为 `internal`。HostConnection fixture 断言已建立连接关闭后的 `offline` + `unreachable` + `lastErrorAt`，以及 managed SSH 隧道失败的状态快照。SSH 代理仍丢弃 stderr，认证失败继续保守归为 `unreachable`；未改 UI capability gate、未接真实远端，未做真实 SSH 验收。验证：`npm run build:server`、`unit`/`codex-input` 定向测试 26/26、`npm test`（231/231）、`npm run typecheck`。WP4.6 工程/合同级完成，真实远端验收进入低频清单。

- [x] WP4.6c SSH/WS 认证失败与 host-key 分类：新增稳定 `host-key` errorKind；OpenSSH 认证失败归 `auth-required`，host-key → `host-key`，网络失败继续 `unreachable`/`timeout`。stdio proxy 与 managed-websocket 仅在内存保留最多 8 KiB ANSI-stripped stderr 尾部用于匹配，公开固定脱敏消息，不保存或返回原始 stderr。WS HTTP 401 归 `auth-required`；403 与普通网络失败保持 `unreachable`。决策见 [ADR 0021](adr/0021-ssh-host-key-error-kind.md)，API、Host 生命周期与双语 UI 同步覆盖。
- [x] WP4.6d Provider 探测分类：SSH auth → `auth-required`，Host key →
  `host-key`，网络 → `unreachable`，超时 → `timeout`，CLI 缺失 →
  `cli-missing`，Gateway 缺失 SSH → `internal`。auth/host-key 拒绝跳过
  login-status 探测，Provider 保持 unknown，只公开固定脱敏句子与稳定
  `errorKind`；ADR 0021、inventory、Host/New Session 与双语 UI 同步覆盖。

**验收：**Gateway 稳定管理至少三台开发机；SSH 凭据不出 Gateway；离线任务有明确状态；资源读数带 Host、采样时间和过期状态。

**WP4.2a 已完成切片：**`HostInput.enabled` 默认 `true`；禁用 Host 在 `GET /api/hosts` 中返回 `status: "disabled"`，`lastSeenAt`、`error`、`serverVersion` 为 `null`，且描述路径不创建 `HostConnection`。`POST /api/hosts/:id/probe` 在禁用时返回 `409 conflict/disabled`，`GET /api/hosts/:id/telemetry` 在调用采样器前返回同一 `409 conflict/disabled`，不启动 SSH、WS 连接或遥测采样。重新启用后 probe 与 telemetry 恢复正常。Probe 失败响应保留 `ok/detail/latencyMs`，并新增 `code: "upstream_failed"` 与 `kind: "auth-required" | "offline"`；禁用 probe 新增 `code: "conflict"`、`kind: "disabled"`。API fixture 通过 initialize 计数与 WS client 数验证禁用路径零连接，并覆盖启用、探测、再次禁用。验证命令：`npm run typecheck`、`npm test`、`npm run build`、`npm run smoke:providers`。WP4.2 后续切片已补齐这些边界，工程/合同级收口。\n\n**WP4.2c 已完成切片：**`POST /api/hosts/:id/providers/:provider/probe` 对 local/SSH Host 执行一次固定、有界、只读的 `<cli> --version`，复用 `runRemoteAsync` 并返回 `available | missing | unsupported | unknown`。Codex 使用 Host 的 `codexBin` 或 Gateway `CODEX_HUB_CODEX_BIN`；Claude Code/AGY 没有已验收的 CLI 契约，仅在显式配置 `claudeBin`/`agyBin`（或对应环境变量）时探测，否则返回 `unsupported`，不猜可执行文件名。缺失、超时、SSH 不可达和未分类退出分别映射为稳定摘要，原始 stderr 不返回客户端。结果按用户/Host/Provider 缓存 60 秒，同键并发共享一次探测；GET 描述保持被动并附带缓存 `probe`。Host 修改或删除会清除缓存。该路由是可重复诊断，明确排除 `Idempotency-Key` 操作回放；描述符中的 `probe` 为可选新增字段，在显式探测前为 `null`，不改变 `availability`/能力声明。测试使用 fake CLI fixture 覆盖 found/missing/timeout、缓存复用、强制刷新和 unsupported Host kind，API fixture 覆盖 missing/found/unsupported/disabled 契约。验证命令：`npm run typecheck`、`npm test`、`npm run build`。WP4.2 后续切片已补齐这些边界，工程/合同级收口。\n
**WP4.4/WP4.4a 当前切片：**`GET /api/hosts/:id/telemetry` 已实现并完成三台真实开发机验收。本机 Host 使用 Gateway OS 指标；Windows 不把 `loadavg=[0,0,0]` 伪装成 0% CPU。SSH Host 使用只读 `/proc`、`getconf`、`df` 命令，采样通过异步子进程执行，同一用户/Host 的并发读取共享在途探测，错误映射为不含密钥路径的稳定摘要，非 Linux 明确返回 `unsupported`。结果按 Host 缓存 15 秒并带 `sampledAt`、`expiresAt`、`fresh/stale/offline/unsupported` 状态，UI 始终显示状态和过期时间。`npm run smoke:host-telemetry -- zgca_pro6000 zgca tencent` 三台全部 `fresh`，第二条读取命中同一 15 秒缓存；主机名/用户经只读 SSH 确认：`aibox-r0555892b569-7c644b5979-z6vqt`（`root`）、`di-20261111042220-hgh85`（`root`）、`VM-0-16-ubuntu`（`ubuntu`）。指标来自只读 `/proc/loadavg`、`/proc/meminfo`、`getconf _NPROCESSORS_ONLN`/`nproc` 与 `df -Pk "$HOME"`，未创建文件、未启动 Codex、未访问默认会话。WS/Agent telemetry 与 GPU vendor adapter 保留为后续可选能力。下一步转入 WP4.2 Host 管理增强（添加、探测、启停、Provider 能力、路径映射、重连状态与错误详情）。

**WP4.2d 已完成切片：**`enabled === false` 现在是所有 Host 活动入口的统一拒绝条件。新增 `HostDisabledError` 携带 HTTP 409、`code: "conflict"`、`kind: "disabled"`，并统一返回 `{ error: "host is disabled", code: "conflict", kind: "disabled" }`。`hub.connectionFor` 在缓存/创建连接前拒绝；`HostConnection.ensureConnected`、`open`、`managedCodexTerminalTarget` 在 SSH、WS、RPC、PTY 与 managed cleanup 之前拒绝；`runRemote`、`runRemoteAsync`、`runRemoteInput` 在 `spawnSync`/`spawn` 之前拒绝。Agent 的 exec/queue/service/tail/window 适配器、AGY 列表/打开/发送/打断、Claude Code 元数据发现均先检查 Host 配置。sessions、media、services、AGY 与 Codex terminal 路由显式返回同一 409；API 错误处理兜底未捕获的禁用错误，避免 media fallback 或 502 吞掉拒绝语义。终端 DELETE 保持可释放 PTY，但禁用时不重新连接。测试使用 fake runtime 断言零 spawn/fetch/transport，并扩展 API fixture 覆盖 sessions/media/services/terminal 与 initialize/client 计数不增长；禁用→启用→probe 回归仍通过。验证命令：`npm run typecheck`、`npm test`（40/40）、`npm run build`。未修改 Provider probe，未提交。残余缺口：禁用后对既有 `HostConnection` 持有者的强制拆除尚未独立验证。

**WP4.2e-1 已完成切片：**`contracts.ts` 固化 `HostPathSemantics`（`platform: win32 | posix | unknown`、`caseSensitivity: sensitive | insensitive | unknown`、`homePath`）和 ADR 0009 的稳定错误词汇。`server/src/hostPath.ts` 提供纯函数 `parseWorkspaceRef`、`resolveWorkspaceRef`、`normalizeHostAbsolutePath`、`isHostPathWithinScope`：只做词法归一化，不读取文件系统，不调用 `process.platform`、`os.homedir()` 或 Gateway cwd。posix 拒绝反斜杠和盘符，win32 支持 drive 与 UNC 并要求合法根形状；`unknown` 语义拒绝一切绝对路径。引用必须带 `workspace:` 前缀并匹配目标 Workspace，`..` 一律拒绝，绝对路径不能嵌入 relative，设备路径（`\\?\`、`\\.\`、`/dev/*`）显式不支持。大小写比较由 Host 语义决定，`unknown` 按敏感比较（只收紧、不放宽）。本切片没有新增 HTTP 路由、持久化 `PathMapping`、设置 UI 或写委派；现有 Workspace CRUD 仍使用兼容的 `cwd` 校验。验证：`npm run typecheck`、`npm test`（47/47）、`npm run build`、`git diff --check`。提交：`b17abbc`；未修改 Provider probe、disabled guard。

**WP4.2e-2 已完成切片：**`HostConfig` 增加可选内部字段 `platform`、`caseSensitivity`、`homePath`；`GET /api/hosts` 描述统一附上语义，缺省固定为 `unknown`/`unknown`/`null`。这些字段不进入浏览器可写的 `HostInput`：显式 POST/PATCH 值会被忽略，测试断言仍返回 `unknown`；也不从 Gateway `process.platform`、`os.homedir()` 或字符串前缀推断。`hostPath.ts` 新增 `hostPathSemanticsFrom` 与 `expandHostHomePath`，后者只用 Host 上报的 `homePath` 展开 `~`。媒体 `GET /api/hosts/:id/media` 和 `/file` 仍通过 Host app-server 读取，SSH 保留有界远端回退，local 可读 Gateway 自身文件；WS/Agent 传输失败不再回退 `readLocalFile`，统一返回 `502 { error: "file is not readable through this Host" }`，避免原始传输错误携带 URL/路径/凭据。legacy 裸绝对路径和上传保持兼容；仅当 Host 已报告平台时用 `hostPath` 做词法校验（错误平台、`..`、设备路径、无 Host home 的 `~`）。`unknown` 语义不猜测分隔符、大小写或 home。未改动 Workspace CRUD、Provider probe、disabled guard，未新增 `PathMapping` 持久化或写委派。验证：`npm run typecheck`、`npm test`、`npm run build`；提交：`e2443fd`。

**WP4.2e-4 已完成切片：**新增 `PathMapping`/`PathMappingState` 契约和 `path_mappings` SQLite 表，按用户/Host/Workspace 持久化 adapter 报告；`GET /api/workspaces` 与 `GET /api/projects` 的 Workspace 增加 `verification`。local Host 的 report 使用 Gateway 自身的 `stat`/`realpath`、`process.platform` 与 `os.homedir()`；SSH Host 使用有界只读 `sh -c` 获取 canonical root、`uname -s` 与 `$HOME`，不读 Gateway home；WS/Agent 固定返回 `platform_unsupported`，不借用 Gateway `fs.*`。`POST /api/workspaces/:id/verify` 在 disabled Host 上不调用 adapter，成功写入 `verified` 并把语义回写 Host 配置，失败写入 `failed` 与稳定 code。Host PATCH 连接身份变化时清除该 Host 全部映射和语义，禁用 Host 时清除映射。本切片未接入媒体、会话、fork、exec 或 PTY授权，也未实现 `localRoot` 映射 UI。验证：`npm run typecheck`、`node --import tsx --test server/test/host-path-report.test.ts`、`node --import tsx --test server/test/api.test.ts`。

**WP4.2e-5 已完成切片：**新增 `server/src/hostPathScope.ts` 作为唯一授权解析器：要求 Workspace 属于当前 Host 且有 `verified` 映射，语义取自映射而不是 Host 默认值；支持 `workspace:<id>/<relative>`、verified 根内绝对路径和相对路径，拒绝 `..` 穿越、外根路径、跨 Workspace 与跨 Host。`media_refs` 增加 `scope = upload | workspace` 与 `workspace_id`；上传保持 trusted-upload，`POST /api/hosts/:id/media/ref` 必须带 `workspaceId`，返回的 token 绑定该 Workspace。`GET /media`/`/file` 与 `localImage.media` 每次读取都复核映射状态和路径范围；Workspace 删除、失败重验、换根和 Host 身份变化撤销 scoped token。`localImage.path` 必须显式带 `workspaceId`，裸路径返回 `400 path_mapping_missing`。浏览器 `openLocalFile` 按 Host + session cwd 匹配已登记 Workspace 后再挂载。仍未接入 session cwd、fork、exec/PTY 与写委派，legacy `?path=` 仍是 Host 级兼容通道。验证：`npm run typecheck`、`npm test`（56/56）、`npm run build`、`git diff --check`。


**WP4.2e-7 已完成切片：**`POST /api/hosts/:id/sessions` 带 `workspaceId` 时先确认 Workspace 属于当前用户与所选 Host（否则 `404 not_found`），再调用 `verifiedWorkspaceScope`，要求 `verified` 映射与已知平台/大小写语义（否则 `409 path_unverified`、`409 platform_unknown` 或 `409 platform_unsupported`）。通过的 canonical `hostRoot` 是唯一 cwd 来源：Codex 传给 `thread/start`，AGY 传给 conversation create，响应 `session.cwd` 也使用该值；Workspace 表里的 `cwd` 不再直接进入 Provider。所有失败在 `connectionFor`/Provider 调用之前返回。WS/Agent 没有 path report，无法形成 verified mapping，因此不会借用 Gateway 路径。会话创建不带 `workspaceId` 时保持原有 Provider 默认 cwd。验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

**WP4.2e-8 已完成切片：**`POST /api/hosts/:id/sessions/:sid/exec` 不再直接信任 body 或缓存 summary 的 cwd。显式 `workspaceId` 经 `verifiedWorkspaceScope` 后解析目标；旧 Terminal 的裸 `cwd` 与仅来自会话 summary 的 cwd 必须精确匹配本 Host 某个 `verified` `PathMapping.hostRoot`，再以映射根作为 canonical 执行目录。解析器在 `hostPathScope.ts` 集中完成归属、映射状态和根匹配，随后调用 `verifyScopedHostRealPath` 做 Host 侧真实路径 containment。跨 Host workspace 返回 `403 path_outside_scope`，无匹配映射返回 `409 path_unverified`，WS/Agent 不伪造 realpath 能力返回 `409 platform_unsupported`。没有 cwd 且缓存也没有 cwd 的请求继续使用 Provider 默认目录；所有拒绝都发生在 `connectionFor`、Agent exec 或 Provider `command/exec` 之前。验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

**WP4.2e-3 已完成切片：**新增 `media_refs` SQLite 表，记录随机 opaque token、用户/Host 作用域、Host 路径和媒体元数据，并设置可配置 TTL；上传 `POST /media` 与显式 `POST /media/ref` 返回不含原始路径的 `media=<token>`。`GET /media` 支持二进制与 Range，`GET /file` 支持文本媒体；token 读取必须匹配 URL 中的 Host 和当前用户，未知、跨用户、跨 Host 或过期 token 统一返回 404。Host 连接身份变更会清理旧 refs，`localImage.media` 在发往 app-server 前解析回 Host 路径；`collectMedia` 不为 transcript 中任意字符串路径铸造持久 ref。裸 `path` 仅在显式 `legacy=1` 或环境开关下兼容。该切片改善了寻址和路径泄露面，但不宣称完成 Workspace 授权：下一步仍需 verified `PathMapping`、只读 `@` 范围和显式写委派。验证：`npm run typecheck`、`npm test`（49/49）、`npm run build`、`git diff --check`。

**WP4.2e-9 已完成切片：**fork 预览与创建共用 `buildForkPreview` 的目标授权：target Workspace 必须属于当前用户与 target Host，并通过 `verifiedWorkspaceScope` 取得 `verified` `PathMapping`。跨 Host 或不存在保持 `404 not_found`；未验证返回 `409 path_unverified`，平台/大小写语义不足返回 `409 platform_unknown` 或 `409 platform_unsupported`。preview 新增 canonical `targetWorkspaceRoot`，创建分支不再读取 Workspace 表里的 `cwd`，而是统一使用该根：Codex native `thread/fork.cwd`、context `thread/start.cwd`、AGY conversation cwd 与返回 session cwd。拒绝在读取 source、写入 fork 记录和任何 Provider 调用之前发生；没有 `workspaceId` 的 fork 保持 Provider 默认目录。验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

**WP4.2e-10 已完成切片：**`POST /api/hosts/:id/sessions/:sid/terminal` 不再用 Gateway `fs.statSync` 接受 Provider 返回的任意绝对目录。`prepareTerminalLaunch` 先完成 thread 可用性检查，再把 `thread/read.cwd` 交给 `verifiedWorkspaceScopeForRoot`：该目录必须精确等于当前用户与本 Host 某个 `verified` `PathMapping.hostRoot`（大小写遵循 Host 语义）。随后 `verifyScopedHostRealPath` 用 Host adapter 解析真实根并确认仍等于映射根；local 使用 Gateway 自身 `realpath`，SSH 使用远端 `realpath`/`readlink -f`/`python3`，WS/Agent 明确 `platform_unsupported`。通过的 canonical 根才进入 `pty.spawn` 的 `cwd`。恢复已退出 PTY 时同样重新授权，Workspace 删除或映射撤销返回 `409 path_unverified` 并拒绝 relaunch。非 local Host 在 `ensureHostEnabled` 之后立即拒绝，不建立连接。新增 `server/test/terminal-cwd.test.ts`（8 项）覆盖 verified 根、未注册、失败/缺失映射、目录删除、跨 Host、WS 不借用 Gateway fs、`prepareTerminalLaunch` 在 spawn 前拒绝，以及非 local Host 早拒绝；`prepareTerminalLaunch` 是 `pty.spawn` 之前的最后一步，因此其拒绝在结构上等价于“零 spawn”。验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

**WP4.2e-11 已完成切片：**`ProjectWorkspaceSettings` 为每个 Workspace 增加 Path verification 区域。状态来自 `GET /api/workspaces` 的 `verification`，显示 `localRoot`、`hostRoot`、state、`verifiedAt` 与 `error`/`errorCode`；Host 名称旁显示 Local/SSH/WS/Agent 与实际状态，缺 Host、禁用 Host、WS/Agent 各自有明确标签和原因。唯一的操作是按 Workspace ID 调用 `POST /api/workspaces/:id/verify`；没有新增写入协议，也没有浏览器可填写的 `localRoot`/`hostRoot` 字段。失败响应先持久化 `failed` 映射再返回，因此 UI 在错误提示之外会刷新并保留 adapter 原因。新增 `web/src/lib/workspaceVerification.ts` 与 `web/test/workspace-verification.test.ts`（6 项）覆盖 missing Host、WS/Agent unsupported、disabled Host、SSH offline、verified 和 failed。验证：`npm run typecheck`、`npm test`（85/85）、`npm run build`。范围：`localRoot` 持久写入、写委派和跨机器 `@` 仍未实现；未改 Composer、Provider probe 或后端核心。

## WP5 · 远程网页与手机入口

**优先级：P1。依赖：WP1、WP4。正式发布排在桌面核心之后。**

- [x] WP5.1 以同一 React SPA 运行于远程浏览器；桌面主界面与手机抽屉/全屏对话使用响应式布局。工程级 Done；真实手机/PWA 现场验收见发布门禁。
- [x] WP5.1a 本地 Composer 草稿持久化：按 Host + 会话把未发送文本保存在设备本地存储，会话切换、浏览器刷新或移动端重载后恢复；发送成功或清空后删除。只存文本（最多 32,000 字符），不持久化附件/引用、不写 Hub、不改变鉴权或远程入口。
- [x] WP5.2 远程登录、配对、会话查看、打断、审批、排队消息和离线恢复。工程级 Done：远程 owner 复用既有账号会话登录审批，配对本身不建立设备 session/Cookie/SecretBundle；真实手机远程会话现场验收见发布门禁。
- [x] WP5.2b feature-gated CSRF 最小合同：新增 `GET /api/auth/csrf` 为当前登录用户
  生成短期随机 token；`remote-secure` 模式下依赖 `ch_session` 的写请求必须同时提交
  `ch_csrf` Cookie 与 `X-CSRF-Token`，并拒绝不匹配的 `Origin`。默认
  `loopback-dev` 完全旁路，Bearer Agent 请求不受浏览器 Cookie CSRF middleware 影响。
  本切片不接入 pairing 登录、不设置 CSP/HSTS、不改变 WebSocket 鉴权或部署切换。
  定向测试覆盖缺失/错误/正确 token、same-origin、cross-origin；随后全量
  `npm run typecheck`、`npm test`（319/319）和 `npm run build` 均通过。
- [x] WP5.2c 前端 CSRF token recovery：`HubClient` 对 remote-secure 的
  `403 csrf_token_invalid` 只刷新 token 并重试原 mutation 一次，覆盖 JSON mutation
  与媒体上传；GET、匿名登录/setup 和其他 403 不自动重放，切换 HubClient 清除缓存。
  提交 `ac3b534`，测试见 `web/test/api-client.test.ts`。
- [x] WP5.2a 设备配对只读前置：复用现有 `GET/POST /api/auth/device-pairing`，在 Settings 显示 `blocked`/`pending_confirmation`、短码与过期时间、明确“不是登录且不授予会话/Host 权限”的边界，并提供创建 intent 按钮；409 冲突和未登录错误可见，不消费短码、不建立远程登录或授予权限。
- [x] WP5.2d D0 持久配对 intent/request 与显式 scope UI：新增持久化 `pairing_intents`/`pairing_requests`、仅存 hash 的 10 分钟单次 intent、常数时间比较、canonical transcript + Ed25519 校验和只产生 `pending_owner_confirmation` 的 redeem/probe；GET 不返回明文 code，POST 要求显式 `requestedScope`，Settings 提供 Host/Provider checkbox 且无全局/all。本切片不创建 session/Cookie/SecretBundle；D1 owner approve/deny/revoke、设备/密钥/grant 与 Rust device identity/IPC 见下一条。
- [x] WP5.2d D1 owner 设备授权与 Rust identity：新增 `devices`/`device_keys`/`device_grants`/`device_audit`，owner 可列出待处理请求、按 requested scope 的显式子集 approve、deny、revoke 并读取有界审计；Host/Provider 归属在事务内校验，非法子集与重复请求稳定拒绝。Rust 侧仅持久化 DPAPI 保护的 32 字节 root seed，经 HKDF 派生 Ed25519/X25519，bundle/fingerprint/transcript 与 Node 逐字节一致；原生 MessageBox 确认后通过精确 `http://127.0.0.1:8060` 的 redeem/probe IPC 提交签名，challenge 缺失时 fail closed。设备 grant 不是 session、Cookie 或 SecretBundle；设备客户端不携带 owner 会话，远程 owner 审批复用既有账号会话。Settings 提供 pending 请求、逐项勾选、deny、设备/grant、revoke 与审计列表。
- [x] WP5.3 增加“待我处理”收件箱：审批、失败、离线恢复、委派完成和待审 Diff。WP5.3a/3b/3c 已按支持范围收口，不从在线状态推断恢复，不提供重试/清理/合并/应用。
- [x] WP5.3a 只读展示 Codex command/file-change 待处理审批，提供 Host + 会话跳转；审批决定仍在原会话中完成，收件箱不直接批准或拒绝。
- [x] WP5.3b 汇总持久化委派失败与 `completed_with_diff` 结果，提供只读 Review 跳转；不在收件箱中重试、清理、合并或应用。
- [x] WP5.3c 汇总会话/turn 失败与 Host 恢复历史；依赖 WP6.3 的持久状态/事件模型，不从当前在线状态推断恢复事件。
- [x] WP5.3c-1 Host 连接失败与恢复历史：只读投影持久化 `offline`/`auth-required` 与真实 `offline|auth-required → online` 转换；会话/turn 失败仍待 Provider 持久终态事件源。
- [x] WP5.3c-2 Provider 终态 turn 失败历史：只从显式 `turn/completed` + `turn.status=failed` 通知写入 `turn_failures`，保存 thread/turn、稳定 error code、脱敏错误摘要和 Provider 完成时间；同一 Host/thread/turn 去重、每 Host 保留 200 条。新增只读 `GET /api/sessions/failures` 和收件箱投影，不读取当前 session 状态、不探测、不重试、不重放。
- [x] WP5.4 远程 HTTP/WebSocket 服务预览，支持 Vite HMR；服务凭证和 Hub 会话 Cookie 分离。工程级 Done（local/agent/SSH Tier-1 与真实 Edge HMR）；SSH WS Tier-2 与 UI gate 见发布门禁。
- [x] WP5.4a 固定 loopback HTTP 与 Cookie/redirect 策略；增加 local Host WebSocket 隧道并保持既有 Agent `svcws` 隧道，拒绝未验证的 SSH Host 直连。
- [x] WP5.4b1 path-prefix 预览：HTTP/WS 保留 `/svc/<id>/` 上游前缀，真实 Vite `--base=/svc/<id>/` HMR 通过 Hub 认证隧道；预览确认显示模式、脱敏 URL、同源非隔离/WS 能力警告和 Vite base。
- [x] WP5.4b2 hostname 真实 Edge 验收：`*.localhost` 纯 loopback HTTP、首请求 `ch_service` Cookie、Cookie 复用、应用 query token 保留、预览 URL 脱敏与 Vite HMR；新增可配置公开 URL scheme，默认 HTTPS。
- [x] WP5.4b3 SSH Host WebSocket Tier-1：在隔离 WSL `sshd`、临时 key/known_hosts 和临时 Gateway 数据下，用真实 Edge 验证 SSH Host 的 `/svc/<id>/` HTTP 页面、`vite-hmr` WebSocket、HMR marker 更新、浏览器关闭后的 forward 释放和远端 fixture 停止后的断连；不涉及模型、thread/turn 或真实开发机。
- [x] WP5.4b4a WSL managed-websocket Tier-1：显式创建 `codexSshTransport: "managed-websocket"` 的 SSH Host，启动受限 fake app-server，验证 app-server `initialize`/`command/exec`、SSH service HMR、service forward 生命周期与清理；不使用模型、thread/turn 或真实开发机。
- [x] WP5.4b4b Tier-2 只读 preflight：默认 dry-run 审计 profile、专用账号、独立 `CODEX_HOME`/workspace/branch、root 内 key/known_hosts、目标主机条目和空 OpenSSH 配置源；只有显式 `--preflight` 与 `CODEX_SSH_TIER2_ALLOW_NETWORK=1` 才允许一次有界、只读 SSH 检查。
- [ ] WP5.4b4 SSH WebSocket Tier-2 与 UI capability gate：验证真实开发机/专用账号、断线与审批 marker 失效，再决定是否把 SSH 的 WS/HMR 能力开放到 UI；在此之前 UI 仍只承诺 SSH HTTP 预览。低频真机发布门禁，不阻塞工程推进。
- [ ] WP5.5 评估 PWA 安装、推送和离线壳；先交付响应式网页，不让 PWA 成为远程访问的阻塞依赖。安装壳由 WP13.2a 交付；推送与离线行为仍属 WP13.2 发布门禁。
- [x] WP5.6 确认部署入口（子域名/路径、Tailscale/自管隧道/Relay）与 Cookie、CSP、CSRF 边界。ADR 0020 与 `remote-entry-v2` boundary descriptor 已完成；实际 HTTPS 隧道/TLS 部署属低频真机发布门禁。
- [x] WP5.6a 远程入口安全模式 ADR：冻结 `loopback-dev` 与 `remote-secure` 两种模式，
  明确 Secure Cookie、CSRF、CSP/HSTS 的启用前提，并确认设备 pairing intent
  不等于登录、不授予 Host 权限。实现 CSRF middleware、设备密钥绑定和 Relay
  仍待后续验收，详见 [ADR 0013](adr/0013-remote-entry-security-modes.md)。
- [x] WP5.6b 非 loopback 强制 remote-secure + CSP：`0.0.0.0`/`::`/外部地址
  不能退回 loopback-dev；所有 HTTP 响应带同源 CSP，首绘主题脚本外置为
  `/theme-boot.js`，远程入口 descriptor 报告真实 `csrf.enforced` / `csp.set`，
  详见 [ADR 0018](adr/0018-remote-entry-security-posture.md)。
- [x] WP5.6c CSRF Cookie 跟随协议：`ch_csrf` 仅在 HTTPS 或
  `X-Forwarded-Proto: https` 时 Secure，纯 HTTP LAN 保持可用；真实 WLAN
  地址完成首屏、登录、`/auth/csrf`、cookie+header 写请求，0 CSP violation /
  0 pageerror。
- [x] WP5.6d 部署边界 descriptor：`remote-entry-v2` 新增只读 `boundary`，报告
  deploymentMode、bindMode、scheme、forwardedProto、trustedProxies、
  csrfEnforced、cspSet、secureCookie；Settings 显示当前模式与唯一 TLS
  代理/隧道动作，不提供 Relay、自动 TLS 或自动公网暴露。决策见
  [ADR 0020](adr/0020-remote-deployment-entry-and-tls-boundary.md)。

**WP5.2a 已完成切片：**现有 pairing contract/API 已覆盖匿名 401、创建 201、pending 与重复创建 409；本轮只接入 Settings，不修改服务端路由。新增类型化 `api.devicePairing()` / `api.createDevicePairingIntent()` 与纯投影 `web/src/lib/devicePairing.ts`，显示原始 `blocked`/`pending_confirmation`、授权未授予、会话边界、入口点、单次短码和相对过期时间；创建按钮复用既有 POST，409 与 401 均映射为可见错误。明确文案保持不变：配对元数据不是登录，不创建会话/Cookie，也不授予 Host 权限；没有消费短码、远程登录、权限授予或离线恢复路径。验证：`npm run typecheck`、`npm test`（239/239）、`npm run build`、`npm run smoke:device-pairing`（1440px/390px）、`git diff --check`。WP5.2 总项仍进行中。

**WP5.3a 已完成切片：**新增跨 Host 的只读审批列表，每次刷新先读取最新 Host 状态，再调用现有 `GET /api/hosts/:id/requests`；只投影在线 Host 上带 thread ID 的 Codex command/file-change approval。Host + request ID 组成列表键；禁用 Host 跳过，单 Host 扫描错误、offline、auth-required、unknown/未观察在线状态均单独提示，不能被误报成“无待处理审批”；未支持或不可路由的 request 计数但不伪装成空列表。一次 Hub 快照同时返回 requests、connected、hostStatus；顶层 Host 列表/扫描失败会清除上次成功的审批行，不把旧审批显示为当前待处理项。入口位于桌面 Rail 与窄屏 Rail；点击 `Open` 关闭收件箱并跳转到对应 Host/session，实际审批操作仍由原会话提供。没有新增服务端路由或收件箱审批写操作。新增投影单测与隔离浏览器 smoke：1440px/390px 验证空/未知状态、审批列表、刷新失败后的清空与恢复、会话跳转、审批及通用 request 回执 POST 为零、无横向溢出。验证：`npm run typecheck`、`npm test`（167/167）、`npm run build`、`npm run smoke:approval-inbox`、`git diff --check`。尚未覆盖其他 server-request 类型、会话/turn 失败历史、委派/Diff 聚合或真实 Codex/SSH 审批场景。

**WP5.3b 已完成切片：**复用 `GET /api/delegations` 返回的持久化 plan + `execution`，只投影 `failed` 与 `completed_with_diff` 两种 terminal execution；按 `endedAt ?? updatedAt` 倒序，同一 plan 最多一条，不读取 queue 或 Host 当前状态，不展示 queued/running/canceled。收件箱新增只读 Delegation results 区域，`Review` 只关闭收件箱并打开现有 `DelegationReviewDialog`，并尽可能通过 `initialDelegationId` 直接选中对应 plan；预选只影响详情读取，不创建 intent、不重试、不清理、不合并、不应用。新增纯投影单测与隔离 smoke：创建 with-diff 与持久化 failed 两种历史结果，覆盖空态、排序、失败/差异行、预选跳转、零委派写请求和 1440px/390px 无横向溢出。验证：`npm run typecheck`、`npm test`（171/171）、`npm run build`、`npm run smoke:delegation-inbox`、`git diff --check`。WP5.3 总项仍未完成，下一步 WP5.3c 依赖 WP6.3 的持久状态/事件模型。

**WP5.4a 已完成切片：**服务 loopback scheme 固定为 HTTP，不采用客户端 `x-forwarded-scheme`；转发请求剥离 `ch_session`/`ch_service`。path-prefix 模式把 root-relative redirect 约束到当前服务路径并丢弃上游全部 `Set-Cookie`；hostname 模式归一化反斜杠/多斜杠 network-path、抑制 scheme 绝对 redirect、丢弃上游伪造的 Hub Cookie 名称并移除 `Domain` 属性，使其余应用 Cookie 保持当前服务子域 host-only。WebSocket 对 `local` Host 使用 `127.0.0.1:<port>` 直连；`agent` Host 继续复用既有 `svcws` 帧隧道；`ssh` Host 不新增未经验证的直连。WS 鉴权仍在 Hub 边界完成；hostname 模式移除服务认证用的 `token` query，path-prefix 模式保留应用 query；Hub/service Cookie 不复制到 WS 握手，disabled Host 不拨号，保留预连接缓冲上限和关闭清理。

验证：`npm run typecheck`、`npm run build`、`npm test`（179/179；测试脚本先单次构建 `server/dist`，独立测试运行时在产物陈旧时使用私有 fixture 目录，避免共享输出竞态）、`node --import tsx --test server/test/service-sockets.test.ts`（6/6）、`git diff --check`。剩余边界：没有真实浏览器/Vite HMR 验收；本地 echo WS 测试不等价于完整 HMR。path-prefix 仍与 Hub 同源且不转发应用 Cookie，不能声称为安全隔离；hostname 模式只保留 host-only Cookie，绝对 Location 被抑制，应用需使用相对 redirect。服务预览 UI 的 Host 能力提示、用户确认、实际端口映射体验及 SSH-kind WebSocket 仍未完成，因此 WP5.4、WP5 与 Issue #6 均保持进行中。

**WP5.4b1 已完成切片：**path-prefix 服务映射在 HTTP 与 WebSocket 层统一保留 `/svc/<id>/` 上游路径；Referer 派生的同源资源请求也改为保留前缀，不再由 fixture 中间件补写。预览确认新增 Hosted/Hub path 模式、脱敏 URL、同源存储/API 非隔离警告、local/agent WS 能力与 Vite `--base` 提示；disabled Host 与非法 URL 禁用导航，SSH 保留 HTTP 预览但不显示 HMR 提示。新增纯投影测试与真实 Edge + Vite 6 smoke：UI 创建映射、确认预览、弹出 `/svc/<id>/` 页面，修改 `src/main.js` 后经 Hub WS 隧道完成 HMR 更新；1440px 与 390px 覆盖长 label 换行和横向溢出。hostname 真实浏览器验收与 SSH-kind WebSocket 仍未完成，WP5.4b、WP5.4、WP5 与 Issue #6 保持进行中。

**WP5.4b2 已完成切片：**新增 `CODEX_HUB_SERVICE_SCHEME`，默认 HTTPS，仅影响生成的公开 URL；`CODEX_HUB_SERVICE_DOMAIN=localhost:<hubPort>` 与 `http` scheme 让真实 Edge 直接通过 `*.localhost` 访问 loopback Hub，无需 hosts、公网 DNS 或 TLS。hostname HTTP/WS 现在只在 query `token` 等于 `service.token` 时消费认证 token，Cookie 已认证时同名应用 token 保留。`npm run smoke:service-hostname` 使用隔离数据目录、随机凭据与合成 Agent Host，验证 Hosted/脱敏预览 UI、`ch_service` 首请求与复用、应用 query token、HTTP 资源和 Vite HMR。SSH-kind WebSocket 的 proxy 与 managed-websocket Tier-1 WSL 验收见下方 WP5.4b3/WP5.4b4a 记录；真实 Tier-2 和 UI gate 留给后续 WP5.4b4。

**WP5.4b4a WSL managed-websocket 真实验收：**新增 `scripts/smoke-service-ssh-hmr-managed.mjs`，复用隔离 WSL `sshd`、远端 HMR fixture 和标准库 `fake_codex_app_server.py`。Gateway 创建显式 `codexSshTransport: "managed-websocket"` 的 SSH Host，通过 SSH 启动远端 app-server、建立独立 app-server `ssh -L`，并用受限 `command/exec` 代理服务 HTTP；真实 Edge 验证 `/svc/<id>/hmr`、`vite-hmr`、`HMR marker v1 → v2`、浏览器关闭释放 service forward、远端 fixture 停止断连，以及 fake app-server 的 `initialize`/`command/exec` 日志。运行不使用模型、thread、turn、真实 `CODEX_HOME`、凭据或 `zgca_pro6000`。验证：`node --check scripts/smoke-service-ssh-hmr-managed.mjs`、`python scripts/fixtures/ssh-service/selftest_app_server.py`、`npm run smoke:service-ssh-hmr-managed`。该切片只完成 WSL Tier-1 managed-websocket，不代表真实 Tier-2、自动重连、审批 marker 失效或 UI capability gate 已开放。

**WP5.4b4b Tier-2 只读 preflight 已完成：**新增 `scripts/tier2-preflight.mjs` 与 `npm run preflight:ssh-tier2`。默认 dry-run 只解析命名 profile、叠加显式环境变量、检查本地 key/known_hosts/运行根并输出可审计文本或 JSON；`known_hosts` 必须包含目标主机/端口的可审计条目，OpenSSH 同时固定 `-F` 与 `GlobalKnownHostsFile` 到空配置源。`--preflight` 仍要求显式 `CODEX_SSH_TIER2_ALLOW_NETWORK=1`，且只调用一次注入的只读 SSH runner，不启动 Gateway、模型、thread/turn，不写远端文件。新增 13 项编排测试，覆盖门控拒绝、危险隔离值、缺失/错配 known_hosts、单次 runner、远端路径逃逸和失败不重试；与既有 Tier-2 config/fixture 测试合计纳入 `npm test`。验证：`npm test`（224/224）、`npm run typecheck`、`npm run build`、`node --check scripts/tier2-preflight.mjs`、两个 Python fixture self-test。该切片仍未连接 `zgca_pro6000`，真实主机 preflight 需后续人工准备专用账号、一次性 remote root、专用 key 和 pinned known_hosts。

**zgca_pro6000 条件审计：**当前没有 gitignored 的 `scripts/tier2-profiles/zgca_pro6000.env`，只有不含凭据的模板。本机 `ssh -G zgca_pro6000` 显示 alias 会解析为 `root` 用户和外部地址/自定义端口，不符合专用非 root 账户、直接 hostname/IP、独立 key/known_hosts 的隔离契约，因此不执行真实 observer 或 SSH WebSocket 验收。解除条件是准备 `aiaw-test`、独立 key/known_hosts、隔离 remote root，并确认远端 `codex --version`；profile 就绪后使用新的 `CODEX_SSH_TIER2_RUN_ID` 运行 `smoke:ssh-observer`。该命令仍只做 read-only preflight，不能据此开放真实 app-server、SSH WS/HMR 或 UI capability gate。

**WP5.4b3 已完成基础与接入切片：**新增独立 `server/src/rpc/sshForwardManager.ts`，按 Host + 远端 service port 单飞启动 `ssh -N -L` 并向多个 tunnel 出租同一本地端口；最后一个 lease 释放时才结束进程，意外退出只通过 `SshForwardExit` 通知绑定 tunnel，不进入 `managedChildren`、不关闭 app-server transport、不改 Host 状态。disabled Host、缺失 target 和非法端口在 spawn 前拒绝；`HostConnection.closeAsync` 调用 `closeAll()`，manager 关闭后拒绝新的 acquire，使配置替换、禁用与 Gateway 关闭不会留下孤儿 forward。SSH 参数抽到 `server/src/rpc/ssh.ts` 复用；forward 进程启动后增加有界 loopback listener readiness probe，失败会回收已启动的 SSH 子进程。`handleServiceUpgrade` 的 SSH 分支现经 `connectionFor` + `forwards.acquire` 建立 loopback WS，每个 browser tunnel 单独持有 lease 与订阅，browser close/error、direct 失败、forward exit、HostConnection close 都幂等退订和释放；forward exit 只关闭匹配 tunnel（1011），agent 帧与 agent disconnect 只作用于 agent mode。HTTP 代理、鉴权和 UI capability gate 未改。新增 9 项 manager 单测与 4 项 SSH service-socket 测试；Tier-1 WSL 真实 Edge 验收见下一段，managed-websocket 的真实 Tier-2 验收、自动重连、审批失效和 UI gate 留给 WP5.4b4。

**WP5.4b3 Tier-1 真实验收：**新增 `scripts/smoke-service-ssh-hmr.mjs` 与 `scripts/fixtures/ssh-service/` 下的 loopback HMR、受限 stdio app-server、远端生命周期和 WSL `sshd` 夹具。隔离 Gateway 使用临时 `CODEX_HUB_DATA`、`HOME`、`USERPROFILE`、`CODEX_HOME`、SSH key 和 pinned `known_hosts`；SSH Host 只连接 WSL loopback，服务页面通过 SSH Host 的 HTTP proxy 返回，浏览器 WebSocket 通过 Gateway 的 `ssh -N -L` forward 连接远端 fixture。Edge 观察到 `/svc/<id>/hmr` 的 `vite-hmr` 子协议和 `HMR marker v1 → v2`；关闭浏览器使 Gateway forward 从 1 个降到 0；停止远端 fixture 后浏览器收到断连，forward 被释放。验证：`node --check scripts/smoke-service-ssh-hmr.mjs`、两个 fixture Node/Python self-test、`npm run build:server`、`npm run typecheck`、`node scripts/smoke-service-ssh-hmr.mjs`、`git diff --check`。该 smoke 走受限 `codexSshTransport: proxy`，没有模型、thread、turn 或审批；不代表 managed-websocket、真实开发机或 UI capability gate 已开放。WP5.4b4、WP5.4、WP5 与 Issue #6 继续进行中。

**WP5.6a 已完成切片：**新增认证接口 `GET /api/auth/remote-entry`、纯 descriptor `server/src/remoteEntry.ts` 与 Settings 的 read-only “Remote entry” 面板。响应区分 `loopback`、`all_interfaces` 和 `specific_address`，并明确记录当前 Cookie 为 `HttpOnly`/`SameSite=Lax`/非 `Secure`，CSRF 未强制、CSP 未设置、Relay 未配置，同时列出 warnings。`Cache-Control: no-store`；不改变 bind、Cookie、CSRF、CSP 或 Relay，不提供配对、公网暴露或远程写操作。路由挂在现有 `authRouter`，未修改 `index.ts` 的共享路由表。测试覆盖 bind 分类、descriptor、认证 401/200、响应形状、`no-store` 和前端只读视图。

**验收：**手机可查看和控制受支持会话、处理审批并打开远程网页；断线重连不丢草稿；敏感操作有回执。

**WP5 工程级完成（2026-12-04，Issue #6）：**WP5.1 响应式 SPA、WP5.2 配对 D0/D1 + Rust device identity、WP5.3 支持范围内的待处理收件箱、WP5.4 local/agent/SSH Tier-1 服务预览与 Vite HMR 均按工程/合同级收口。回归 151 文件 975/975，typecheck、build（主 chunk 240.35 kB，`SettingsDrawer` 懒加载 59.25 kB，`settingsCatalogs` 懒加载 41.34 kB）与 `cargo test --lib`（41 passed/1 ignored）通过；未构建 MSI/NSIS。剩余门禁仅限真实手机/PWA 远程会话、HTTPS 隧道/TLS 部署、真实 Tier-2 SSH WS/HMR + UI capability gate、注册式安装/全新 VM、真实 TUI paste 与真实外部模型；这些低频真机验收不阻塞后续工程切片。

## WP6 · 可靠性、搜索与变更审查

**优先级：P1。依赖：WP2、WP4。**

- [x] WP6 父项（Done，2026-12-04）：搜索、source-scoped 通知、任务状态/审计、
  只读 Diff 与人工确认 preflight 已完成。关闭边界：ADR 0022 Option A 不提供
  通用 retry；ADR 0019 保持无 merge/apply 权限。真机通知、真实 Tier-2 与
  真实外部模型仍只列在低频验收清单。
- [x] WP6.1 全局快速搜索和快捷跳转，支持 Project/Host/Provider/status 组合过滤；
  `Ctrl/Cmd+K` 聚焦搜索，`ArrowDown` 聚焦首条结果，`Enter` 打开首个匹配会话。
- [x] WP6.1a 会话侧栏已支持 Provider、status、逻辑 Project 与 Host 组合过滤；`Ctrl/Cmd+K`
  聚焦全局搜索框，`/api/sessions` 透传组合筛选参数。Edge smoke 覆盖筛选请求、键盘跳转、
  移动抽屉收起、1440px/390px 布局和无水平溢出。
- [x] WP6.1b 键盘与警示收敛：`Ctrl/Cmd+K` 由工作台统一处理，侧栏折叠为抽屉时先打开抽屉并聚焦
  搜索；slash/capability 警示从当前草稿文本与 descriptor 派生，编辑或切换会话后失效即清除。
- [x] WP6.1c 有界会话索引：多 Host/Provider 搜索使用有限请求预算，单个 Provider 失败时返回其余结果与脱敏警告；
  相同筛选条件下保留已有的失败 Provider 会话行，并提供非阻塞 Retry。普通 Host 会话分页读取不变。

**WP2.4a/WP6.1b 验收结果：**

- 侧栏会话行合并为标题与一行 Provider/Host/状态/时间元数据；筛选保持闭合披露并显示 active
  数量；触控设备归档动作常驻；右侧 Inspector 初始与切换会话后默认关闭；工作台级
  `Ctrl/Cmd+K` 在窄屏打开抽屉并聚焦搜索；slash 警示随当前草稿与 capability 派生并在失效时
  清除。AGY 运行标记仍按服务端状态通信，没有新增运行到结束的状态逻辑，该转换未验证。
- 验证：`npm run build`、`npm run typecheck`、`npm test` 350/350、`node --check`、
  `git diff --check` 通过；`node scripts/smoke-provider-ui.mjs` 在 Edge 1440px、390px 和
  820px touch 通过。本轮没有安装或启动 WinApp，未验证原生快捷键或窗口行为。
- smoke 断言范围：三档宽度均断言 Recent sessions 空态；筛选默认闭合、计数与请求参数；桌面
  `Ctrl+K` 聚焦；390px 抽屉打开并聚焦搜索；桌面 Inspector 默认关闭与 slash 警示清除；
  820px touch 断言归档可见。AGY 运行到结束的蓝点/计时未断言。
- smoke 范围：隔离 fixture 的搜索只指向 Codex fixture host；重叠或 all-host fixture 查询
  可能卡住，原因尚未确定，因此没有验证 all-host live connector 搜索，不能视为真实多 Host
  搜索验收。
- WP2.4、WP6.1、WP1.6 主项和 Issue/Milestone 完成状态不变；0.1.5 为独立 agent 的
  build-only 交付（隔离构建、未签名 MSI/NSIS、未安装/启动/部署，明细见 `docs/progress.md`），
  本文不声称 Release 完成。
- WP6.1c 验收结果：`/api/sessions` 聚合索引按 Provider 设置 15 秒预算，Codex ownership hint
  最多再等 2 秒；AGY 使用同一 Provider 预算，SSH Claude 元数据扫描改为异步子进程并受预算约束。
  Provider 失败时返回已获取的其他会话与 Host/Provider 级通用告警，不向 UI 暴露底层异常文本；
  `/api/hosts/:id/sessions` 普通分页读取保持原有时限。侧栏和 Recent sessions 显示告警并提供 Retry；
  同筛选条件只保留告警对应 Provider 的旧行，新结果优先，搜索/筛选变化则按新条件替换。
  保留行中最后状态为 running 的会话降级为 unknown，避免旧索引状态驱动 Composer steer/queue。
  API、budget forwarding、UI 合并策略测试以及浏览器 smoke、typecheck、build、全量测试结果见 `docs/progress.md`。
- [x] WP6.2 通知策略（source-scoped Done，2026-12-03）：只推需要操作的审批、
  失败和任务完成，可按设备静音；该切片本身不含 Windows Toast 或跨 Gateway
  持久基线。Issue #353 已在同一 source-scoped identity 之上增加 opt-in
  Windows Toast / 浏览器 Notification delivery 与点击导航，仍不改变上述
  采集基线与静音边界。
- [x] WP6.2a Windows 托盘注意信号逻辑（代码与定向测试完成，未做桌面运行验收）：Tauri 工作线程每 30s 读取 WebView2 `ch_session` cookie，经本机 Gateway 只读 `/api/hosts`、`/api/hosts/:id/requests`、`/api/sessions/failures`；按 `hostId:requestId` 与 `hostId:threadId:turnId` 身份键去重，首次成功扫描建立基线，之后仅新进入的键触发托盘提示/`request_user_attention`。托盘审批徽标按本轮可读 Host 更新，认证失效会清空该会话计数，普通网络错误保留上次可观测值；Settings 提供设备级静音，静音时主动停止当前托盘闪烁。托盘动作只显示主窗口，不审批、不发送、不写库。`cargo test --lib` 8/8 通过；真实指针/焦点/托盘菜单运行态仍待隔离验收。该切片未做任务完成通知与运行中计数；后续 WP6.2b 已补齐，WP6.2 按 source-scoped 范围关闭。
- [x] WP6.2b 显式 turn 活动与托盘完成/运行计数：`turn_activity` 只由
  `HostConnection` 的 `turn/started`/`turn/completed` 通知写入，成功完成仅接受
  `status=completed`；Host 断线与 Gateway 重启把未终结 turn 收敛为
  `outcome_unknown`。`GET /api/sessions/activity` 的 running 列表仍 bounded，
  `runningCount` 由 DB COUNT 精确返回；历史清理只淘汰终态行，running 行不会被
  500 条上限删除，断线/重启把 running 收敛为 `outcome_unknown` 后也立即执行同一
  上限清理。托盘新增完成去重提醒、精确运行数 tooltip 和 Activity 菜单项；running
  计数使用精确 `u64`，不共享审批/失败/完成的 999 上限。
  菜单先写 pending 再发出 `open-activity`；ConsoleView 订阅后消费命令，事件回调
  走同一路径，启动前点击不丢且不会重复导航。模块级 owner broker 处理卸载竞态：
  跨 teardown 完成的消费转交给活动 owner 或保留给下一订阅，旧 view 不 drain
  pending。随后打开现有
  `ApprovalInboxDialog`；新增 Turn activity 区段消费 API，显示 running 与最近成功
  completions，并复用 `onOpenSession` 进入 Host/thread。Activity 数据本身只读；
  Open 复用常规选择路径，对 indexed session 会写常规已读水位，不是零写动作。
  审批徽标与静音语义不变。
  验证：最终全量 `npm test` 421/421（初轮 415/415）；第二轮定向 7/7（含 505 running 与 pending
  单次消费）、`turn-events` 2/2、`activity-open` 5/5、`approval-inbox` 12/12、
  `npm run typecheck`、API fixture、`cargo check --lib`、
  `npm run smoke:approval-inbox`（1440px/390px，含真实活动行与导航）。
  Rust 生命周期单测已加入；本机 `cargo test --lib` 的
  `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND` 已定位为测试目标缺少 Common Controls
  v6 manifest：默认 `comctl32.dll` v5.82 缺少 `TaskDialogIndirect` 导出，不是源码
  断言失败；对测试 exe 副本注入 v6 manifest 后 12/12 通过。永久修复候选为 test
  target manifest / `build.rs` 的 `rustc-link-arg-tests`，本轮未实施。
  未做真实托盘菜单点击/闪烁运行态验收；AGY/Claude 与未进入 HostConnection 的外部
  会话不在该事件源内；该切片完成时 WP6.2 尚未收口，后续按 source-scoped 范围关闭。
- [x] WP6.2b 完成真值、确认/过期与 Provider 范围收敛：完成提醒只接受声明可信
  终态事件源的 Provider（本轮 Codex 为 `codex-turn-event`，AGY/Claude 为
  `unknown`）；未确认完成设 15 分钟 TTL，活动窗口 64 条、去重历史 512 条有界。
  新增 `acknowledge_attention_completions`，UI 显式确认并展示来源矩阵；轮询线程
  可停止，确认竞态不会复活已清除计数。Rust 21/21，`web/test/attention.test.ts`
  纳入回归。该切片完成时 WP6.2 尚未收口，后续按 source-scoped 范围关闭。
- [x] WP6.3 对运行中、排队、停止、重试、结果未知和离线任务提供明确状态机与操作历史
  （Done，2026-12-04）。ADR 0022 Option A 已接受：不提供通用 retry，失败/停止/
  未知行保持不可变历史，用户发送新消息或显式新建委派。负向回归覆盖
  `offline`/`outcome_unknown` 不产生 retry/cancel、任务读取不持久化 queue/runtime
  变更且不发 Provider RPC；Task Center 只在后端 `allowedActions` 且任务为
  reachable running delegation 时显示 Stop，1440/390 布局已验收。
- [x] WP6.3a 只读任务聚合/UI：新增 `GET /api/tasks` 当前用户任务投影，支持
  limit 1..200、keyset cursor、稳定 opaque ID 与 state/kind/host 过滤；Host
  availability 独立于任务状态，AGY/Claude 缺终态证据保持 unknown，不伪造
  queued/waiting_approval，委派取消只在 queued/dispatching/running 时列出。
  Workspace header 懒加载 Task Center，支持七类过滤、15 秒刷新与只读动作提示；
  1440/390 smoke 通过。操作历史、等待审批与排队消息真源已补齐；WP6.3 父项已由负向回归和 UI 证据关闭。
- [x] WP6.3a-1 Host 生命周期事件历史：真实连接结算时写入 `host_events`，按 Host 保留最新 200 条；`GET /api/hosts/events` 只读返回，不探测、不重试、不把陈旧状态提升为恢复。
- [x] WP6.3b 手动 Host 重连：只对最新未恢复失败且 enabled 的 Host 显示 Reconnect；复用 `POST /api/hosts/:id/probe`，请求期间禁用动作，成功后刷新 Host 事件与会话索引；不自动重试、不重放审批/委派、不新增后端路由。
- [x] WP6.3c append-only 操作审计与受控委派取消：`task_operations` 只记录取消动作的 accepted/rejected/outcome_unknown 与稳定 provider code，按用户保留 90 天/1000 条；`GET /api/tasks/:taskId/operations` 当前用户、最新优先且默认 50/上限 200；Task Center 只对 reachable 的运行中委派显示 Stop，确认框默认 Keep running，`cancel_requested` 不二次写 Provider。审批与排队真源已补齐；WP6 与 WP6.3 已于 2026-12-04 关闭。
- [x] WP6.3d 待审批任务只读投影：`GET /api/tasks` 把当前用户的 live pending approval 按 Host/thread/turn 叠加为 `waiting_approval`/`approval_request`，同 turn 取最新请求；没有 turn activity 时保留稳定的有界合成任务，consume/过期/断开/越权后消失。ACP 权限请求没有 turn ID，继续只存在于收件箱；不伪造 `queued_message`，`allowedActions` 为空。Task Center 仅提供打开既有审批收件箱的只读导航。`queued_message` 真源已由 WP6.3e 补齐；WP6 与 WP6.3 已于 2026-12-04 关闭。
- [x] WP6.3e 排队消息意图真源：Provider 明确确认 queue 写入后才记录 `queued_message_intents`（唯一用户/Host/thread/客户端消息，状态 queued/delivered/outcome_unknown，保留 7 天/1000 条，无 prompt 文本/附件/路径/凭据）；steer 和全部失败不记录。`turn/started` 把同 Host/thread 且不晚于开始的意图标为 delivered，这是已记录的启发式而非成功证据；delivered 由 turn 承担 outcome，不再投影。`GET /api/tasks` 只列 queued/outcome_unknown，来源 `queue_intent`，`allowedActions` 为空。通用重试边界已由 ADR 0022 Option A 关闭；WP6 与 WP6.3 已于 2026-12-04 关闭。
- [x] WP6.3f 任务重试边界决策（Done，2026-12-03）：[ADR 0022](adr/0022-task-retry-boundary.md)
  Status Accepted，Option A 被接受。任务中心不提供通用 retry；失败/停止/未知行保留历史，
  由用户新建执行。Option B 未获授权；未来实施必须新 execution id/runtime、保留旧 runtime、
  owner fence 与 append-only 审计。Option C 重放同一 RPC/turn/命令/审批继续拒绝。
- [x] WP6.4 提供 Git Diff、文件变更和执行结果的审查视图；远程写入/合并前可人工确认
  （Done，2026-12-04）。WP6.4a 只读 Diff 与 WP6.4b 人工确认 preflight 已完成；
  `executionAuthority` 固定为 `none`，DelegationReviewDialog 只显示预检状态与
  checks，没有 apply/merge 按钮或写路由。真实 human-confirmed merge/apply 属于
  ADR 0019 明确未开放的后续边界。
- [x] WP6.4a 只读 delegation Diff 审查视图：复用 `GET /api/delegations/:id` 与 `GET /api/delegations/:id/execution`，展示 execution 状态/权限/Host/Workspace/receipt/patch/cleanup；不提供 execute、cancel、cleanup、merge 或 apply 操作。
- [x] WP6.4b 人工 merge/apply 只读 preflight：`GET /api/delegations/:id/apply-preflight` 固定 `executionAuthority: "none"`、`applyMode: "manual_confirmation_only"` 与 `requiresHumanConfirmation: true`，重读 Host/Workspace/canonical repo/source branch-commit-clean/receipt branch/worktree registry/ancestry/cleanup，并以 `ready_for_human_confirmation | blocked | outcome_unknown` 与逐项 `checks` 表达；不执行 merge/apply、checkout、reset、push 或 acceptance runner。
- [x] WP6.5 长会话页窗口、媒体按需加载、缓存上限、PTY/子进程资源释放（切片完成）：
  transcript 以 2×80 行页窗口加载更早/更新并恢复滚动锚点，媒体异步按需加载且
  最近/实时行保持 eager；summary/SSE/session/project/AGY 统一使用 `BoundedCache`
  LRU；PTY 关闭隔离。`smoke-long-transcript` 覆盖 1500 blocks、1440/390 无溢出，
  回归 131 文件 840/840。这是 DOM 页窗口，不是像素级虚拟滚动，长单行/复杂节点
  仍需后续边界验证。

**WP6.2a 已完成切片（代码完成，未运行验证）：**`src-tauri/src/attention.rs` 在独立工作线程每 30 秒读取 WebView2 cookie（Tauri 2.12.5 明确要求 Windows 上不能从 UI 线程同步调用 `cookies()`），仅提取 `ch_session`，校验字符集与长度并在内存中使用，不持久化、不写日志、不进入事件 payload。随后复用既有 `TcpStream` 健康探针模式向 `127.0.0.1:<Gateway 端口>` 发起有界 HTTP/1.1 GET（400ms 连接、1500ms 读取、1MiB 上限、仅接受 200），读取 `/api/hosts`、`/api/hosts/:id/requests`、`/api/sessions/failures?limit=50`；判定规则与 `approvalInbox` 投影一致（enabled、`status=online`、`connected`、`hostStatus=online`、command/file-change 且 `params.threadId` 非空）。去重以身份键为准：审批 `hostId:requestId`，失败 `hostId:threadId:turnId`；首次成功扫描为两类分别建立基线，之后只有新进入键触发 `request_user_attention(Informational)`，计数不变但身份替换仍会提示。审批身份键维护累计 seen 集合（上限 512、最旧优先淘汰，Host 重连不重复提示），当前审批徽标更新为本轮可读 Host 的并集，失败 Host 的历史键继续保留去重；失败新键按插入顺序保留、上限 512 且最旧优先淘汰；登出或 API 返回 401/403 时清空本会话基线并发布零计数，cookie 读取失败及普通网络/服务错误保留上次可观测状态。托盘工具提示与 `Approval inbox (n)` 菜单项、ConsoleView 收件箱徽标使用聚合计数；`attention` 事件只发 `{approvals, failures, muted}`。Settings 的 `Tray alerts` 写设备级 `codex.prefs.attentionMuted` 并调用 `set_attention_muted`；静音会停止已开始的托盘闪烁，不隐藏徽标。托盘 `Approval inbox` 菜单项只显示/聚焦主窗口；没有任何通知动作会审批、发送、重试或写库。自定义 `allow-desktop-bridge` 权限同时允许 `attention_snapshot` 与 `set_attention_muted`（主窗口 `core:default` 已含事件监听）；远程 loopback origin 能力只额外授予 `core:event:allow-listen` 与 `core:event:allow-unlisten`，而不是完整 `core:event:default`，因为 Tauri 2.12 的 `listen` 没有可配置 scope，ACL 无法按事件名收窄。ConsoleView 挂载时调用 `attention_snapshot` 补读 WebView 隐藏/重载期间漏掉的事件。边界：没有任务完成通知、运行中计数、Windows Toast、埋点或跨 Gateway 重启的基线；工作线程调用 `cookies()` 仍会短暂经过 WebView2 UI 线程；定向验证：`cargo test --lib` 8/8、`rustfmt --check` 通过；尚未安装/启动隔离 Tauri 实例，托盘闪烁、菜单与焦点运行态仍未验证。

**WP6.4a/WP9.3a 已完成切片：**Settings 的 `Delegations` 入口打开只读审查对话框。计划从 `GET /api/delegations/:id` 读取，receipt 从 `GET /api/delegations/:id/execution` 读取；列表显示 plan/execution 状态，详情显示 permission、Host 名称与状态、Workspace cwd/branch、target root、receipt 的 base branch/commit、branch、worktree、stat、changed files 与 bounded patch，以及 cleanup 状态和删除标记。Host/Workspace 缺失时回退到稳定 ID。视图只有刷新、选择和关闭；没有 execute、cancel、cleanup、merge 或 apply 按钮，也没有调用写路由。前端新增 `web/src/lib/delegationReview.ts` 纯投影和 `web/test/delegation-review.test.ts`（5 项），覆盖成功 receipt、失败现场、缺失 execution、HubClient GET execution 路径与 404；`package.json` 测试清单已纳入。响应式布局在 `<=760px` 切换为单列、patch 使用 `pre-wrap` + `overflow-wrap`，不产生页面横向滚动；`npm run smoke:delegation-review` 使用隔离 Hub、临时 Git repo 和 fixture execution 在 1440px/390px 验证真实 receipt、cleanup 文本、无写按钮和页面宽度。真实模型 executor、acceptance command、merge/apply、SSH executor 与 ACP 仍未实现；WP6.4 的人工确认合并和 WP9.3 的独立 lint/unit 编排仍待后续切片。

**WP6.3a-1/WP5.3c-1 已完成切片：**新增 `host_events` SQLite 表与 `recordHostEvent`/`listHostEvents`，在 `HostConnection` 的真实结算点记录 `unknown|offline → online`、`online → offline`、`offline → auth-required` 等转换，并携带稳定 `errorKind` 与路径脱敏、最长 500 字符的错误摘要。重复读取同一状态不写事件，每个 Host 只保留最新 200 条；写历史是 best-effort，数据库异常不会把已成功握手降级为失败，也不会改变连接状态。新增只读 `GET /api/hosts/events`（可选 `hostId`、`limit`），不探测、不重试、不修改 Host。收件箱新增 Host failures and recovery 区域，纯投影只展示失败与“先前确有失败”的恢复，首次 `unknown → online` 不算恢复。测试覆盖真实 WS fixture 的 `online → offline → online` 转换、auth/unreachable 事件类型、无重复 online 事件、200 条上限、未知 Host 404，以及前端投影排序/空态。验证：`npm run typecheck`、`npm test`（235/235）、`npm run build`、`npm run smoke:approval-inbox`（1440px/390px）、`git diff --check`。剩余边界：会话/turn 失败仍没有 Provider 持久终态事件源，因此 WP5.3c 与 WP6.3 主项保持未完成；没有自动重试、事件推送或跨进程事件总线。

**WP6.3b 已完成切片：**收件箱的 Host failures and recovery 区域只对每个 Host 最新一条未恢复失败显示 Reconnect，且要求该 Host 在本次刷新读取的 enabled Host 列表中。动作复用既有 `POST /api/hosts/:id/probe`，请求期间禁用所有 Reconnect；成功显示 `Host reconnected`，失败按稳定 kind 显示固定文案，不暴露原始错误。probe 完成后重新读取 Host 历史；仅成功时通过 `sessionsReloadKey` 刷新会话索引。没有自动重试、背景轮询、Host 配置写入、审批/委派重放或新后端路由。刷新请求忙时合并为一次有界补跑，probe 等待补跑完成；卸载会清空队列并阻止 state 写回。单测覆盖最新失败、较晚恢复、older failure、disabled Host，以及 unknown/internal 的通用错误文案与 409 conflict 的 disabled 文案；smoke 用独立可控 WS fixture 断开连接制造失败，先捕获旧 Host history 并延迟，再触发 probe，断言补跑后读取到恢复事件、一次 probe、按钮消失和 `/api/sessions` 重载；不可达 Host 的失败点击仍保持按钮并显示固定文案且不刷新索引。验证：`npm test`（364/364）、`npm run typecheck`、`npm run build`、`npm run smoke:approval-inbox`（1440px/390px）、`git diff --check`。WP6.3 主项仍因会话/排队/未知任务状态机未完成而保持进行中。

## WP7 · 跨机器与跨 CLI 的只读 `@`

**优先级：P2。依赖：WP2、WP4、WP6。**

- [x] WP7.1 创建全局 Mention Resolver，以项目、Host、Provider、标题和最近活动定位会话。
- [x] WP7.2 默认生成只读引用包：摘要、用户选中的消息/产物、来源链接和时间戳；离线时标为冻结快照。
- [x] WP7.3 不自动复制完整 transcript；按需读取内容并记录引用来源和访问范围。
- [x] WP7.4 原生 CLI `@file` 等输入不被工作台接管；跨会话引用必须以显式 UI 选择确认。
- [x] WP7.5 工作台级 citation context：发送只接收显式、当前用户拥有的 citation snapshot ID；Codex 接受只读上下文，AGY 明确 unsupported。

**验收：**可从任意项目/Host/Provider 选择会话并只读引用；Agent 无法通过引用直接写源会话。

**WP7.1–WP7.3 已完成切片：**`GET /api/sessions/mentions` 复用会话索引，按当前用户、Host、Provider、Project、状态和文本搜索定位会话，返回稳定 identity 与来源元数据，不读取 transcript。`POST /api/sessions/mentions/resolve` 必须显式指定 Provider/Host/native ID，并在 transcript 读取前重新执行同一发现；未知 native ID 返回 `404 not_found`。Codex 只读取 1–8 个 bounded turns，AGY 只调用 Agent `history`，Claude 明确拒绝。引用包仅包含用户/助手文本、摘要、来源链接、抓取时间和有限的 turn 元数据；工具输出、reasoning、审批、媒体被排除，文本上限 16,000 字符、最多 32 条 item。成功后最多缓存 200 份引用；后续 Host 不可达或来源退出索引时返回 `snapshotState: "frozen"` 的已授权快照，不从未授权 native ID 伪造内容。路径上不存在 send/start/queue/resume/fork/exec 或源会话状态写入。原生 Composer `@file` 未被接管。

**WP7.4 已完成切片：**Composer 增加独立的会话引用入口，经 `GET /api/sessions/mentions` 搜索并经 `POST /api/sessions/mentions/resolve` 换取只读 citation，以不可编辑、可单独移除的 chip 保留标题、来源、live/frozen 状态和受限预览。chip 不写入输入框，不伪造 Provider 原生 mention/slash，也不改变 `@file` 的解析和选择逻辑。前端仍保留显式移除入口，发送协议由 WP7.5 接入。

**WP7.5 已完成切片：**`POST /api/hosts/:id/sessions/:sid/messages` 接受 `context.citationSnapshotIds`，最多 4 个显式 snapshot ID。每个 ID 必须来自当前用户在 resolve 时捕获的 Gateway 快照；未知或跨用户 ID 返回 `404 not_found`，并带 `capability: "citation_context"`。Codex 将本次快照重新标记为 frozen，只生成一个总量上限 16,000 字符的只读 context text item，不重读源 transcript、不复制工具输出、不写入源会话。AGY 发送入口返回 `409 { code: "conflict", capability: "citation_context", support: "unsupported" }`，不调用 Agent。Composer 已把 citation chip 的 snapshot ID 传入 Codex 的发送、排队和 steer 草稿；AGY 仍在发送前拒绝。原生 `@file` 与 slash 检测保持不变。

## WP8 · 主 Agent 委派与调度

**优先级：P2。依赖：WP3、WP4、WP7。**

- [ ] WP8.1 用户可选主 CLI；主 Agent 通过受控 `delegate_task` 工具/CLI 命令请求子任务（plan-entry 切片 Done；受信任 issuer 调用者仍为 WP8.9 残项）。
- [x] WP8.1a 评审委派入口：rail `Delegate task` → `DelegationComposeDialog`，
  选择 source Agent / 目标 Host / verified Workspace / Provider / permission /
  acceptanceProfiles，`taskPrompt` 作为 32k 评审元数据持久化；提交后进入
  `DelegationReviewDialog`。仍为 review-only，不启动 Provider、不创建 Worktree、
  不执行 acceptance；主 Agent 工具调用与自动调度仍未接。
- [x] WP8.1b CLI plan entry：`delegationPlanCreation.ts` 统一浏览器与内部入口的
  计划校验；`/internal/v1/delegation-plans` 仅接受直接 loopback + bearer，
  capability 文件为一次性 `0600`、文件名绑定 boot nonce、60 秒 TTL；请求体
  禁止 source/command/cwd/env/executor/dispatch/acceptance/worktree 字段；成功
  只返回 201 `preview_only` 计划投影。`cli/delegate-task.ts` 仅支持
  `--plan-only`，不复制浏览器 cookie，不产生执行或审批权限。issuer helper
  刻意未挂 HTTP 路由，也未接入受信任主会话调用者。
- [x] WP8.1c trusted main-session issuer caller：由受信任主会话在进程内选择
  绑定用户/Agent/Host/Session 并调用 `issueDelegationCapability`；不得增加浏览器
  可写令牌路由或跨用户绑定。已由 WP8.9.1 的主窗口 native issuer 接线落地。
- [x] WP8.2 Hub/Orchestrator 负责任务记录、依赖、Provider/Host 选择、事件流和结果回收，不代替主 Agent 做对话推理。结果回收切片使用 `delegation_runtime_runs.summary_return_json` 持久 CAS `prepared → sending → accepted | outcome_unknown | blocked`，固定 `clientMessageId` 且不重发；只把遵守 ADR 0017 的 Worker 摘要作为来源会话的一条 user message 回注，不复制 Worker 上下文。
- [ ] WP8.3 子任务适配顺序：Provider 原生接口优先，ACP 可用时作为结构化 Adapter，PTY 作为明确标注的兼容路径。
- [ ] WP8.4 ACP 不负责跨主机传输；跨主机 RPC 仍走 Gateway/Hub 自有协议。
- [ ] WP8.5 子任务包含父子关系、执行权限、工作区、验收命令、取消与超时；失败不能显示为完成。
- [x] WP8.5a 委派计划依赖合同：`POST /api/delegations` 接受可选 `dependsOn`（最多 20 个同一用户计划）；重复 400、未知/跨用户 404、直接/间接循环 409 `dependency_cycle`；`GET /api/delegations/queue` 只读投影 `blocked_by_dependencies/ready/active/terminal`，不启动执行或运行验收命令。
- [x] WP8.5c/WP9.5b admission projection：`GET /api/delegations/admission` 基于当前用户的计划、运行状态和只读 queue projection，按有界的全局/Host/Workspace 并发参数确定性返回 `admitted/decisions/limits`。这是可观察的只读准入投影，不是调度器：不确认 dispatch intent、不启动 Provider、不创建 Worktree、不写数据库、不执行 acceptance。
- [x] WP8.5d/WP9.5c subagent schedule projection：`GET /api/delegations/schedule` 将 admission 结果投影为可审计的多 Subagent 调度候选，保留依赖、Host/Workspace 冲突组、owner、timeout 和 acceptance profile 元数据；策略固定为 `model=current`、`reasoning=low`、`deepseek=forbidden`、`execution=projection_only`。不确认 dispatch intent、不启动 Provider、不创建 Worktree、不执行 acceptance、不写数据库。
- [x] WP8.5d1 scheduler audit fields：每个任务额外暴露 owner Agent ID/name、创建时间与过期时间；审查视图展示 owner agent 和计划过期时间，仍只是投影数据。
- [x] WP8.5f/WP9.5e batch dispatch-intent preparation：`POST /api/delegations/schedule/dispatch-intents` 只接受用户显式选择的 1–20 个 delegation IDs，重新计算 admission 后要求全部 selected 任务 admitted，使用 SQLite 事务一次性创建 `queued_for_confirmation` intents；任一 deferred/unknown/既有 intent/跨用户计划都会整体拒绝并零写入。不确认、不启动 Provider、不创建 Worktree、不执行 acceptance。
- [x] WP8.5g/WP9.5f batch intent UI：委派审查列表支持多选，只有选中任务全部 admitted 且没有已知 intent 时才提供 `Prepare intents`；409 保留选择并显示原因，成功后只刷新待确认 intent 状态，不新增 confirm/execute/Provider/Worktree/acceptance 操作。
- [x] WP8.5h/WP9.5g batch intent confirmation：`POST /api/delegations/schedule/dispatch-intents/confirm` 接受 1–20 个显式 delegation IDs，重新评估全部 intent，只有全部仍处于 `queued_for_confirmation` 才以 SQLite `BEGIN IMMEDIATE` 原子改为 `confirmed`；任一缺失、阻塞、unknown、已确认/取消或并发状态变化都会整体拒绝且不留下部分变更。该确认只记录人工决定并返回 `dispatchAuthority: "none"`，不会创建 execution/run、启动 Provider、创建 Worktree 或执行 acceptance。UI 要求所选项全部 admitted 且当前可确认，否则禁用批量确认。
- [x] WP8.5i/WP9.5h runtime-aware queue/admission：queue、admission、schedule、review 与 dispatch-intent evaluator 统一读取 legacy/runtime execution 状态；active 与 `outcome_unknown` 执行占用全局、Host、Workspace 容量（包括计划已过期但执行仍 active 的情况），unknown 不解锁依赖、不允许重放；legacy 与 structured runtime 插入互斥，避免同一计划形成两条执行记录。该切片修正准入投影，不代表自动调度或启用 DeepSeek。
- [x] WP8.5j/WP9.5i runtime reservation and capability evidence：structured runtime 在 SQLite `BEGIN IMMEDIATE` 中重新校验用户、确认后的 dispatch intent、计划状态、Provider/Host/Workspace 绑定和版本化 Host capability evidence，再以默认 `global=4 / Host=2 / Workspace=1` 原子预留执行槽位；legacy 与 structured runtime 插入共享互斥检查。Evidence 绑定单调递增的 Host 配置版本，Host 更新与旧 evidence 清理原子完成，延迟到达的旧报告不能复活，同一配置版本内更旧的 evidence report 也不能覆盖更新报告；执行前拒绝 stale/changed/fixture evidence。计划取消拒绝已有 legacy 或 structured execution record，避免取消与启动竞态。当前尚无生产 evidence publisher，因此真实 runtime 仍 fail closed。该切片不接 ACP、不创建 Worktree、不执行 acceptance，调度策略继续使用当前模型 `low`，DeepSeek 保持禁用。
- [x] WP8.5b 受控验收 profile 元数据：`POST /api/delegations` 接受可选 `acceptanceProfiles`（注册表 `lint`/`unit`，版本 `1`，最多 4 个）；未知/非字符串/重复/超量 400 `validation_failed`，空数组允许；旧 `acceptanceCommands` 继续兼容读取与展示。公开计划返回 `{ id, version, status }` 与 `acceptanceExecution: "blocked"`。任何真实 runner 或验收执行参数在创建 run 前返回 409 `acceptance_execution_blocked`，不启动进程；fixture 仅写 marker，语义不变。
- [ ] WP8.6 支持受限的多 Agent 计划评审：任务依赖图、有限轮次、主 Agent 汇总、用户确认；不做自由群聊。
- [x] WP8.6a 受限计划评审合同：`POST /api/delegation-reviews` 绑定 1–20 个当前用户且仍可评审的计划，声明 `maxRounds`（1–3）与可选主 Agent；投影当前依赖图、`rounds.execution: "blocked"` 和 `summaryStatus: "not_generated"`。`confirm`/`cancel` 只接受显式用户操作，确认前重读计划并拒绝已取消/过期计划；不启动 Provider、不生成汇总、不执行验收命令、不接受自由聊天轮次。
- [x] WP8.6b dispatch intent 前端垂直切片：在现有委派审查中展示 intent 持久状态、重算 `currentState`、checks 与 unknown/blockers；显式操作限定为创建待确认意图、取消意图和带二次确认的 `Confirm decision`，均只记录人工决定，不启动 Provider；不自动调度、不 execute、不 merge/apply、不运行 acceptance。
- [x] WP8.6c read-only rounds projection：`delegationReviewRounds.ts` 在 `GET` 审查响应中返回 `roundProjection`，按 1–3 轮展示 frontier、依赖/阻塞原因、Worker 终态与摘要证据；`DelegationRoundsSection` 只读展示，不提供控制器、自动轮次、Provider 启动或主 Agent 汇总。
- [x] WP8.7a delegation fixture executor：`POST /api/delegations/:id/execute` 在创建 run 前重新验证 source Agent、target Host/禁用状态/Workspace verified mapping 与 canonical root；只允许 local Host 和 `executor: "fixture"`，不请求模型。写入 `permission=readonly` 返回 403；`workspace`/`full` 当前共用同一 Worktree 边界。run 为单次不可变记录，Gateway 重启把 queued/running 终止为 `failed/operation_outcome_unknown`，不恢复或重放。
- [x] WP8.3b runtime summary 只读审查切片：新增 `GET /api/delegations/:id/runtime`，按当前用户返回该 delegation 最新 `delegation_runtime_runs` 记录；存在计划但尚无 runtime 时返回 `{ execution: null }`。`DelegationReviewDialog` 仅展示 state、revision、时间、adapter、summary/error，不启动、取消、连接 Provider 或改变 dispatch intent。
- [x] WP8.3c runtime readiness 只读投影：委派审查显示
  `native-structured-v1` 合同、实际 adapter version、Provider event stream
  `unverified`、synthetic fixture `not_production` 与
  `executionAuthority: none`。Codex 以外 Provider、缺失/禁用 Host 和未知
  adapter version 显示 blocked；不新增执行按钮、后端权限或自动调度。
- [x] WP8.3d trust hardening：adapter 只发布实际观察到的 method inventory，移除
  虚构的 `codex/native/capabilities` 原生方法；evidence 绑定单调递增的 Host 配置
  版本，执行前拒绝 stale/changed/fixture evidence，Host 更新与旧 evidence 清理
  原子完成，断线 fence 拒绝断线前的旧报告。未知或缺失 inventory 继续 fail
  closed，不能把 transport 连通或测试夹具响应当成生产能力。生产 HostConnection
  仍未接入 publisher，也不发布 `supported` 生产证据；生产 capability publisher
  接线归入 WP8.9，runtime 保持 fail closed。

- [x] WP8.3a 内部运行时合同：新增 `server/src/delegationRuntime.ts` 的
  ProviderAdapter `descriptor/start/events/cancel/collect` 合同、HostExecutor
  v1 请求校验（拒绝 `command`/`cwd`/`env` 等调用方进程权限）、运行状态表
  和 CAS 控制器；新增 `delegation_runtime_runs` 持久状态与
  `recoverAbandonedDelegationRuntimeRuns`，断线、取消竞态、结果收集失败进入
  `outcome_unknown` 且不复用已存在的 delegation 执行记录。PTY 明确拒绝自动
  调度；ACP 仍未接入。本切片不启动模型、不接任意 SSH command、不执行
  acceptance profile。

**WP8.3a 当前边界：**已增加 Codex native structured adapter 和单机
`HostExecutor` 生命周期 seam。HostExecutor 可通过结构化 adapter 轮询 events、
调用 cancel，并将 terminal/collect 或断线结果交回 CAS runtime；在 runtime
插入前重新解析并核对 user、Host、Workspace、root digest、worktree branch 和
directory ID，非 Codex provider 直接 fail closed。请求仍不携带 shell、cwd、env、
任意 command 或绝对 root。新增 WSL Tier-1 structured fixture，通过隔离的
stdin/stdout JSON-lines 进程验证 start/events/cancel/collect、伪造进程字段拒绝
和 transport disconnect → `outcome_unknown`；新增受限 Python WebSocket
app-server fixture，并通过真实 `HostConnection(kind: "ws")` 验证
`initialize`、`codex/native/start|events|cancel|collect`、method-missing
和连接断开；WSL runner 的 shell 脚本通过
base64 解码执行，避免 Windows→WSL 参数转换破坏变量和引号。新增入口为
`POST /api/delegations/:id/runtime`、只读状态/事件查询和取消路由；另有只读
`GET /api/delegations/:id/runtime` 返回最新 runtime summary；入口只接受有界
`taskPrompt`，Host、Workspace、权限、截止时间、Worktree 身份和 root digest 均由
服务端数据库与当前 verified mapping 派生，并要求 dispatch intent 已确认。真实
真实 Codex Provider 事件流、ACP 调度、UI 执行入口或 acceptance runner 仍未完成。现有 Codex
app-server 尚未声明或实现 `codex/native/*` 方法，因此 transport/Provider 返回未知时
只能得到 `outcome_unknown`，不得把 HTTP 202 或连接成功解释为任务成功。当前没有生产
evidence publisher；API fixture 直接向隔离数据库注入 host-report evidence，因此普通
Host 不能启动 runtime，仍 fail closed。已新增内部
`providerRuntimeCapabilityEvidence.ts` probe/evidence 合同和持久化 publisher，但当前 Codex
app-server 没有已验证的 `codex/native/capabilities` inventory 方法，生产 HostConnection
没有接入，未知/缺失结果只形成全 `unknown` evidence。下一步须先有真实协议能力
inventory 及 schema 验收，再接入生产 publisher，并评估真实开发机 Tier-2。

**验收：**主 Agent 可以下发到不同 Provider/Host；用户能看见子任务状态和来源；结果回注父对话，失败和权限请求可处理。

**WP8/WP9 最小安全合同切片：**新增持久 `delegations` 表与 `/api/delegations` 预览 API。请求必须显式给出属于当前用户的 source Agent、target Provider/Host/Workspace、`readonly | workspace | full` 权限、1–8 条验收命令和 1–86400 秒超时；创建时只复用 current `verified` Workspace scope，并保存当时的 Host root。响应固定 `executionMode: "preview_only"` 与 `worktreeCreation: false`。生命周期仅为 `planned | canceled | expired` 的 Hub 元数据；创建、列表、读取、取消都不连接 Provider、不启动 turn、不排队、不写文件、不执行验收命令、不创建 Worktree，也不产生结果或成功 receipt。真正执行、写令牌、队列/恢复和 Git Worktree 隔离仍属于后续 WP8/WP9 验收，不能把这条记录当作已完成子任务。

**WP8.7a/WP9.1a 已完成切片：**新增独立 `delegation_runs` 表与 fixture executor。执行前重新读取 source Agent、Host、disabled 状态和 current verified mapping，并要求 root 与计划时记录一致、Host 为 local、verified root 就是 Git repository root。成功后创建独立 `aiaw/delegation-*` branch 与 `CODEX_HUB_DATA/delegation-worktrees/<id>` worktree，仅在 worktree 写确定性 marker，stage Diff 并返回 bounded patch/stat/changed files。不自动 merge、不推进 source checkout、不运行 acceptance commands、不调用模型。操作 token 每次 15 分钟上限并仅持久化 SHA-256；权限检查与 path 授权独立。run 只允许一次，Gateway 重启将 queued/running 标为 failed/operation_outcome_unknown，不恢复或重放。

**WP6.4b/WP9.4b 已完成切片：**新增 `GET /api/delegations/:id/apply-preflight` 与 `server/src/delegationApply.ts`，作为人工 merge/apply 的只读合同而非授权。响应固定 `revision: "delegation-apply-preflight-v1"`、`applyMode: "manual_confirmation_only"`、`executionAuthority: "none"` 与 `requiresHumanConfirmation: true`；`state` 只在全部 `checks` 通过时为 `ready_for_human_confirmation`，任一确定前置条件失败为 `blocked`，任一读取不确定或 run 为 queued/running/operation_outcome_unknown 时为 `outcome_unknown`。每次读取重新校验 `readonly` 权限、Host 存在/启用/local、Workspace current verified mapping 与计划 root、canonical Git repo root、source branch/HEAD/working tree clean、receipt branch 的 `aiaw/delegation-*` 归属与存在性、worktree 位于 `CODEX_HUB_DATA/delegation-worktrees` 内的 symlink/canonical 检查与 Git worktree registry/branch、worktree HEAD 与 branch tip 一致、branch 仍以 receipt base commit 为祖先，以及 cleanup 尚未记录。GET 不写数据库、不 merge/apply、不 checkout/reset/push、不清理 worktree、不运行 acceptance profile；重复请求只重算，仅 `evaluatedAt` 变化。

## WP8.8 · Gateway 托管 Codex Worker 调度与上下文水位（阶段 3）

**优先级：P2。依赖：WP8.3a、WP8.5j、WP2.7；非 Codex 目标另依赖 WP3.7；ADR 0017。状态：Done。**

- [x] WP8.8.1 生命周期显式接入：`server/src/index.ts` 启动时调用 `recoverAbandonedDelegationRuntimeRuns()`，`shutdown()` 内有界调用 `stopDelegationSupervisor()`；Gateway 重启把 dispatching/running 标为 `outcome_unknown`，不重放。
- [x] WP8.8.2 单一真源：supervisor 只驱动 `delegation_runtime_runs`；新路径不再写 legacy `delegation_runs`，legacy 仅保留读取兼容；顺势拆出 `server/src/db/delegations.ts`，`db.ts` barrel 兼容。
- [x] WP8.8.3 Gateway 托管 `codex exec` Worker：每任务独立目录/进程/日志，stdout 落盘隔离，轮询/流式输出有界；右侧 Worker Inspector 实时查看；结束归一化 `worker-result-v1`（状态、变更文件、命令、测试、失败原因、`tokens used`），解析尾部 `tokens used` 作为成本证据。`readonly` 委派保持 `-s read-only`；支持 Worktree 的 `workspace/full` 委派使用 `workspace-write`，其他 Host/Workspace 明确标记只读回退。
- [x] WP8.8.4 双模式调度：默认“一键半自动门禁”，每次 dispatch 需人工确认；显式开启“托管连续调度”时才自动排队，预算为 `maxWorkers`（并行）/`maxRuns`（累计）/`maxTokens`/`maxWallMs`，熔断后停止新任务、保留审计状态。
- [x] WP8.8.5 硬约束：不做自定义 Handoff，完全保留各 CLI 原生上下文机制；只在 Tab/顶栏显示轻量步数与上下文水位，`>300k`/`>400k` 平台期变色提醒；成本归因面板按来源会话聚合 Worker 次数、累计 tokens、步数与峰值上下文，不从文本猜测 token。
- [x] WP8.8.6 验收：单条本地 Codex 路径完成 `reserve → dispatch → running → terminal event → cancel/recover`；WSL 隔离 fixture 覆盖断线与重启；Worker Inspector 1440×900/390×844 无溢出；原始 stdout 只在受控 Inspector 读取，不进入 API 全量响应或日志。真实 `codex exec` 0.172.0 已通过 Gateway 跑通 Semi-auto 与 Continuous 两种摘要回注；Tier-2 长期回收与可写 Worker 属于后续 WP9.1 验收边界。

**可量化验收：**

- 重启/强杀后无重复执行，abandoned run 全部为 `outcome_unknown` 且配额可回收；shutdown 在既定 grace period 内结束 supervisor。
- 默认模式下未确认的 dispatch 永不启动进程；连续模式超出预算立即停止新 dispatch，已有 run 可取消，审计记录完整。
- `result.md` schema 固定并通过 golden test；`tokens used` 缺失时标记 unknown，不填 0 冒充。
- 上下文水位来自 Provider 协议元数据；不可得时显示 unknown；不得通过扫描 transcript 估算。
- Codex 原生 `/`、`@`、审批、owner、PTY 回归全绿；不新增 Handoff 协议。

**边界：** 阶段 3 先只跑 Codex Worker，不铺开所有 Provider；ACP 结构化流在阶段 2 完成后再接入；不做自由群聊、自动 merge 或自动验收。

## WP8.9 · delegate_task issuer wiring, production capability inventory, finite-round execution controller

**优先级：P2。依赖：WP8.1b、WP8.2、WP8.3d、WP8.6c；ADR 0017/0019/0022。状态：Done（2026-12-04；Issue #21 工程主线收口，子 Issue #23/#24/#27 完成）。**

Issue #9 已收口；本工作包承接并收口剩余工程项，不重做已完成的计划入口、
持久摘要回注、trust hardening 或只读轮次投影。

- [x] WP8.9.1 trusted main-session issuer caller：主窗口 native
  `issue_delegation_capability` 以本地根 origin、原生确认与 no-follow `.control`
  读取选择当前用户/Agent/Host/Session；Gateway 仅接受直接 loopback control bearer，
  capability 仍为一次性 `0600` 文件、文件名绑定 boot nonce、60 秒 TTL。发行限制
  为 2 秒/每窗口 8 次，绑定由 operation 派生会话所有权；symlink/TOCTOU 与 marker
  原子替换边界已加固。Windows `aclUnverified` 不宣称 ACL 私有。UI issuer 只在
  原生壳显示，不产生 dispatch/审批/确认权限；CLI `--token-file` 仍只取得
  `preview_only` 计划投影。
- [x] WP8.9.2 production capability publisher（Issue #23）：生产
  `HostConnection`/Provider adapter 只发布实际协议版本与 method inventory 观察，
  绑定单调递增 Host 配置版本，带 TTL 与 disconnect fence；fixture、旧版本、断线前
  报告与未知方法继续 fail closed。同步拆分 `server/src/rpc/host-connection.ts`。
  未恢复虚构 `codex/native/capabilities` 方法，未把 transport 连通、HTTP 202 或
  测试夹具当生产能力；只有 supported 生产证据存在时 runtime 才可启动。
- [x] WP8.9.3 finite-round execution controller / main-agent aggregation（Issue #24 / #27）：
  在现有 1–3 轮只读 `roundProjection` 之上增加显式有限轮次控制器与前端控制面板
  （`GET/POST /api/delegation-reviews/:id/controller*` 与 `RoundControllerSection`），
  按依赖 frontier 推进轮次；每次推进需显式 `confirm: true`，仅在用户确认且预算/
  取消/断线边界内启动已有 dispatch intent，不自动创建 Worktree、不自动 merge/push、
  不自动执行 acceptance。主 Agent 汇总只来自已授权的 Worker 脱敏摘要（<=8 KiB），
  失败、取消、断线、预算耗尽或 `outcome_unknown` 不得显示为完成且不可重放；
  来源会话回注保持独立显式操作与 `(reviewId, digest)` 幂等；不做自由群聊或自定义 Handoff。

**验收：**CLI 与主会话 issuer 无法跨用户/跨会话伪造绑定；生产 evidence 在配置
漂移、断线与 TTL 过期后拒绝启动；有限轮次控制器对 1–3 轮、依赖阻塞、取消与
断线均可确定终止，主 Agent 汇总不越权读取 Worker 原始 stdout。ADR 0017 的原生
上下文、单条摘要回注、预算熔断与不做自定义 Handoff 边界保持不变；ADR 0019 的
人工审查 → 快照确认 → 候选分支 → 显式放弃/清理边界保持不变，Gateway 不写
source checkout、不自动 merge/push。

## WP9 · Worktree 和写权限隔离

**优先级：P2。依赖：WP6、WP8。状态：Done（2026-12-04；ADR 0019 人工审查
边界，真实 merge/push 仍由人工 Git 执行）。**

- [x] WP9.1 每个可写子任务建立独立 Git Worktree/branch；运行前确认仓库与目标路径。
- [x] WP9.1a local fixture Worktree/branch：执行前确认 verified Git root；worktree 固定落在 Hub 数据目录，branch/commit/路径写入 receipt；不支持 SSH/WS/Agent Host。
- [x] WP9.1b local writable Codex Worker Worktree：`workspace/full` 委派在
  `CODEX_HUB_DATA/delegation-worktrees/worker-<execution>` 创建独立
  `aiaw/worker-*` branch，Worker cwd 固定为该 worktree 并使用
  `workspace-write`；结束记录 branch/base/changed files/diff stat，源 checkout
  不变。
- [x] WP9.1c SSH writable Codex Worker Worktree：POSIX SSH Git checkout 在
  `<home>/.ai-agent-workspace/delegation-worktrees/worker-<execution>`（无 home
  时用 `/tmp/aiaw-worker-worktrees`）创建远端 `aiaw/worker-*` Worktree，
  Worker cwd 固定为该远端 Worktree 并使用 `workspace-write`；结束后保留供
  审阅。非 Git/WS 明确回退 `read-only` 并在 Inspector 标记。
- [x] WP9.2 写权限以工作区/操作 API 执行限制落实，短期 token 仅作身份凭据，不当作沙盒。
- [x] WP9.2a fixture 写权限与 token 分离：`readonly` 在创建 run 前拒绝；`workspace`/`full` 暂共享同一 Worktree 写边界；token 只作执行身份，不参与路径授权，也不返回给 GET receipt。
- [x] WP9.2b Worker 写权限策略：`readonly` blocked；`workspace/full` 只有存在
  独立 Worktree 时才 `workspace-write`，永不 `danger-full-access`；无 Worktree
  明确 read-only fallback 并写入 Worker meta。同一 Host/Workspace 可并行两个
  隔离 Worker，Host=2 / global=4 继续约束。
- [x] WP9.3 独立执行 lint/unit；主 Agent 统一整合 Diff 与冲突，再运行全局验证。执行边界见 [ADR 0010](adr/0010-acceptance-execution-boundary.md)；自由格式 `acceptanceCommands` 在 sandbox runner 前保持 preview-only。
- [x] WP9.3b Worker Worktree 固定校验：`POST /api/delegations/:id/worker/:executionId/checks`
  只接受 `typecheck | unit` 固定 registry；`typecheck` 在 worktree 内执行，
  worktree 缺依赖时使用 source checkout 的 `node_modules`，两边缺失返回
  `dependencies_missing`；`unit` 明确 `unsupported`，不把全量测试伪装为局部验收。
  receipt 有界持久化并显示依赖来源。
- [x] WP9.3a 委派 execution receipt 审查契约：`HubClient` 增加只读 delegation/execution 读取与纯投影函数；前端单测覆盖 receipt、失败现场、cleanup 与缺失 execution；独立 lint/unit 执行仍属于 WP9.3。
- [x] WP9.4 支持人工审查、候选分支、放弃和清理；保留失败现场与操作日志。真实
  merge/apply/push 按 ADR 0019 保持人工 Git 边界。
- [x] WP9.4a 显式 execution cleanup：只允许 terminal run，重新校验 worktree 路径，
  删除已注册的独立 worktree 与 `aiaw/delegation-*` branch，记录幂等 cleanup
  状态；不包含人工审查、merge/apply、放弃或 Provider 调用。
- [x] WP9.4b 人工 merge/apply preflight 合同：对 terminal receipt 做只读再校验，明确 `outcome_unknown` 优先于 `blocked`，重复 GET 只重算不持久化；真正的 merge/apply、source checkout 推进、push、放弃与操作日志仍待后续安全切片。
- [x] WP9.4d Worker Diff 审阅：`GET /api/delegations/:id/worker/:executionId/diff`
  只读返回 `worker-diff-v1` patch/stat/changedFiles；新文件内容用合成 unified
  diff 纳入，128 KiB 上限、二进制标记、绝对路径/凭据脱敏，不写 index/不合并。
  Inspector 提供「查看 Diff」面板，清理入口独立。
- [x] WP9.4e 不可变 review snapshot + 候选分支：完整 Git tree hash（tracked/
  untracked/binary），显式一次性 confirm（tree/source/worker hash），只写
  `aiaw/candidate-*` ref，不 checkout/merge/push/改 source index；source HEAD
  精确等于 Worker base 才允许，SSH/WS 明确拒绝。详见
  [ADR 0019](adr/0019-worker-apply-safety.md)。
- [x] WP9.4c Worker Worktree cleanup：`DELETE /api/delegations/:id/worker/:executionId/worktree`
  只允许 terminal Worker、重新校验 Host/Workspace/verified root，路径由 execution id
  派生；本地与 SSH 均删除 Worktree+branch，持久化 `worktree_cleanup_json`，
  二次清理返回 `already_cleaned`。UI 提供显式「清理 Worktree」。
- [x] WP9.4f cleanup/review 竞争收敛：清理在触碰 Git 前以 SQLite CAS 写入
  `pending` claim（`claimId` + 时间戳），并发清理只有一个赢家；draft/confirmed
  审查阻止 claim，`candidate_created` 允许清理；审查确认在已有 cleanup claim 后
  拒绝。完成/失败只更新同一 claim，候选 `aiaw/candidate-*` ref 与审查 receipt
  在清理后仍可读；SSH 候选明确 `platform_unsupported`，不创建假 ref。
- [x] WP9.5 同一文件或目录有依赖的任务串行调度；独立任务可并行。
- [x] WP9.5b 依赖/冲突感知的连续调度：连续 supervisor 使用纯 scheduler 按
  `dependsOn` 队列合同筛选 ready 任务，按创建时间排序，每个 Host/Workspace
  每波最多启动一个 Worker，并保留 `maxWorkers/maxRuns/maxTokens/maxWallMs`。
  `outcome_unknown` 保守占用配额且阻塞依赖。
- [x] WP9.5a 依赖串行可见合同：队列投影按直接依赖是否 terminal 标记 blocked/ready，并把 queued/running 标为 active、canceled/expired/失败/完成标为 terminal；只作为可观察 contract，不自动排队、不合并、不复用 Worktree。

**验收：**两个独立任务并行时互不改写同一工作目录；用户可先审 Diff 再合并；崩溃后任务状态可恢复。

**WP9 收口（2026-12-04，Issue #10）：** 独立 Worktree/branch、写权限隔离、
Diff/检查、不可变审查快照、候选分支、原子清理与依赖调度均已验收。ADR 0019
明确本期只到「人工审查 → 快照确认 → 候选分支 → 显式放弃/清理」；实际
merge/push 与 source checkout 推进仍是人工 Git 操作，真实 Tier-2 仍是发布门禁。
回归 148 文件 937/937；typecheck、build（主 chunk 277.22 kB）通过；未构建安装包。

## WP10 · Markdown 项目记忆

**优先级：P2。依赖：WP2、WP8。状态：Done。**

- [x] WP10.1 区分项目规则 `AGENTS.md` 与事实/决策记忆 `PROJECT_MEMORY.md`。
- [x] WP10.1a 只读记忆 descriptor：三类 authority 分开，路径只绑定当前 `verified` Workspace root；`AGENTS.md`/`PROJECT_MEMORY.md` 本地与 SSH 有界读取，WS/Agent 明确 `platform_unsupported`。
- [x] WP10.2 建立用户级 `MEMORY.md` 索引，链接到项目级记忆；只在任务相关时按需检索。
- [x] WP10.2c 跨项目只读记忆索引：`GET /api/memory/index` 只扫当前用户、enabled
  Host、verified Workspace 的 `PROJECT_MEMORY.md`，有界（32 Workspace/40 条/120
  全局/64 KiB/200 字符摘要），支持项目/Host/Provider/关键词过滤；不读默认 HOME、
  不返回全文、不写文件。用户级 `MEMORY.md` 与自动提议仍未做。
- [x] WP10.2a Workspace 只读索引：`GET /api/workspaces/:id/memory` 只列当前 Workspace 的两份文档与 `PROJECT_MEMORY.md` 条目；用户级 `MEMORY.md` 仅声明为 `unresolved`，不读 home 目录、不跨项目汇总。
- [x] WP10.2b Workspace Settings 只读 memory 面板：已验证 Workspace 可查看
  `AGENTS.md`/`PROJECT_MEMORY.md` 的文档状态、provenance、stale 标记和 diagnostics；
  未验证 Workspace 保持不可读，未新增写权限。提交 `5f3abf1`。
- [x] WP10.3 记忆条目带来源、日期和适用范围；过期内容可标记并由用户修订。
- [x] WP10.3a 条目 provenance 合同：`source`/`date`/`applies-to` 必需，支持 `status: stale` 与 `stale-reason`；缺字段或非法日期进入 diagnostics，不伪装为可用记忆。
- [x] WP10.3b 条目级过期标记：`stale-intent` 只产生 diff/blocked intent，
  `stale-apply` 要求 confirm+baselineHash，仅改该条目的 `status: stale` 与
  可选 `stale-reason`，正文/邻居条目按原字节保留（含 CRLF）；幂等/越界/
  符号链接/跨用户拒绝。UI 在 Workspace memory 面板显式确认。
- [x] WP10.2d per-user `MEMORY.md` 索引：`CODEX_HUB_DATA/memory/users/<hash>/MEMORY.md`
  只引用项目记忆（项目/Host/Workspace/entry id/date/reference），不复制正文；
  只扫描当前用户 enabled Host + verified Workspace。显式 diff-intent/confirm
  写入，0600 + fsync + atomic rename + baseline CAS；符号链接/越界/跨用户拒绝，
  不读 HOME，不写项目 checkout。
- [x] WP10.4 用户确认后的记忆写入：diff-intent 只返回预览与 baseline hash；
  `POST /api/workspaces/:id/memory/apply` 要求显式确认、verified root、
  非符号链接、baseline CAS；本地 fsync+rename，SSH 远端 hash 校验+临时文件+mv；
  `AGENTS.md` 不可写，并发/重复确认只有一个成功。UI 已接入草稿、Diff、二次确认。
  剩余：用户级 `MEMORY.md` 跨项目索引与自动记忆提议未做。
- [x] WP10.4b 用户级 `MEMORY.md` 历史与回滚：每次 apply 归档旧版本到
  `memory/users/<hash>/history/`（最多 10 份，0700/0600）；rollback 要求
  显式 confirm + baseline CAS + 精确字节恢复，并把当前版本再归档；不跨用户。
- [x] WP10.4a blocked diff intent：`POST /api/workspaces/:id/memory/diff-intent` 只返回行 diff 与 `apply: "blocked"`，不创建/覆盖任何文件，真实确认写入仍待后续切片。
- [x] WP10.5 不自动跨项目泄漏代码、凭据、客户信息或私有对话。

**验收：**Codex/AGY/Claude 任务可读取同一项目规则；记忆写入可审计和回滚；无确认时不悄悄修改长期记忆。

## WP11 · SecretBundle 与配置同步

**优先级：P3。依赖：WP4、设备身份与威胁模型确认。**

- [x] WP11.1 Profile、SecretRef 和 SecretBundle 分离；不复制整个 `~/.codex` 或 `~/.claude`（ADR 0024 + Issue #54：独立 `profile:v1:<uuid>` 实体、`profiles` / `profile_host_bindings` 解耦存储、四级 fail-closed 字段白名单、`unknown` 脱敏保留、ADR 0009 路径 `unresolved` 声明与 `409 profile_revision_conflict` 显式冲突裁决）。
- [x] WP11.2 设备配对、密钥轮换、端到端加密、按 Provider/Host/Profile 授权和撤销（ADR 0024 + Issue #55/#56：Node `node:crypto` 与 Rust `x25519-dalek` / `hkdf` / `aes-gcm` / `ed25519-dalek` 逐字节互通、`POST /api/secret-bundles` / `rekey` / `GET /envelope` 单设备 `wrappedKey` 隔离、24h 持久防重放、±10m 时钟门禁与撤销后即时拦截）。
- [x] WP11.2a ADR 0016 设备身份合同：Ed25519/X25519 私钥只存 OS 密钥库，Hub 只存
  公钥/fingerprint；单次 code 只创建 pending request，owner 按 fingerprint+scope
  显式批准；Tauri IPC 仅 loopback；D0/D1 已实现。
- [x] WP11.3 Hub 只存密文；明文不落日志、不进入 Project Board、不写进 Markdown（Issue #55/#56：服务端零知识密文存储与明文键名 `400 secret_bundle_plaintext_rejected` 拦截；`device_audit` 全脱敏只追加；Rust 本地解封立即 `zeroize` 密钥材料且私钥永不离开 Rust 进程）。
- [x] WP11.4 先实现显式导入/授权，默认同步策略由 ADR 确认（ADR 0024 + Issue #56/#57：默认关闭自动同步；Tauri 专用 `device-identity` loopback `http://127.0.0.1:8060` capability + 双层 origin 校验 + OS 原生默认取消确认框；Nodes & Remote 懒加载界面提供 `NodesProfilesSection` 与 `NodesSecretBundlesSection`，含 `409` 显式冲突对比、非原生降级置灰、撤销本地副本边界声明、`keysOnly=true` 默认解封校验与脱敏审计展示）。
- [x] WP11.4a 只读配置 inventory：Host 暴露 `configRevision`（`updated_at`）；
  `GET /api/hosts/:id/config/inventory` 返回字段分级、路径引用状态、缓存 probe
  与未知字段；默认零 stat/零 SSH/不读 auth.json，`validate=1` 才做有界只读检查。
  ADR 0015 已确认 ProfileV1/SecretBundle 边界；设备身份完成前不开放 SecretBundle。
- [x] WP11.4b 跨 Host Provider 认证矩阵：`GET /api/hosts/provider-auth` 只读
  缓存（零探测）返回 enabled local/SSH Host 的 CLI 可用性/版本/登录状态/
  stale/errorKind；`POST /api/hosts/provider-auth/refresh` 只对显式 target
  探测，最多 2 并发，disabled/foreign/unsupported 不上探测。不读取 auth.json、
  不复制 token、不返回原始 stderr/路径。Settings → Environments 显示矩阵和
  显式 Refresh。

**WP11 收口验收结果（2026-12-04，ADR 0024，Issue #12 / #54 / #55 / #56 / #57）：**撤销设备后立即阻断后续拉取与新封装并在 UI 显式声明无法擦除本地已下载副本（提示轮换上游凭据并 Rekey）；ProfileV1 同步字段与绑定 Host 对用户完全可见且禁止 LWW；所有创建/拉取/Rekey/拒绝事件均记录脱敏 `device_audit`。

## WP12 · Rust 核心渐进迁移

**优先级：P3。依赖：WP1、WP4 的实际运行数据。**

- [ ] WP12.1 明确每个 Node 模块的迁移理由、性能/可靠性证据和退出条件。
- [ ] WP12.2 优先评估 Host Registry、Gateway 生命周期、PTY 与本机系统集成迁入 Rust。
- [ ] WP12.3 保持 Hub API 契约测试，逐模块切换，禁止一次性重写整个 Node Hub。
- [ ] WP12.4 对比迁移前后冷启动、空闲内存、运行进程数和故障恢复。

**验收：**每次迁移可单独回退；不为“Rust 化”牺牲现有功能；测量结果达到预先批准的基线目标。

## WP13 · 多平台、PWA、语音与发布加固

**优先级：P3。依赖：M1–M3 核心流程稳定。**

- [ ] WP13.1 验证 Windows、Linux、macOS 的 Tauri WebView、PTY、快捷键、安装和升级差异。
- [ ] WP13.2 决定响应式网页是否升级为可安装 PWA，补推送与离线行为。
- [x] WP13.2a 可安装 PWA 壳：manifest、192/256/512 图标、生产构建注册最小
  service worker；仅缓存应用壳与静态资源，API/SSE/WebSocket/媒体/认证直接放行；
  离线重载显示明确 Gateway 不可达，不伪造数据。推送与离线数据仍未做。
- [ ] WP13.3 评估无需入站端口的跨网访问；只有自管隧道不足时才实现 Relay。
- [ ] WP13.4 语音采用按住说话、结果先进草稿、可打断；默认不常听。
- [ ] WP13.5 设定跨平台签名、自动更新、崩溃恢复和版本回滚流程。

**验收：**各平台分别完成打包、安装、升级和核心工作流检查；未支持的平台能力明确显示降级状态。

## 依赖顺序

```text
WP0 -> WP1 -> WP2 -> WP3 -> WP4 -> WP5/WP6
                              └-> WP7 -> WP8 -> WP9 -> WP10
                                         WP11、WP12、WP13 后置
```

三阶段排期：`WP2.7 -> WP3.7 -> WP8.8`。阶段 1 是主题/交互复核门禁；阶段 2 只新增 ACP adapter，不改 Codex 原生链路；阶段 3 才引入 Gateway 托管 Codex Worker 与预算熔断。

UI、API 契约测试和 Provider capability 梳理可以并行；跨机器引用必须晚于统一索引和 Gateway；可写委派必须晚于 Diff 审查与 Worktree 隔离。

## 下一步

截至 2026-12-04 的真实状态：

1. 已完成：WP2、WP2.7、WP3.7、WP5（工程级）、WP6、WP8.8、WP8.9、WP9、WP10、WP11（工程级，Issue #12 / #54 / #55 / #56 / #57）Done；WP5.2d D0 持久配对 intent/request、D1 设备授权与 Rust device identity Done。M1/M2 继续 In Progress（真机验收门禁），M3 工程级 Done，M4 WP11 工程级 Done（剩余 WP12/WP13）。
2. WP6.3 Done：ADR 0022 Option A 被接受，不提供通用任务重试。`offline`/`outcome_unknown` 负向回归、任务读取零写/零 RPC 和 API/UI `allowedActions` 已验收。
3. WP6.4 Done：保留只读 Diff 与人工确认 preflight；`executionAuthority: none`，无 merge/apply 按钮或写路由。真实 human-confirmed merge/apply 仍属 ADR 0019 未开放的后续边界。
4. WP9 Done（Issue #10）：Worktree 双 Worker、Diff、原子清理、不可变审查快照、候选分支与依赖调度已验收；ADR 0019 边界保持，真实 merge/push 仍由人工 Git 执行。WP8（Issue #9）已收口，残项转入 WP8.9（Issue #21 / 子 Issue #23/#24/#27）。WP5（Issue #6）工程级 Done，设备配对 D1 与 Rust device identity 已收口。
5. 真机验收低频执行：真实手机/PWA 远程会话、HTTPS 隧道/TLS 部署、注册式 MSI/NSIS 安装/升级/卸载与全新 VM、真实外部模型、Tier-2 `zgca_pro6000` + SSH WS/HMR UI gate、真实 TUI bracketed-paste、签名包。Tier-2 必须使用专用非 root 账户、独立凭据/`CODEX_HOME`/workspace/branch/SSH key/profile 和临时 app-server；WSL 继续作为确定性 Tier-1 fixture。

技术前置保持不变：WP3.1 只接受只读、版本化的 Codex observer/event-stream 证据；WP8.3d 在真实协议 inventory 前保持 fail closed；SSH PTY 只允许远端 loopback app-server + SSH 本地端口转发，server-request、owner/handoff 断连与 Gateway 强杀/重启未验收前不开放远端 PTY。
