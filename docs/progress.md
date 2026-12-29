# 开发进度

## 当前状态（2026-12-29）

- 2026-12-29 `v0.1.80` 顶栏/侧栏状态圆点 120Hz 重绘根除与原生失焦同步（`#641`）：
  - 移除 `38-usage-analytics.css` 的 `@keyframes agent-speed-pulse` 与 `45-agent-badges.css` 的 `@keyframes agent-status-pulse`，保留静态柔光绿点（仅语义 CSS 变量）。
  - 在 `src-tauri/src/lib.rs` 的 `WindowEvent::Focused` 向主窗口发送 `sovrel:window-focus`，并在 `web/src/App.tsx` 订阅同步 `:root.is-window-blurred`。

- 2026-12-29 `v0.1.79` 失焦可见态 120Hz GPU 重绘修复（`#639`）：
  - `03-foundations.css` 对 `:root.is-doc-hidden` 与新增 `:root.is-window-blurred` 均改为 `animation: none !important`，并在 `App.tsx` 同步监听 `visibilitychange`/`focus`/`blur`。
  - 将侧栏常驻 `.paseo-heartbeat-dot` 改为静态柔光圆点（仅语义 CSS 变量），移除 `@keyframes paseo-heartbeat-quiet`，避免 120Hz 失焦可见态持续触发合成帧提交。

- 2026-12-29 `v0.1.78` 桌面性能与内存修复（`#637`，含 PR `#635` 修复基线）：
  - 主窗口最小化/隐藏至托盘时切换 WebView2 `SetIsVisible(false)` + 低内存目标并在恢复/聚焦/通知/Quick Window 唤起时立即还原（不对主窗口调用 `TrySuspend` 以保持 SSE 在线）。
  - 将 `agent-speed-pulse` 改为仅 GPU 合成的 `opacity` + `transform`，并在 `document.hidden` 时通过 `:root.is-doc-hidden` 暂停全部 CSS 动画。
  - 新增 `itemBatcher.ts` 对 SSE `item` 事件做 rAF 合批，`Markdown` 增加 `memo` + `useMemo`，`ArtifactPanel` 缓存派生并按需渲染展开的 Diff 行。
  - `ProjectDocumentIndex` 30 秒定时改为增量 `periodicReconcile()`（保留显式 `recover()` 强制行为），扩展 `IGNORED` 目录并在 Gateway `shutdown()` 关闭全部索引。

## 当前状态（2026-12-26）

| 里程碑 | 状态 | 摘要 |
| --- | --- | --- |
| M0 · 开发底座 | Done | Hub API 回归基线、稳定实体身份与资源基线完成。 |
| M1 · Windows 桌面核心 | In Progress | WP2.6 Done、WP2.7 Done、WP3 Done（工程/合同级）；Tauri 壳、Gateway sidecar、真实桌面首启与历史安装态验收通过。`v0.1.71` 已发布，`v0.1.74`–`v0.1.76` 完成本地构建与隔离验收，`v0.1.77` 汇总桌面端 UI/外观与易用性史诗 `#607`（`#608`–`#614`，PR `#615`–`#621`）并完成三轮实机视觉进化、本地 MSI/NSIS 构建与隔离验收；签名包、Linux SSH 复核及全新用户/VM 验收仍待现场执行。 |
| M2 · Gateway 与远程入口 | In Progress | WP3.7 Done、WP4 Done（工程/合同级）、WP5 Done（工程级）、WP6 Done；SSH Host、服务代理、审批收件箱、遥测、设备配对 D0/D1、Rust device identity、owner UI 与 PWA 壳已落地。关闭门禁只剩真实手机/PWA 远程会话、HTTPS 隧道/TLS、真实 Tier-2 与真实外部模型验收；WP6 已明确无通用 retry、无 merge/apply 权限。 |
| M3 · 跨 CLI 编排 | Done（工程级） | WP8.8 Done，WP8.9 Done（Issue #21 / #23 / #24 / #27），WP9 Done，WP10 Done；只读 `@`、委派审查/队列投影、runtime 合同、CLI plan entry、持久摘要回注、只读轮次投影、WP8.9.1 受信任 issuer、WP8.9.2 生产 capability publisher、WP8.9.3 有限轮次控制器/主 Agent 汇总与前端轮次控制收口已全部落地。关闭门禁仅剩真实主机的低频多机隔离现场验收。 |
| M4 · 跨平台与加固 | In Progress | WP11（ProfileV1 实体、SecretBundle v1 端到端加密与前端显式管理/审计，Issue #12 / #54–#57）工程级完成；WP12 按 ADR 0026 保持 Node Hub，WP13 三平台发布 workflow、PWA 与签名降级流程已落地；剩余 macOS/Linux 安装态与签名实机验收。 |

- 当前实现事实：WP2、WP2.7、WP3（工程/合同级）、WP3.7、WP4（工程/合同级）、WP5（工程级）、WP8.8、WP8.9（Issue #21/#23/#24/#27）、WP9、WP10、WP6 Done；WP5.2d D0/D1 Done。WP8.1b CLI plan entry、WP8.2 durable summary return、WP8.3d trust hardening、WP8.6c 只读轮次投影、WP8.9.1/2/3 全部完成（M3 工程主线收口）。ADR 0022 Option A 已接受（无通用 retry）。ADR 0019 边界：人工审查 → 快照确认 → 候选分支 → 显式放弃/清理；真实 merge/push 仍由人工 Git 执行。
- 回归基线：`v0.1.77` 自动发现 `536` 个测试文件（`packages/mobile-contracts=4`、`packages/p2p-transport=6`、`scripts=19`、`server/test=305`、`web/test=202`），`npm test` `2828` 通过、`0` 失败、`5` 跳过；`typecheck`、`build`、`check:lines`（`1702` 文件，max `800`）、`check:i18n`（`0` 未迁移）与 Rust 门禁（`115 passed / 0 failed / 1 ignored`）全部通过。
- 交付事实：`v0.1.69` 已发布（tag commit `4e0adb4`）；`v0.1.70` 已生成 Draft Release（tag commit `2ab5825`），Windows/macOS/Linux 六个产物与 manifest/SHA-256 一致，Windows MSI 隔离验收通过；`v0.1.71` 已发布并汇总 #351–#365；`v0.1.72` 汇总 #323/#349/#361 多域 UI 与稳定性修复；`v0.1.76` 生成 Draft Release；`v0.1.77` 汇总史诗 `#607`（`#608`–`#614`）并完成本地 Windows MSI/NSIS 构建、双目录归档与隔离验收（未签名，待三平台 tag `v0.1.77` Draft Release）。
- 工程主线：WP5 已在工程级收口（D1 owner approve/deny/revoke、设备/密钥/grant/审计、Rust DPAPI/HKDF identity、redeem/probe IPC、owner UI、懒加载拆分）；WP2/WP3/WP4/WP5/WP6/WP8.9/WP9 与 M3 工程主线已收口（Issue #21/#23/#24/#25/#26/#27 完成）。项目已进入 GitHub Issue 牵引开发模式（`.github/` 模板、`docs/github-workflow.md` 与 GitHub Project #1）。
- 安全边界：候选分支不直接 merge；真实 Tier-2 只能使用专用隔离 profile；设备配对 grant 不是 session/Cookie/SecretBundle，设备客户端不携带 owner 会话；任务重试不重放旧 RPC/turn/命令/审批，失败或未知任务必须新建执行身份；任务读取不写 queue/runtime 行、不发 Provider RPC。

## 待用户低频真机验收

以下项目属于低频现场验收，不阻塞代码、测试或文档推进：

- 真实 Codex/Claude TUI bracketed-paste 接收与终端交接。
- 真实外部模型（真实网络与凭据，非 loopback 合成端点）。
- 真实手机/PWA 远程会话：真机网络、屏幕尺寸、后台/唤醒与移动端交互验收。
- HTTPS 隧道/TLS 实际部署：域名、证书、反向代理 `X-Forwarded-Proto` 与 Secure Cookie/CSP 边界。
- 真实 Tier-2 `zgca_pro6000`：专用非 root 账号、独立 `CODEX_HOME`、workspace/branch、SSH key 与临时 app-server；不得使用默认用户会话、真实项目或真实凭据。SSH WebSocket/HMR 与 UI capability gate 只在该验收后开放。
- 注册式 MSI/NSIS 安装、升级、卸载（含 Issue #429 的简体中文/English 双语界面与进度详情），以及全新 Windows 用户/VM 首启。
- 签名安装包及签名后的安装态验收。

## 最近进度

- 2026-12-26 `v0.1.77` 桌面端候选发布与 UI/外观与易用性全面进化史诗 `#607` 收口（Refs #29 #323 #329 #349 #409 #417 #418 #419 #420 #466 #467 #470 #472 #578 #603；#607 #608–#614 Done）：
  - PR #615（`6b1f072f`，`#614`）：升级项目排期与看板，拉通已有任务进度与 KPI 汇总，新增里程碑时间线与高密度看板卡片。
  - PR #617（`ae28e99d`，`#613`）：Recap 支持 CLI 模型下拉组合框选择，生图工作台支持自定义模版 CRUD 并移除内置模版固定画幅比例锁定。
  - PR #616（`bb5ac6b0`，`#610`）：左边栏「更多」支持排序、设置信息架构重组（解耦外观与语音、收敛远程守护进程）、账号入口消歧并优化 Orchestrate 引导。
  - PR #620（`abb3682e`，`#608`）：侧栏 `by-project` 按项目拍平、强化机器状态圆点与标识、右键归档菜单、工作区折叠与 Windows 目录去重。
  - PR #618（`f628f823`，`#612`）：统一节点遥测 5 槽位与多 GPU 合并卡片，新增采样频率性能护栏与隐藏页签单飞轮询，修复 AGY 1.6.4 登录探测与实时并发速率。
  - PR #619（`04b2263b`，`#609`）：本地与在线 SSH 工作区默认自动验证路径，移除阻断式手工「验证路径」前置门槛。
  - PR #621（`20bc6e26`，`#611`）：重构 Quick Window UI（`QuickWindowBootstrapCard`、`HostStatusDot` 顶栏徽章、无边框高抬 composer、抽屉/空态协调、错误去重）并完成三轮真实网关 + Windows `slipwing view` 视觉审计（`52/52` 页、0 ErrorBoundary/溢出/低对比度、`288/288` 8 皮肤 × 2 模式 WCAG AA `>= 4.5:1` 矩阵通过；浅色 `默认` chip 对比度从 `4.37:1` 提至 `>= 6.7:1`，深色 `--placeholder` 提至 `#878c99`，修复 `WorkspaceRailCard` 网格折行与单 GPU 温度对齐）。
  - 本地验收与归档：`npm run typecheck`、`check:lines`（1702 文件）、`check:i18n`（0）、`build`、`npm test`（536 文件、2828 通过 / 0 失败 / 5 跳过）、Rust 门禁（115 passed / 0 failed / 1 ignored）全部通过；Windows 未签名 MSI（`65,998,085` B，SHA-256 `eb6e93d49b7e69854861f45276c274154265edf3665ce9e1e116764a3c909938`）与 NSIS（`40,411,260` B，SHA-256 `74bda5475c6ac8492f39811bb556ed6e07e93a7de7e401045cf5aaae778a8df8`）已通过隔离 MSI 验收（14/14 门禁 `true`，port `23107`）并完成双目录归档与哈希复验；版本说明见 `docs/releases/0.1.77.md`。

- 2026-12-26 `v0.1.76` 桌面端候选发布与 UI 刷新史诗 / Recap / 现场缺陷修复汇总（Refs #29 #323 #329 #349 #409 #417 #418 #419 #420 #466 #467 #470 #472；#569–#577 #579–#591 Done）：
  - PR #592（`dac2cbd9`，`#582`，Part of `#579`）：在服务端与客户端统一清理会话标题中的内部 XML 包装标签（解包 `<USER_REQUEST>`），并将 Quick Resume 起始页改为无边框主题化布局。
  - PR #593（`d84567ab`，`#584`，Part of `#579`）：Activity Bar 新增 `More`（`···`）溢出菜单与钉选持久化，去重顶部面包屑，过滤空起始态幽灵草稿标签并收敛 `WorkspaceHeader` 右侧工具栏。
  - PR #594（`bcbc595c`，`#581`，Part of `#579`）：新增侧边栏双模式分组（按机器 / 按项目，默认 `by-host`）、`ProjectFirstWorkspaceTree`、按模式显隐的 Host 徽章及 28px 紧凑树样式。
  - PR #595（`5948a28c`，`#583`，Part of `#579`）：移除侧边栏底部全局部分会话告警条，替换为按主机与汇总态可重试的 `HostWarningPopover`。
  - PR #596（`56f14787`，`#569` / `#570`–`#577`）：合入 ADR 0045、跨主机只读 `UnifiedTranscriptReader` 与统一脱敏、持久化 `@` 引用快照、来源追踪与时间窗预览、Recap（复盘）日/周/月/年分层汇总与自动调度/回填、聚合 `@host`/`@today`/`@date`/`@recap` 引用及本地 Markdown 镜像 / Direct Model 执行器。
  - PR #598（`997ef381`，`#591`）：将 Meetings 迁出默认内置 Activity Bar，改为默认关闭（default-OFF）的可选扩展插件，提供直接打开与可选“挂载到左侧栏”开关，并保持 ADR 0036 安全边界不变。
  - PR #597（`0ec58a0c`，`#587`）：新增 Antigravity 订阅等级规范化与 `loadCodeAssist` 实时探测、支持认证与 `0o600` 原子持久化的手动覆盖 `PATCH` API 与 UI，并在多账号 CLI 刷新时传入 `--no-server`。
  - PR #599（`b4a02836`，`#586`）：将 `HostDialog` 删除二次确认条与错误提示固定在 `.dialog-body` 外、`.dialog-foot` 之上，补齐 Cancel/`Escape` 焦点管理与窄屏/矮屏 Playwright 回归测试。
  - PR #600（`62d7ea04`，`#589`）：在设备配对面板过滤原始后端架构告警路径与内部术语，改为中性双语说明文案（保留运行时 `FieldError`）。
  - PR #601（`ff311b7c`，`#588`）：消除 Quick Window 黑屏冻结与启动请求风暴（主线程分发创建与 window chrome、隐藏态初始化底色、放宽 WebView2 低内存参数、合并为单次有界 `/api/quick-window/bootstrap` 请求并引入引用计数共享 SSE 句柄）。
  - PR #602（`c6919704`，`#590`）：对齐 `HostResourceCard` 在 `idle` 态的探测文案（本机直连在线、远程遥测在线与未确认/离线分离显示）。
  - PR #604（`b0badae8`，`#580`，Part of `#579`）：新增左下角 VS Code 风格设置快捷弹出菜单（即时主题/皮肤/密度/字号/分组/语言、直达设置页签、命令面板与版本信息），并去除侧边栏底部重复齿轮按钮。
  - PR #605（`7139835d`，`#585`，Part of `#579`）：校准深/浅表面层级与分割线对比度，去箱化嵌套边框，统一侧边栏/工具栏图标尺寸与 `by-project` 截断布局，并通过全部 864/864 主题×皮肤×表面 WCAG AA 对比度校验。
  - 本次 `v0.1.76` 汇总 `v0.1.75` 以来的全部 13 个合入 PR，版本说明见 `docs/releases/0.1.76.md`；安装包均未签名，商业代码签名、真机、Linux 远程 SSH 与 ADR 0039 密码学审计等外部验收门禁保持开启。

- 2026-12-25 `v0.1.75` 桌面端候选发布与 Wave 1/2 汇总（Refs #29 #420 #417；#201 #374 #375 #552–#554 #557–#559 Done）：
  - PR #555（`54fbab87`，`#552`）：接通移动端 Services & Diagnostics 真实 Gateway 域并新增 `hideNotificationPreviews` 推送预览隐私开关。
  - PR #556（`9dde24b5`，`#553`）：稳定 memory-history 毫秒并列排序，硬化 Git 参数安全、tag 歧义消解、UTF-8 BOM JSON 解析、混合剪贴板粘贴与 CJK 行内代码换行。
  - PR #560（`e4404cce`）：修复 `v0.1.74` Linux AppImage glibc 打包失败（run `51687575292` / job `159777885406`），在 `package-lock.json` 恢复 `@node-datachannel` Linux prebuild `libc` 元数据并在 `prepare-tauri-gateway.mjs` 过滤异构 libc 原生模块。
  - PR #561（`9cb76cb2`，`#554`）：新增 ADR 0042 与 opt-in External MCP Server（`/api/mcp/external`）、SHA-256 哈希可撤销作用域令牌、stdio-to-HTTP 桥与双语设置 UI。
  - PR #562（`2963c6f8`，`#201`）：新增 ADR 0043、loopback CDP 浏览器 broker、fail-closed 审批与安全策略、只读 Windows 桌面桥降级与 `@browser/@tab/@window/@screen` 上下文桥。
  - PR #563（`3f93b610`，`#374`）：新增 ADR 0035 与 Quick Window 双工语音 Phase 1 MVP（AES-256-GCM 密钥加密、受保护 TTS 代理、opt-in VAD/barge-in 与失焦自动停止）。
  - PR #564（`f6b6107c`，`#375`）：新增 ADR 0036 与会议 diarization/分析 Phase 1 MVP（知情分片上传、RFC 9110 Range 回放、Vault 隔离存储与硬删除、本地优先分析及人工确认 Promote-to-Plan）。
  - PR #565（`c731d582`，`#559`）：落地 Paseo UX 与工作区安全套件（独立无项目工作区、归档预检二次确认、CommandPalette Archived/`Ctrl+Y`、Tab Undo 栈、TurnNavRail 预览与精确源码复制）。
  - PR #566（`b4899a58`，`#557`）：新增 ADR 0044、opt-in 私有本地 IPC（named pipe / `0600` Unix socket）、有界 WS `permessage-deflate` 压缩（移动 E2EE relay 保持不压缩）与管理员内存诊断/回收。
  - PR #567（`5acc2d64`，`#558`）：新增原生 subagent/todo 投影与过期运行态清理、按用户/主机工具预批准策略、Host 元数据指令、RFC 8089 安全 `sandbox:/` 链接解析、XSS 安全 MathML LaTeX 渲染与 ACP 每模型思考级别元数据重置。
  - 本次 `v0.1.75` 汇总 `v0.1.74` 以来的全部 10 个合入 PR，版本说明见 `docs/releases/0.1.75.md`；安装包均未签名，真机、签名发布、Linux 远程 SSH 与 ADR 0039 密码学审计门禁保持开启。

- 2026-12-25 `v0.1.74` 桌面端候选发布与 Windows OpenSSH 远程主机落地（Refs #29 #420 #417；#540 Done）：
  - PR #550（`c1da7246`，已完成 `#540`）：完成 Windows OpenSSH 远程主机支持（遥测、CLI 探针、路径校验与只读预览/文件检索），采用恒定短长度 UTF-16LE `-EncodedCommand` stdin-Base64 加载器、UTF-8 Base64 JSON 参数、无 BOM `UTF8Encoding($false)`、`stderr` 跨语言检测、`Get-Item -Force`、PowerShell 5.1 空/单条目数组保护与 `SSH_TELEMETRY_TIMEOUT_MS = 18_000`；实机 Windows 11 SSH 6/6 验收通过，定向测试 93/93 通过。
  - PR #549（`9521445b`，`Refs #420`）：完成 M13.34 安全审计 P2-1/P2-2 修复与 Rust crate 级 `TEST_LOCK` 统一（`20/20` 并发通过），并收窄 `native-build-config.test.ts` 类型检查。
  - PR #539/#542/#544–#548：打通统一 `mobile-release.yml` dry-run（`51660212383` 全绿，未签名产物校验通过）。
  - 本次 `v0.1.74` 汇总 `v0.1.73` 以来的全部合入成果，版本说明见 `docs/releases/0.1.74.md`；安装包均未签名，真机、签名发布、Linux 远程 SSH 与 ADR 0039 密码学审计门禁保持开启。

- 2026-12-24 M14 · T15 移动 Compose 新建会话生产链路与 T13/T14 进展（Refs #526 #527 #528）：
  - 前置进展：`#526`（PR #530）完成移动端只读用量投影 `core.usage` / `usage.overview`；`#527`（PR #536）完成移动端只读模板目录 `core.templates` / `templates.list`。
  - `#528` 接入移动端新建会话生产链路：`server/src/mobile/compose` 注册 `core.compose` rev 1（`compose.targets` 只读目标列表 + `sessions.create` 写操作），新增最小写能力 `"sessions.create"`（严格不加入 `minimalReadOnlyGrants` / `minimalPairingGrants`，需 Owner 显式批准）。
  - 服务端按 `hosts.read`/`projects.read`/`models.read` 逐项过滤授权目标，脱敏主机/工作空间/助手标签并裁剪到 64 KiB（`truncated` 显式标记）；`sessions.create` 拒绝任意 `cwd`/Shell/环境变量/模式混用，实时核对设备/grant 撤销，复用既有 `startLocalEphemeralCodexThread` / `createLocalClaudeSession` / `createAcpSession` / `openAgyConversation` / `executeSessionMessageInput` / `ModelChatService`（并提供依赖注入钩子）；会话已创建但 `initialPrompt` 失败/中断时写入持久 `outcome_unknown` 并保留 `resultRef` 防止重放。
  - 移动端提取 `composeCopy.ts` 双语词库，新增 `mobile/src/features/compose/*`（`composeValidation.ts`、`realGatewayClient.ts`、`composePendingJournal.ts`、`composeController.ts`、`useGatewayCompose.ts`、`ComposeView.tsx`），接通 `app/compose.tsx` 与 `app/assistant.tsx` 的只读 `chatId` 交接；生产矩阵 `compose` 切换为 `gateway`。
  - 备注：`registerMobileModelGateway` 已自动调用 `runtime.attachModelChatService?.(service)`，在真实进程内向 Compose 暴露共享 `ModelChatService`。

- 2026-12-24 M14 P2P V1–V4 波次收口与 `#534` 审计 P2 加固 / `#428` 竞态修复（Refs #468 #469 #470 #471 #534）：
  - V1–V4 工程基线依次合入：`#468`（PR #529，`8aca46bd`）后台 P2P 路径控制器与质量滞后评估、
    `#469`（PR #531，`625de6fc`）安全切换/排空与 `#453` 写栅栏、`#471`（PR #532，`94288411`）
    签名灰度策略与聚合诊断、`#470`（PR #533，`58e84555`）独立对抗审计（0 个 P0/P1 漏洞）。
  - `#534` 关闭 `#470` 的 `P2-1`–`P2-3` 与 `Info-1`–`Info-2`：`sanitizeDiagnosticInput` 捕获 getter
    异常并返回 `null`；`P2pAttemptPolicyInput` 增加 `disableScope`（`'policy' | 'local_scope'`），
    `decidePolicyUpdate` / `P2pPathController` 在 `setPolicy(null)` 后继续锁定同 `(K, rev)` 的策略禁用，
    同时允许 `cellular` → `wifi` 等本地作用域恢复重新启用；`P2pRolloutClient.applyEnvelope` 单次
    冻结读取 `target`（异常 fail closed）并补齐 `hasControlChar` 与 `capturePlainRecord` 异常包装；
    Relay `rolloutPolicy.ts` 同步包装 `capturePlainRecord` 的 `input[key]` 读取；补充跨窗口回拨时钟
    偏斜测试并硬化 `server/test/issue-428-image-attachments.test.ts` 的 `readFirstPromptLog` 等待 JSON 解析完整。
  - 生产默认保持 fail-closed：`ConnectionProvider.tsx` 默认 `policy: null` 与
    `disabledP2pHandoffCoordinator`，`server/src/mobile/p2p/nodeRuntime.ts` 默认
    `getReliability() => null`；无用户可见 P2P 开关。真机、签名包、跨端 NAT/STUN 实网（V5）
    以及 ADR 0039 `snow` 独立密码学审计门禁仍保持开启。
  - 验证：`relay` `typecheck` + `test`（151/151）；`mobile` `build:contracts`、`typecheck`、
    `test`（717/717）、`check:lines`（305 文件，max 800）、`check:i18n`（0）；根 `typecheck`、
    `check:lines`（1485 文件，max 800）、`check:i18n`（0）；`issue-428-image-attachments.test.ts`
    连续 3 次 33/33 通过。

- 2026-12-24 Issue #454 M14 T12 生产入口禁止静默回退演示数据（Refs #454）：
  - 新增显式构建门禁：`SOVREL_MOBILE_DEMO_PREVIEW` 默认关闭且只接受精确 `1`；
    `app.config.js` 与 `metro.config.js` 共用 `config/demoPreviewFlag.cjs`（无
    trim/raw 分歧），生产 alias 固定解析到无 fixture 的 `productionRuntime.ts` /
    `uiProductionRuntime.ts`，More 同时要求运行时 `available`，非法或错配值不会
    启用演示数据。
  - 提交覆盖 Connect、Work、Session、Composer、Inbox、Runs、产物、Direct
    Assistant、More、Usage、Templates、Settings、Compose、Services 与
    Diagnostics 的可执行 production entry matrix；Work 使用仅
    `sessions.work.snapshot` / `sessions.work.follow` 的能力路径，最小
    `sessions.read` 即可加载，Session 保留完整 transcript 要求并保留 Work
    launch 的 permission/unsupported/incompatible/unknown 状态、清空终端缓存且
    不显示 Reconnect；Inbox/Runs/Direct Assistant
    对 permission-denied、unsupported、offline、incompatible、unknown 与 generic
    error 保持分离，`support:'unknown'` 保持 unknown，Runs 保留 source_unknown；
    缺 userScope 继续 `do-not-persist`；#517/#521/#522/#524 的写栅栏与恢复边界
    保持不变。
  - 生产真实模式中 Usage/Templates/Compose 显示显式不可用状态（Usage/Templates
    回指 #414），Services/Diagnostics 作为 `#414` 范围外的待接入项明确占位且不
    指向 `#414`；AppShell 持有单一 `expo-secure-store` 设置控制器，冷启动应用
    已存主题/语言，More 与 Settings 的主题修改走同一持久化路径。
  - 验证：mobile `typecheck`、`npm test` 666/666、`test:release` 21/21、
    `check:lines`（289 文件，max 800）、`check:i18n`；Android/iOS 生产 Expo
    export 分别为 3721/3726 modules，真实导出含 2 个 Metro source map
    （7405 resolved modules），55 个产物文件经 `check:production-bundle`
    结构性依赖图与标记扫描无 demo/fixture 泄漏；显式 demo export 被同一门禁
    正确拒绝。Expo public config
    默认 `demoPreviewEnabled=false`，显式 `SOVREL_MOBILE_DEMO_PREVIEW=1` 时为
    `true`。根仓 `typecheck`、`check:lines`（1485 文件）、`check:i18n`、
    `build` 与完整 `npm test`（479 文件、2543 项：2539 pass、4 skipped、
    0 fail）通过。隔离 Gateway 与受控 Host/Provider 替身测试覆盖上述入口与状态；
    真机、签名安装包、真实付费 Provider、真实 Host 与部署仍属独立 V5 验收。

- 2026-12-23 Issue #449 M14 T07 真实移动 Composer 发送、附件与打断（Refs #449）：
  - 新增生产 `GatewayMobileComposerModel` 与 `composerAdapter`，注册
    `sessions.input.snapshot`、`sessions.send`、`sessions.interrupt` 和
    `core.attachments` 上传方法；HTTP 与移动协议共享同一会话输入应用层，
    不复制 Codex/Claude/AGY 状态机。能力按实际 grants、Host 与 Provider
    `imageInput` 声明，Agent/不支持 Host 不伪造附件能力。
  - 实现 ADR 0038 `BinaryTransferFrame` 附件路径：服务端签发绑定用户、设备、
    connection ID/epoch、会话与 begin operation 的 upload ticket，限制 64 MiB
    总量/60 KiB E2EE 兼容块大小并保留 512 KiB 协议硬上限；逐块与整文件校验
    大小、单调 offset、SHA-256、过期、取消和实时授权撤销，仅落盘到
    `CODEX_HUB_DATA/mobile-uploads` 并最终注册 upload-scoped media token。
    `sessions.send` 只接受已验证的该会话 Host 图片 token。
  - Relay、SSH、P2P 明文适配器统一转发到共享 binary dispatcher；未知
    finalize/发送/打断回执进入 durable operation ledger 的 `outcome_unknown`，
    移动端锁定 Composer 且重连/刷新不自动重放。真实模式接入
    `useRealComposer` 与 `createRealComposerGatewayClient`；真实设备 picker、
    share、mic 仍明确 fail closed 并留给 #418/#419。
  - 验证：根 `npm run typecheck`、`npm run check:lines`、`npm run check:i18n`、
    `npm run build:server` 通过；rebase 到含 #513 的 `main` 后，Direct
    Assistant 重连/路由重挂与 #449 定向组合 82/82 通过；mobile `npm test`
    550/550、typecheck、`test:release` 17/17、`check:lines`、`check:i18n` 通过；#449 新增
    composer/binary/P2P/SSH/Relay 定向测试通过，既有会话输入、附件、
    queued-message 与 ephemeral-turn lease 回归通过。未在本机运行根全量测试、
    Rust/Tauri 或 Expo 导出，由 exact-head 远程 CI 补齐；真实手机、签名包和
    外部 Provider 仍属 V4/V5 外部验收。

- 2026-12-21 Issue #431 Host 状态卡片与内容/额度嗅探性能（Closes #431）：
  - `HostResourceCard` / `NodesRemoteView` 拆分连接探测、资源遥测与逐 Provider CLI 状态，
    固定指标栅格与卡片头部层级；每个任务独立显示检测内容、已耗时、上次成功时间与重试/跳过入口。
  - 将 Codex rollout 内容/额度扫描拆为异步有界遍历与缓存快照，支持取消、超时和
    stale-while-revalidate；遥测与 CLI 探测增加 SWR/总超时/AbortSignal，usage sync 按 Host 并行，
    慢 Host 不再串行阻塞其他 Host 或页面首屏。
  - 验证：`npm run typecheck`、`npm run check:lines`、`npm run check:i18n`、`npm run build`
    通过；rebase 后完整回归 378 个测试文件、1958 项中 1957 项通过，唯一失败为已知
    `pm-automation-http` 的 `ECONNRESET` 环境抖动，单独复跑通过（此前本分支完整回归
    1955/1955 全绿）；新增大型 fake rollout 目录、缓存/超时与慢 Host/CLI 浏览器回归覆盖。

- 2026-12-21 Issue #429 Windows NSIS 双语界面一致性（Refs #429）：
  - 显式发布 English + SimpChinese，关闭语言选择器并跟随 Windows 默认 UI 语言，
    未匹配时回退首项完整语言 English；模板仅在启用选择器时执行语言选择、保存和
    卸载读取宏，避免系统语言模式下卸载器仍弹选择器或读取旧语言值。
  - hooks 的 10 条 `DetailPrint` 全部完成中英本地化；`taskkill` 改用
    `nsExec::Exec`，避免系统本地化命令输出混入 Details。
  - 验证：`npm test` 377 个文件、1950 项全部通过；typecheck、行数、i18n、build、
    `cargo test --lib`（112 passed / 1 ignored）与本地 NSIS 构建均通过；产物
    `Sovrel_0.1.73_x64-setup.exe` 36,794,360 B，SHA-256
    `9a90babbdd71c4e5dd8c5da19d693640b3a39928422b144f81f18bf0490ea70d`
    （未签名）。真实中英文 GUI 安装/覆盖升级/卸载截图与日志仍待外部验收。

- 2026-12-21 Issue #432 生图工作台 UX 与功能完整性（Refs #432）：
  - 开工检索确认报告中的示例分类文案不存在于当前仓库、全部 Git refs/历史、邻近 worktree
    及已安装 `v0.1.73` Gateway 静态资源；按通用能力实现建筑、室内、产品、风景、人物五个
    内置提示词模板，不把用户示例硬编码成产品分类。
  - 模板整卡改为原生 `<button>`，鼠标、`Enter`、`Space` 共用路径；套用后同步填充参数、
    显示模板详情并筛选服务端分类结果。分类与搜索共同走 `/api/image-studio/items` 查询，
    卡片计数、批次块和结果网格保持同步。
  - 新增画廊单选、全选和多图批次选择；`POST /api/image-studio/items/archive` 按请求顺序
    返回真实 ZIP（`01-` 前缀、24 张/200 MiB 上限），空选择、重复 ID、缺失/不可读文件、
    跨用户和超限均显式失败。客户端流式读取响应并展示准备、进度、成功、局部失败、超时与
    重试状态。
  - 生成项持久化真实 `category` 与解码后的图片 `width`/`height`（PNG/JPEG/GIF/WebP）；
    旧记录按文件头补齐尺寸，无法解码时返回 `null`，UI 不伪造分辨率。
  - 重做双栏桌面层级与窄屏单列滚动布局，拆分为 `76/77/78-image-studio*.css` 三个
    ≤800 行样式模块；补齐加载/空筛选/错误/生成中/失败重试、空结果入口、设置加载重试和
    设置抽屉 `Escape` 关闭；保留搜索、复用参数、复制、单图下载、删除、设置与大图预览。
  - 验证：服务端 Image Studio `8/8`、Web 单测 `5/5`、Playwright 工作流 `1/1`（含
    1920×1080、1280×720、390×844 截图与无横向溢出断言）；`typecheck`、`check:lines`、
    `check:i18n`、`build` 通过。全量 `npm test` 1952/1953，唯一失败为无关
    `project-context-browser` 的 Vite HMR 端口 `24678` 占用，隔离重跑 `1/1` 通过。
    手动用 `tar` 验证 ZIP 可解压且内容/顺序正确。
  - 合并后独立复查又修复五项：ZIP 改为固定文件句柄与 64 KiB 分块流式输出、原生
    `zlib.crc32` 增量校验；生成完成后改用最新搜索/分类重新加载；筛选失败清空旧结果并
    阻止误操作；响应新增独立 `searchTotal`；归档测试改用四张可区分 PNG 并经 Python
    `zipfile` 校验 CRC、中央目录、顺序与内容。定向 15/15、typecheck、行数与 i18n 通过；
    8 MiB 流式基准约 95 ms，验证期间事件循环保持响应。
  - 第二轮复查补上浏览器内存边界：选定图片总字节上限 64 MiB（服务端 API 仍为
    200 MiB）、筛选变化在 150 ms 防抖前立即撤销旧请求并清空旧操作、生成完成刷新后仅
    自动恢复仍可见的新图片选择；Node 引擎下限同步为 `>=22.2`。定向 16/16、浏览器
    回归、typecheck、行数与 i18n 通过。

- 2026-12-21 Issue #430 多 Host 工作区身份与路径验证闭环（Refs #430）：
  - Workspace 按 Host + 规范根路径去重；导入、扫描、旧数据启动迁移统一复用记录，手动重复添加稳定返回 409。
  - 侧栏逐工作区显示 Host 徽标；验证上下文新增 `missing_path`、`verified_on_other_host`、`host_offline`、`mapping_conflict` 与 `verifying` 等稳定状态，原始 Host 路径错误不再进入 UI。
  - 目录预览、侧栏、设置、新建会话、草稿编辑与委派选择器共享服务端验证/刷新事件；忽略提示只隐藏徽标，不改变只读权限。新增前后端 #430 回归覆盖。

- 2026-12-21 Issue #440 Workspace 状态竞态与只读保护（Refs #440）：
  - 每次刷新/验证在发起时绑定当前认证用户、auth epoch 与单调 generation；登录、登出或换用户立即清空旧快照，迟到响应既不能跨用户广播，也不能回退同一用户的新快照。
  - 设置、Console、New Session、Delegation Preset、Fork 与 Delegation Review 等生产入口全部迁到共享 loader 或 auth-scoped snapshot；真实 Edge 浏览器挂载实际 New Session、Draft、Delegation、Preset Editor、Fork 与 Review hook，覆盖同路径跨 Host、验证成功重开、失败本地化只读、隐藏提示持久化及 user-A 延迟响应跨登出/user-B 登录隔离。
  - 移除存在持久引用的 Workspace 时先读取 delete-impact 与 fingerprint，显示引用数量/来源和同 Host 已验证别名；必须显式选择并确认后才发送 `{confirm, expectedFingerprint, reparentToWorkspaceId}`。过期或目标冲突的 409 只刷新影响并清空确认，不自动重放；无合格别名时禁止删除。删除成功后走认证/generation 作用域的刷新。
  - Project Import 分别保存被动读取 generation、订阅到的完整 `{generation, workspaces}` 快照与 workspace-only partial 事件；扫描结束时以完整快照为基线叠加更高 generation 的局部更新，初始尚无订阅完整快照时也会回到底层完整列表，不会把单条验证事件误当作全集。预览展示已注册 Workspace 的验证状态，并覆盖被动读取先返回、局部事件后到、Host 扫描仍挂起的竞态。
  - 验证：Workspace/workspace-tree 定向测试 29/29、8 个真实浏览器场景、Web typecheck、`check:lines`、`check:i18n` 与 `git diff --check` 通过。未使用真实用户 Workspace、凭据或 SSH Host。

- 2026-12-17 `v0.1.72` 多域 UI 与稳定性修复（Refs #323、#349、#361、#208、#329、#358）：
  - 并行复查 10 个界面域：框架导航、会话树/顶栏、聊天 transcript、Composer/模型选择、
    任务中心/审批、项目与工作区、设置中心、Host 遥测、定时任务、Swarm 编排，
    以及文件/Git/服务/终端、用量图表、弹窗和快捷小窗。
  - SSH Codex probe 与 app-server 启动共用已验证路径；会话历史与实时流按会话隔离，
    旧请求不再覆盖已完成状态或过期外部占用。
  - 草稿与待发队列按账号、Host、工作区和会话隔离；失败发送保留新输入。
  - 定时任务导入绑定预览快照与明确选中项，空选择/过期快照拒绝写入；暂停在派发
    完成时仍生效，并发执行状态按任务隔离，破坏性操作改为应用内确认。
  - 设置页压缩主题卡、区分同名长路径；任务列表/看板按实际宽度双行重排；Swarm
    终止/阻塞/重复计数与旧快照收敛。
  - 验证：371 个测试文件、1928 项通过、0 失败、0 跳过；设置中心 84 个浏览器场景
    通过；typecheck、行数、i18n、build 与 diff 检查通过。
  - Windows MSI/NSIS 本地构建完成，MSI 隔离验收全部 gate 通过：payload 完整、
    exe/Gateway 版本 `0.1.72`、Edge 首启、优雅退出、端口释放与临时目录清理；
    体积与 SHA-256 记录在 `docs/releases/0.1.72.md`。未执行注册式安装、升级或
    替换运行中的安装版（验收期间仅观察到现有 `0.1.70` Gateway，未停止或修改）。

- 2026-12-17 `v0.1.71` 汇总发布候选（Refs #351–#365）：
  - 统一 Side Chat 生命周期、会话内用户输入/elicitation、原生系统通知与安全点击路由、
    CLI Runtime Profile 与受限原生配置、会话活动/用量/导航快照、工作区树与未验证预览。
  - 增加中转额度监控、实时速率面板配置、存储保留策略与真实远端 HOME 路径解析；
    扩展页提供可校验的 AI 插件创建提示词和受控查询/安装/启停接口。
  - 工作台遥测与项目身份、Markdown 表格/正文图片全屏查看、审批收件箱与“收集为任务”
    语义、弹出窗/快捷小窗热键状态机均已收口。
  - 验证与安装包边界记录在 `docs/releases/0.1.71.md`；真实 CLI、SSH、Windows Toast、
    安装版热键与低频视觉验收仍不把 CI/确定性夹具等同于真机验收。
  - Windows MSI 隔离验收 14/14 gate 通过：payload 完整、exe 版本 `0.1.71`、
    Gateway health `0.1.71`、5 个 UI 资产、浏览器加载、优雅退出、端口释放与临时目录清理；
    两个安装包均未签名，未执行注册式安装、升级或替换运行中的 0.1.70。

- 2026-12-17 Issue #351 统一 Side Chat 工程切片（Refs #351）：
  - 新增 `ConversationSideChat` 持久关系与 `/api/conversations/:id/side`
    生命周期；侧聊子会话从普通会话索引隐藏，只在母会话关系下展示。
  - Codex 使用原生 `thread/fork` 的 `ephemeral`、`tui_side_chat`、
    `developerInstructions` 与 `lastTurnId`；Claude 使用
    `--resume --fork-session` 并从 `system/init` 捕获新 session ID；AGY
    仅在 ACP 声明 `sessionCapabilities.fork` 时调用 `session/fork`。
  - 侧聊强制只读；临时/持久存储、AGY 持久降级、关闭确认、持久重开和
    父/子状态展示已接入会话操作菜单与 SplitStage。
  - 新增 server 契约测试（Codex/Claude/AGY）和 UI 静态回归；真实 CLI
    父子 stream、真实 AGY ACP、桌面窄屏与键盘焦点仍属外部验收。

- 2026-12-17 Issue #352 统一 Agent 用户输入通道（Refs #352）：
  - 新增版本化 `UserInputRequest` / `UserInputResponse` 投影，覆盖 Codex
    `item/tool/requestUserInput` 与 MCP elicitation form；字段限定为确认、
    单选、多选、文本和多字段表单，未知 schema、嵌套对象与外部 URL 明确
    fail closed，不猜测、不打开 URL、不写日志。
  - 新增 session 绑定的查询/提交路由；Hub 重新校验 pending request 的
    `threadId`、选项 ID、文本/数字边界与过期状态，只写回原 transport，
    重复提交返回 `404 stale`，Codex 无答案取消返回
    `409 unsupported_cancel`。
  - Transcript 末尾增加紧凑用户输入面板；审批收件箱中的 user-input 仍为
    只读导航行。ACP permission 提供具名 options 时，审批卡会显示这些名
    称，但仍映射现有 allow/deny 语义，不绕过审批 owner。
  - 验证：新增 server contract tests 与 390px 双语浏览器交互测试，
    `typecheck`、`check:lines`、`check:i18n` 通过；真实 Codex/MCP provider
    turn-resume 仍待低频真机 smoke。

- 2026-12-17 CLI Runtime Profile 与受限原生配置（Refs #354 / #355）：
  - ProfileV1 新增显式 `defaultMode` 与可选 `systemPrompt`，仍沿用独立 UUID、
    revision/digest 与 `409` 冲突裁决；Host binding 记录最近
    `applied/failed/skipped` 与时间。
  - 新增 `/api/profiles/:id/targets|apply|sync`：按目标 Host 重新检查
    Provider/模型/capability，返回逐 Host 结果；应用只影响下一次新建或恢复
    会话，不写原生配置文件。
  - 新增 `/api/hosts/:id/cli-config/:provider` 与 preview/apply/backups/
    rollback：Codex TOML、Claude/AGY JSONC 仅编辑白名单字段，保留注释与未知
    字段；固定 CLI home 文件名、1 MiB 上限、拒绝 symlink、原子替换、最多五份
    备份，并在写入后重新读取校验。
  - New Session 增加 Runtime Profile 选择器；Profile 表单与卡片增加模式、
    系统提示词、应用目标、最近结果和原生配置入口。
  - 验证边界：本地/SSH fixture 覆盖编辑、冲突、备份与回滚；真实 Codex/
    Claude/AGY 重启后读取、Tauri 原生确认与真实远端账号仍待低频验收。

- 2026-12-17 Issue #362/#363 中转额度、速率面板与存储策略（Refs #362, #363）：
  - 用量设置新增可配置 Sub2API 中转额度监控；密钥写入网关数据目录下的
    所有者文件（0600、用户哈希路径），页面只显示遮罩后缀。URL 仅允许
    `https://` 或 loopback HTTP，请求有 8 秒超时、256 KiB 上限与重定向拒绝；
    `ok/no_key/timeout/http_error/tls_error/invalid_json/unsupported/stale`
    均显式展示，失败不会伪装为零余额。
  - 实时速率面板增加用户级位置、Host、指标与刷新节奏配置，顶栏胶囊与用量页
    共用同一保存配置；空闲保持 standby，额度消耗速率在数据不足时明确不可用。
  - 存储扫描改用远端账号实际 HOME 与多套 AGY/Claude 布局，输出
    `observed/not_found/permission_denied`，不再把缺失目录显示成成功 `0 B`。
  - 新增 Codex/Claude 历史保留策略：扫描 → dry-run 预览 → 二次确认 → 归档到
    Gateway 数据目录 → 重新扫描。运行中或 15 分钟内修改的会话会保留，AGY
    原生压缩明确为 `unsupported`。
  - 验证：新增服务端/前端契约测试通过；全量 `npm test` 1851/1852，唯一失败
    `pm-automation-http` 为 ECONNRESET，单独重跑通过；`typecheck`、
    `check:lines`、`check:i18n`、`build` 通过。真实中转密钥与 zgca 远端扫描
    仍属外部验收。

- 2026-12-17 Issue #359 工作区树、未验证预览与重连状态（Refs #359）：
  - 展开状态按 `hostId::normalizedCwd` 隔离；自动展开仅响应选中项变化，
    手动收起不再被 rail reveal 立即弹回。
  - 新增 `GET /api/workspaces/:id/preview` 只读目录预览：不接收任意路径，
    最多 80 个顶层条目，只返回元数据，明确 `pathAuthority: preview_only`
    与 `writeAuthority: none`，不升级 PathMapping，也不开放会话/终端/写入。
  - 未验证工作区可展开查看目录摘要；警告可按 Host + Workspace 持久隐藏并
    恢复，所有写入口保持 disabled。
  - 会话 SSE 改为最多 4 次自动重试，展示失败原因、次数、手动重试与取消；
    成功后清除旧重试文案，observer/speed 流的生命周期重连保持不变。
  - 验证：新增 preview/state-tree/warning-prefs/finite-SSE 回归；定向
    26/26，全量 1849/1850（唯一失败为无关的 `pm-automation-http`
    `ECONNRESET`，单跑通过）；`typecheck`、`build`、`check:lines`、
    `check:i18n` 通过。真实 zgca SSH 断线与桌面窄屏视觉仍需低频现场验收。

- 2026-12-17 收集与审批收件箱语义（Refs #365）：
  - “收集任务”改为“收集为任务”，展示目标项目、保存位置与来源；保存后提供
    打开任务、查看来源与完成出口，不再直接关闭或暗示自动执行。
  - 审批收件箱说明其“待处理请求与注意力”边界，并新增待审批、运行/完成、失败、
    委派结果筛选；空态、读取失败和离线 Host 明确区分未知与空结果。
  - 验证：聊天收集浏览器回归覆盖中英文、390/1440、保存后任务/来源出口、
    草稿隔离与快速 Tab 循环；类型、行数与 i18n 门禁通过。

- 2026-12-17 插件 AI 创建提示词与 Agent 控制接口（Refs #364）：
  - 扩展页新增一键复制 AI 插件创建提示词；提示词由服务端 schema 常量生成，
    包含 v1/v2/v3 兼容边界、能力/权限矩阵、示例 manifest、校验命令与生命周期。
    样例通过官方 schema 校验与 `validate-plugin` CLI 兼容校验。
  - 新增 `sovrel-plugin-control-v1` 查询、安装预览、摘要绑定安装与按用户启停
    接口；安装预览不写盘，安装要求 `expectedDigest + confirmed: true`，不重放
    未知写入；项目授权继续由 ADR 0031 grant 路由独占。
  - 验证：定向 server 控制接口 3/3、提示词复制浏览器回归与 390/1440 截图、
    类型/行数/i18n 门禁通过；真实外部 Agent 创建与真实 SSH Host 验收仍未执行。

- 2026-12-17 Issue #358 独立会话窗与快捷小窗热键状态机（Refs #358）：
  - Popout 路由区分缺失/非法 Host 与会话标识；主入口初始化、懒加载与
    Transcript 渲染异常不再留下空白窗口，改为带重新加载/关闭入口的错误面。
    Host 已删除或停用时显示明确空态，会话打开仍沿用有界重试/超时状态。
  - 快捷小窗推荐预设与录制现在先更新草稿并标记“待应用”，显式应用后才
    注册；原生 IPC 统一 3 秒上限，热键返回
    `registered/conflict/unavailable/disabled` 稳定状态，冲突保留旧绑定并
    提供恢复默认入口。
  - 记录最近一次后台唤出失败并在诊断/设置中显示；成功唤出后清除。窗口
    配置新增原子文件读写与持久化回归测试。
  - 验证边界：自动化路由、SSR、热键状态与 Rust 配置测试不等于安装版桌面
    验收；真实 `Ctrl+Shift+Space` 唤出、右键独立窗口与重启后保留设置仍待
    Windows 安装态复核。

- 2026-12-16 Issue #353 原生系统通知与安全点击路由（Refs #353）：
  - 桌面端接入固定版本 `tauri-plugin-notification`，在现有 30 秒 attention
    去重之后增加 opt-in 审批/失败/完成 Toast；设置独立于托盘提醒，并在
    Rust 应用配置目录持久化，支持测试通知与能力/最近投递错误展示。
  - Toast 只携带固定 schema 的 `hostId/sessionId/requestId|turnId` 导航意图；
    点击后重新读取 Host/待处理请求/会话，失效目标回退审批收件箱，不直接
    审批、重试、发送或执行任何 Provider 写操作。
  - 浏览器/PWA 在页面存活时使用 `Notification` API，并按相同的身份键更新
    应用内徽标；拒绝权限或不支持时稳定降级，不实现后台 Push。
  - 新增 Rust delivery/identity 单测与 Web 设置、目标校验、点击路由测试；
    真实 Windows 安装版 Toast/焦点/权限与窄屏截图仍待低频真机验收。

- 2026-12-16 Issue #349 第二轮工作台与会话体验收口（Refs #349）：
  - 空白新对话在 Composer 内直接选择 Provider、模型、推理级别、权限和 AGY
    模式；草稿按账号隔离持久化，Provider/Host 切换会重新计算可用 fallback。
  - Host 增加 Codex/Claude/AGY 级 Provider 开关，探测、刷新、能力矩阵、
    Quick Window 与会话创建共享同一 allowlist；成功探测优先于陈旧
    `cli-missing`，Host 采样时间移入稳定 footer。
  - `idle/error` AGY 会话不再显示实时 Swarm 运行/等待；编排面板降为紧凑
    lifecycle 摘要、固定任务状态列和成员表格，并标注历史快照。
  - Transcript 跨窗口保留对话正文，媒体改为紧凑横向预览条；footer 固定
    展示相对+绝对时间与模型，用户/Agent 消息增加稳定角色层级。
  - 外部占用使用可过期 ownership 证据；打开会话有明确超时/失败/重试/
    取消状态；运行中来源可创建带来源链接的 context fork。
  - 刷新 Host 时旧 CLI 错误不再覆盖新探测；legacy AGY `auth/` token 路径
    保持读写兼容。顶部会话选择会展开并滚动左侧 rail 到对应节点。
  - 验证：`npm test` 348 文件全绿，`typecheck`、`check:lines`、
    `check:i18n` 与 `build` 通过；真实 Tencent SSH 与桌面窄屏真机复核仍按
    验收清单执行。

- 2026-12-16 Issue #349 会话生命周期与外部占用收敛（Refs #349，需求 5/6/11）：
  - 打开会话改为有界状态机：连接、加载 transcript、恢复、重试、就绪、
    超时、失败；初始打开超时或失败会停止本次 SSE 重试并清空 Spinner，
    提供稳定的重试/取消入口。主窗、分屏与弹出窗共享同一状态。
  - 外部跟随 footer 改为“分支到新对话”，明确仅复制用户/助手文本，并显示
    Provider + 已知模型；分支创建后保留来源 identity。fork API 新增
    `auto|native|context` 选择：运行中的来源只能创建上下文分支，原生分支
    继续以 `409 conflict` 阻塞。
  - 外部占用改为 `observedAt`/`expiresAt` 有界证据；canonical idle/error
    清除 `externalBusy`/`liveOwner`，陈旧 Paseo/AGY transcript 证据自然过期。
    删除 `thread/loaded/list` 产生的伪 ownership，多个只读窗口不再制造占用。
  - 新增 lifecycle/ownership/fork 契约测试，并更新既有 stale-owner 回归。
  - 验证：`npm test` 344 文件 1824/1824；`typecheck`、`check:lines`、
    `check:i18n`、`build` 通过。

- 2026-12-16 `v0.1.69` 发布与验收基线（Refs #29）：
  - Tag commit `4e0adb4`；release workflow `49610336545` 完成 Windows、macOS、Linux
    构建、manifest 与 Draft Release 上传，candidate dry-run `49607464251` 通过。
  - 六个发布产物的尺寸与 SHA-256 均与 `release-manifest.json` /
    `SHA256SUMS.txt` 一致；全部为 `unsigned`。
  - 发布树完整回归 1799/1799，Rust 94 passed / 1 ignored；Windows MSI 隔离
    payload、Gateway health、优雅退出、端口释放与临时目录清理通过。
  - 注册式安装/升级/卸载、托盘与 Quick Compose 真机验收仍待用户结果，不将隔离
    验收或 CI 绿灯等同于真机验收。

- 2026-12-16 `v0.1.70` 发布候选（Refs #29 / #328 / #329）：
  - 合入 #325 入口分包、#327 项目定义恢复、#330 Worktree branch/dirty 展示。
  - #328 完成小字、Agent 徽标、不可用 CLI 汇总、Host telemetry 稳定化、桌面会话
    双行层级与项目排期工作台重排；1440/640/390 明暗主题截图复核通过。
  - #329 增加 SSH PATH 扩展、登录 Shell 兜底、刷新时缓存失效及 CLI 不可执行诊断；
    真实 Tencent Host 复测仍待用户安装 0.1.70 后确认。
  - 发布树完整回归 1811/1811，Rust 94 passed / 1 ignored；release PR CI
    `49669885814` 与 tagged workflow `49671239690` 通过。
  - Windows MSI 隔离 payload、Gateway health `0.1.70`、优雅退出、端口释放与
    临时目录清理通过；六个产物与 `release-manifest.json` / `SHA256SUMS.txt`
    一致，全部为 `unsigned`，Draft Release 等待人工发布核对。

- 2026-12-04 WP11 SecretBundle 与配置同步全量收口（Issue #57，Refs #12；含前置 #54/#55/#56）：
  - **Wave 1 后端与桌面加密基座（#54 / #55 / #56）**：冻结 ADR 0024 契约并落地 `ProfileV1` 独立实体与四级白名单（`profiles` / `profile_host_bindings`、`409 profile_revision_conflict`）、零知识 `SecretBundle v1` 服务端密文库与 grant/防重放/脱敏审计门禁（`/api/secret-bundles*`），以及 Rust Tauri loopback-only 加密与 OS 原生确认 IPC（`secret_bundle_seal_upload` / `secret_bundle_fetch_unseal`，与 Node 跨语言 Golden Test Vector 逐字节一致）。
  - **Wave 2 前端 API、受控 IPC 与 Sovrel UI v2（#57）**：
    - 新增 `web/src/lib/api/types/profiles.ts` 与懒加载 `web/src/lib/api/profiles.ts`（覆盖 `/api/profiles*` CRUD/绑定与 `/api/secret-bundles*` Owner 只读元信息，强类型解析 `409 profile_revision_conflict`）；扩展 `web/src/lib/desktop.ts` 的 `desktopBridge.secretBundle.{isSupported,sealUpload,fetchUnseal}`（非原生壳或非 `http://127.0.0.1:8060` loopback 稳定返回结构化 `unsupported`，绝不抛未捕获异常）。
    - 在懒加载 ③ `NodesRemoteView.tsx` 挂入 `NodesProfilesSection.tsx` 与 `NodesSecretBundlesSection.tsx`（辅以纯模型 `web/src/lib/wp11ProfilesModel.ts` 与纯主题变量样式 `web/src/styles/components/34-wp11-sync.css`）：提供独立 `profile:v1:<uuid>` 管理、四级字段边界提示、显式 Host 绑定/解绑与 ADR 0009 `unresolved` 路径提示、未知字段 `unknown` 诊断、`409` 版本冲突逐字段对比与显式选择（严禁静默 LWW）；提供 Owner 只读加密包元信息列表、安全与撤销边界显式声明、受控 loopback 封包/Rekey/仅键名校验解封入口（默认 `keysOnly=true`，提交/取消/卸载即清空敏感输入）与脱敏 `device_audit` 事件视图。
    - 补齐 `zh-CN`/`en-US` 双语懒加载词库（`wp11Sync`），新增 `web/test/wp11-profiles-ui.test.ts` 并同步更新 `web/test/api-modules.test.ts`、`docs/API.md`、`docs/development-plan.md` 与 `docs/progress.md`。

- 2026-12-04 Wave C AGY Swarm 可视化与 `TranscriptItem.tsx` 拆分（Issue #43，Refs #35）：
  - **API 客户端与纯视图模型**：在 `web/src/lib/api/` 补齐 `AgySwarm*` DTO、`SessionSummary.swarmSummary` 与 `api.getAgySwarm(hostId, conversationId, opts?)`；新增纯视图模型 `web/src/lib/agySwarmModel.ts`（<=450 行）处理 `swarm_update` SSE 增量合并、`swarm_wait` 静默期判定、消息板 `@mention`/`[done]`/`[stall]`/`#seq` 词法高亮与筛选、以及 5 类 Swarm/Subagent 工具调用摘要提取。
  - **懒加载 Swarm Inspector 与状态条**：新增 `web/src/components/swarm/{AgySwarmPanel,SwarmStatusBanner,SwarmToolSummary}.tsx` 与纯主题变量样式 `web/src/styles/components/15-agy-swarm.css`（零 `#hex`/`rgb()`/`hsl()` 字面量）；四合一右侧 `编排` Inspector（`ConsoleArtifacts.tsx`）对 AGY / Swarm 会话默认懒加载 `AgySwarmPanel` 并支持顶部与 `CodexWorkerPanel` 互切；主对话消费 SSE `swarm_update` 并在 Composer 上方展示 `SwarmStatusBanner`，工作空间 Tab 栏与 Paseo 左栏展示紧凑活跃 Swarm 计数徽章。
  - **超长文件治理**：`web/src/components/TranscriptItem.tsx` 1010→408 行，拆出 `web/src/components/transcript/{FileChangeItem,MediaGallery,ToolUsageItem}.tsx` 并接入 `SwarmToolSummary`，保留全部既有导出无回归。
  - **测试与文档**：新增 `web/test/agy-swarm-ui.test.ts`，同步更新 `web/test/api-modules.test.ts`、`zh-CN`/`en-US` 双语目录与 `docs/{API,UI,progress}.md`。

- 2026-12-04 WP8.9 全量收口与 Wave 1/2 交付（Issue #23 / #24 / #25 / #26 / #27；M3 工程主线收口）：
  - **#23（WP8.9.2，PR #32）**：生产 `HostConnection`/Provider capability publisher 落地，绑定单调递增 Host 配置版本、TTL 与 disconnect fence，继续 fail closed；同步拆分 `server/src/rpc/host-connection.ts`。
  - **#24（WP8.9.3 后端，PR #33）**：有限轮次执行控制器与主 Agent 汇总接口落地（`GET/POST /api/delegation-reviews/:id/controller*`），按依赖 frontier 推进轮次并强制显式 `confirm: true`、预算熔断、取消/断线/未知结果收敛与 `(reviewId, digest)` 幂等回注。
  - **#25（PR #31）**：加固 `ssh-config` 测试端口与 `i18n-audit --strict` 门禁，统一 Windows 安装路径。
  - **#26（PR #30）**：桌面工作台视觉层次、对齐与明暗双主题精细打磨。
  - **#27（WP8.9.3 前端与文档收口）**：
    - 在 `web/src/lib/api/types/delegations.ts` 与 `web/src/lib/api/delegations.ts` 补齐 4 个 controller 端点的强类型调用及 `DelegationReview.controller` 契约对齐。
    - 新建独立模块化子组件 `web/src/views/delegation/RoundControllerSection.tsx` 与纯视图模型 `web/src/views/delegation/roundControllerModel.ts`，最小侵入挂入 `DelegationReviewDialog.tsx`（保持 `DelegationRoundsSection` 只读与 `apply-preflight` 边界不变）。
    - 严守 ADR 0017/0019/0022：非完成终态（`blocked`/`budget_exhausted`/`canceled`/`disconnected`/`outcome_unknown`）绝不渲染为完成态，不提供自动 merge/push/通用 retry；显式提供推进下一轮（`{ confirm: true }`）、取消控制器、生成主 Agent 汇总（`{ reinject: false }`）与独立回注到来源会话（`{ reinject: true }`，含幂等回执）；完整 `en-US`/`zh-CN` 双语与纯主题 CSS 变量。
    - 新增 `web/test/delegation-round-controller-ui.test.ts` 并同步更新 `docs/API.md`、`docs/development-plan.md`、`docs/progress.md`。

- 2026-12-04 工程健康重构（第三波，Issue #22）与 GitHub Issue 牵引工作流：
  - `server/src/providers/acp.ts` 1396→41 行，只保留 barrel；拆入
    `server/src/providers/acp/` 的 9 个模块
    （commands/permissions/projection/registry/session/sessionStore/stdio/types/updates，
    最大 `session.ts` 329 行）。
  - `server/src/routes/sessions.ts` 1289→34 行，只保留 barrel；拆入
    `server/src/routes/sessions/` 的 5 个模块
    （input/list/shared/state/stream，最大 `input.ts` 453 行）。
  - `server/src/delegationRuntime.ts` 1242→96 行，只保留 façade/barrel；拆入
    `server/src/delegation/runtime/` 的 10 个模块
    （adapter/admission/cancellation/capabilities/events/hostExecutor/lifecycle/
    reconcile/results/store，最大 `capabilities.ts` 230 行）。
  - 同步落地 GitHub Issue 牵引开发工作流（`.github/ISSUE_TEMPLATE/*`、
    `.github/PULL_REQUEST_TEMPLATE.md`、`AGENTS.md`、`docs/github-workflow.md`、
    `docs/development-master-prompt.md`）。
  - 无行为/API 变更；回归基线 153 个测试文件 990/990、typecheck、build
    （主 chunk 250.52 kB）通过；未构建安装包、未改版本。
  - 红线跟踪（下一波 >800，15 个，已移除上述 3 个）：
    `server/src/rpc/host-connection.ts`（1155）、
    `web/src/components/Composer.tsx`（1138）、`server/src/delegationWorkerDiff.ts`
    （1102）、`web/src/views/HostDialog.tsx`（1068）、`server/src/sessions.ts`
    （1059）、`server/src/delegationWorkerChecks.ts`（1048）、
    `web/src/components/TranscriptItem.tsx`（1010）、
    `web/src/views/DelegationReviewDialog.tsx`（966）、`server/src/claudeTerminal.ts`
    （962）、`server/src/codexTerminal.ts`（918）、
    `web/src/views/ApprovalInboxDialog.tsx`（882）、`web/src/views/SettingsDrawer.tsx`
    （879）、`server/src/memoryEntryEdit.ts`（872）、`server/src/agents.ts`（838）
    与 `server/src/claude.ts`（817）；`server/test/api.test.ts`（7361）
    为测试夹具，另行评估。

- 2026-12-04 工程健康重构（第二波）：继续拆分剩余超大模块并加固测试端口：
  - `web/src/lib/api/types.ts` 1646→16 行，只保留 barrel；按 API 域拆入
    `web/src/lib/api/types/` 的 14 个类型模块（最大 `memoryIndex.ts` 305 行）。
  - `server/src/userMemoryIndex.ts` 1425→49 行，只保留 barrel；拆入
    `server/src/memory/` 的 6 个模块（apply/history/paths/projection/storage/types）。
  - `server/src/db/delegations.ts` 1190→50 行，只保留 barrel；拆入
    `server/src/db/delegations/` 的 7 个模块
    （plans/runs/runtime/reviews/dispatchIntents/queueStatus/capacity）。
  - `server/test/ephemeral-port.ts` 新增 1..65535 端口校验与最多 5 次重试；
    14 个 HTTP fixture suite 改为使用已验证端口，`session-relations`
    连续 5 次 30/30。测试夹具加固不涉及产品行为。
  - 无行为/API 变更；回归基线 153 个测试文件 990/990、typecheck、build
    （主 chunk 250.52 kB）通过；未构建安装包、未改版本。
  - 红线跟踪（下一波 >800，18 个）：`server/src/providers/acp.ts`（1396）、
    `server/src/routes/sessions.ts`（1289）、`server/src/delegationRuntime.ts`
    （1242）、`server/src/rpc/host-connection.ts`（1155）、
    `web/src/components/Composer.tsx`（1138）、`server/src/delegationWorkerDiff.ts`
    （1102）、`web/src/views/HostDialog.tsx`（1068）、`server/src/sessions.ts`
    （1059）、`server/src/delegationWorkerChecks.ts`（1048）、
    `web/src/components/TranscriptItem.tsx`（1010）、
    `web/src/views/DelegationReviewDialog.tsx`（966）、`server/src/claudeTerminal.ts`
    （962）、`server/src/codexTerminal.ts`（918）、
    `web/src/views/ApprovalInboxDialog.tsx`（882）、`web/src/views/SettingsDrawer.tsx`
    （879）、`server/src/memoryEntryEdit.ts`（872）、`server/src/agents.ts`（838）
    与 `server/src/claude.ts`（817）；`server/test/api.test.ts`（7361）
    为测试夹具，另行评估。

- 2026-12-04 工程健康重构：拆分三个超大模块并修复服务页签与 smoke：
  - `server/src/db.ts` 1403→44 行，只保留 barrel；按域拆入
    `server/src/db/` 的 projects/conversations/mediaRefs/users/idempotency/
    hostEvents/turnFailures/turnActivity/loginAttempts/agents/services 模块。
  - `web/src/views/ConsoleView.tsx` 2222→759 行，收敛为 composition root；
    拆出 `views/console/` 的 header/main/artifacts/dialogs host/session actions、
    view model 与 hooks。服务页签回归通过按页签传入不同 `LazyPanel` key
    （`service:${tab.id}`，终端为 `terminal:${tab.id}`）修复，避免 memoized
    lazy chunk 跨页签复用而显示旧内容。
  - `web/src/views/ProjectWorkspaceSettings.tsx` 1959→346 行；拆出
    `views/settings/projects/` sections、forms 与 hooks。
  - 现有 11 个 smoke 脚本适配当前 rail/header/DOM/locale 状态，未新增 smoke；
    `smoke-workspace-tabs`、`smoke-settings-groups`、`smoke-host-dialog`、
    `smoke-delegation-inbox`、`smoke-approval-inbox`、`smoke-tasks-center`、
    `smoke-device-pairing`、`smoke-worker-review-ui` 通过。
  - 回归基线：153 个测试文件 990/990；typecheck、build（主 chunk 250.52 kB）
    与 `cargo test --lib`（50 passed/1 ignored）通过；未构建安装包、未改版本。
  - 红线跟踪：下一波优先 `web/src/lib/api/types.ts`（1646）、
    `server/src/userMemoryIndex.ts`（1425）、`server/src/providers/acp.ts`（1396）、
    `server/src/routes/sessions.ts`（1289）、`server/src/delegationRuntime.ts`（1242）
    与 `server/src/db/delegations.ts`（1190）；`server/test/api.test.ts`（7361）
    为测试夹具，另行评估。

- 2026-12-04 WP8.9.1 受信任 issuer 接线（Issue #21 保持开放）：
  - Gateway 启动生成 boot-scoped `.control` 秘密并以 `0600` 原子落盘；内部 issuer
    路由只接受直接 loopback，严格校验绑定并由 operation 派生会话所有权；限制
    为 2 秒/每窗口 8 次，覆盖 symlink、TOCTOU 与 marker 原子替换边界。Windows
    明确返回 `aclUnverified`，不把未验证 ACL 描述为私有。
  - Tauri `issue_delegation_capability` 仅允许原生主窗口的本地根 surface
    （开发态根 `/` 或 `/index.html`），拒绝 `/svc/*`、query 与远程 origin；原生
    确认展示 Host/Agent/Session/user，Cancel 为默认且取消不发 HTTP；`.control`
    以 no-follow 读取，仅返回文件路径/nonce/TTL，不在错误或日志泄露秘密。
  - UI 新增 native-only `DelegationCapabilityIssuer`，展示 TTL 与 copy；浏览器和
    服务预览隐藏；不产生 dispatch、执行、审批或确认权限。CLI
    `server/src/cli/delegate-task.ts --token-file` 消费一次性 capability，仍只取得
    `preview_only` 计划投影。
  - 测试覆盖 origin 矩阵、cancel-no-HTTP、速率限制、绑定/所有权、symlink/TOCTOU、
    秘密/路径脱敏与 UI 隐藏。回归 153 文件 987/987；typecheck、build（主 chunk
    240.76 kB）与 `cargo test --lib`（50 passed/1 ignored）通过；未构建 MSI/NSIS。
  - #21 仍开放，只承接生产 capability publisher 与有限轮次执行控制器/主 Agent
    汇总；不重做已落地的 issuer 接线。

- 2026-12-04 WP5 工程级收口（Issue #6）：
  - D1 owner surfaces：新增 `devices`/`device_keys`/`device_grants`/`device_audit` 与
    `GET /api/device-pairing/requests`、approve/deny/revoke、`GET /api/devices`；审批
    只接受 requested scope 的显式子集并校验 Host/Provider 归属，事务内写入设备/密钥/
    grant/审计；不创建 session/Cookie/SecretBundle。
  - Rust device identity：DPAPI 保护 32 字节 root seed，HKDF 派生 Ed25519/X25519；
    bundle/fingerprint/transcript 与 Node 逐字节一致；原生 MessageBox 确认、redeem/probe
    IPC 仅允许精确 `http://127.0.0.1:8060`，challenge 缺失时 fail closed。
  - Owner UI：Settings 增加待处理请求、逐项 scope 勾选（仅子集）、deny、设备/grant、
    revoke 与有界审计；确认对话显示指纹与 scope。
  - 前端懒加载 `devices` API 与 settings 目录，主 chunk 240.35 kB，
    `SettingsDrawer` 59.25 kB、`settingsCatalogs` 41.34 kB。
  - 回归 151 文件 975/975；typecheck、`cargo test --lib`（41 passed/1 ignored）与
    build 通过；未构建 MSI/NSIS。真实手机/PWA、HTTPS 隧道、SSH WS Tier-2/UI gate
    转入上方低频真机验收。

- 2026-12-04 WP3/WP4 工程/合同收口（Issue #4/#5）：
  - 新增统一的 capability 矩阵合同测试：Codex/AGY/Claude 的
    discover/read/stream/send/interrupt/approval/fork/slash/mention/terminal
    键集合一致，未声明能力保持 `unknown`，不把缺失 descriptor 推断为支持。
  - 结构化发送按原文到达 Provider：API fixture 断言带缩进、原生 `/` 与 `@file`
    形状的草稿在 `turn/start.input[0].text` 中逐字一致；工作台不做命令重写。
  - CLI `@file` 与工作台 `@session` chip 分离：typed `@` 仍是 Provider 原生语法，
    citation 只来自结构化 chip；`mentionChipView` 与 `mentionSendError` 合同测试
    固定该边界。
  - WP3.4/3.5/3.6 与 WP4.1/4.2/4.2e/4.3/4.6 全部按工程/合同级完成；真实 TUI、
    外部模型、Tier-2 `zgca_pro6000` 与安装包验收转入上方低频清单，不阻塞推进。
  - 回归 150 文件 959/959；typecheck、build（主 chunk 277.29 kB，
    `SessionRelationSection` 懒加载 12.68 kB）通过；未构建 MSI/NSIS。

- 2026-12-04 WP8 收口（Issue #9）与 WP8.9 残项：
  - WP8.1b CLI plan entry：新增 `delegationCapability.ts`、
    `delegationPlanCreation.ts`、`/internal/v1/delegation-plans` 与
    `cli/delegate-task.ts`。一次性 capability 文件 `0600`、文件名绑定 boot
    nonce、TTL 60 秒、仅直接 loopback + bearer，禁止请求体携带
    source/command/cwd/env/executor/dispatch/acceptance/worktree 权限；成功仅
    201 `preview_only` 计划投影。issuer helper 尚未接入受信任主会话调用者。
  - WP8.2 durable summary return：`delegation_runtime_runs.summary_return_json`
    以 CAS `prepared → sending → accepted | outcome_unknown | blocked` 记录
    Worker 摘要回注，固定 `clientMessageId`，不重发；supervisor 收缩为
    runtime 驱动（1512 → 589 行）。
  - WP8.3d trust hardening：移除虚构的 `codex/native/capabilities` 原生方法；
    adapter 只发布实际观察到的 inventory，evidence 绑定 Host 配置版本、
    TTL 与 disconnect fence，fixture evidence 拒绝进入生产启动；生产
    capability publisher 仍未接线，runtime 保持 fail closed。
  - WP8.6c 只读轮次投影：`delegationReviewRounds.ts` + `GET` 审查响应
    `roundProjection`，UI `DelegationRoundsSection` 展示 1–3 轮 frontier、
    依赖/阻塞原因、Worker 摘要证据；无控制器、无自动轮次执行、无主 Agent
    汇总。
  - 残项转入 WP8.9：生产 capability publisher、受信任主会话 issuer 调用者、
    有限轮次执行控制器与主 Agent 汇总。ADR 0017/0019 边界保持不变。
  - 回归 150 文件 957/957；typecheck、build（主 chunk 277.29 kB）通过；
    未构建 MSI/NSIS。

- 2026-12-04 WP2 关闭（Issue #3）与 WP9 收口（Issue #10）：
  - WP2.6 新增只读 `GET /api/sessions/relations?identityKey=...`：只读 SQLite
    当前用户关系邻域，复用 Hub availability evidence，不打开 Host、不做 Provider
    RPC；离线 Host 不阻塞关系读取。归档仍是 Hub 元数据，不向 CLI 发送或伪造
    archive 命令；父子/委派来源解析区分 `bound | unbound | invalid`，畸形或已失去
    归属的链接不冒充活动会话。
  - 会话索引新增有界 `delegationCount`（单次分组读取上限 1000）；任务投影为
    每条委派附带来源会话与归档状态，不复制归档链接。UI 将 CodexWorkerPanel
    拆入 `web/src/components/worker/*`，新增懒加载 `SessionRelationSection`
    （12.68 kB），Rail 显示委派徽标；来源已归档/离线/不可达时禁用导航并给出原因。
  - WP9 cleanup 改为原子 claim（`pending → completed | failed`，带 `claimId`），
    只允许 terminal Worker；draft/confirmed 审查阻止清理，`candidate_created`
    可清理；审查确认在清理 claim 后拒绝；候选分支 ref 与审查 receipt 在清理后
    保留。SSH 候选分支明确 `platform_unsupported`，不创建本地假 ref。
  - ADR 0019 边界保持：人工审查 → 快照确认 → `aiaw/candidate-*` 分支 →
    显式放弃/清理；不自动 merge/apply/push，不推进 source checkout。
  - 回归 148 文件 937/937；typecheck、build（主 chunk 277.22 kB）通过；未构建
    MSI/NSIS。Linux + Windows CI 由本次提交的 GitHub Actions 复核。

- 2026-12-04 WP6 关闭（Issue #7）：
  - WP6.3 负向回归：`offline`、`stopped`、`outcome_unknown` 行不产生 retry/cancel
    动作，也不触发 Provider RPC；`GET /api/tasks` 的只读投影不再持久化 queue
    过期/裁剪，不改 `delegation_runtime_runs`，读取前后原始行快照一致；Task Center
    只在后端 `allowedActions` 且任务为 reachable running delegation 时显示 Stop。
  - WP6.4：DelegationReviewDialog 新增只读“应用预检”面板，读取既有
    `GET /api/delegations/:id/apply-preflight`，展示 state、逐项 checks、
    `requiresHumanConfirmation` 与 `executionAuthority: none`。没有 apply/merge
    按钮、写路由或暗示执行的控件；ADR 0019 边界保持不变。
  - ADR 0022 Option A 保持：无通用 retry，失败/停止/未知任务保持不可变历史。
  - 回归 146 文件 919/919；typecheck、build 与 delegation review smoke 通过；
    Linux + Windows CI 由本次提交的 GitHub Actions 复核。

- 2026-12-03 WP5.2d D0 持久配对 intent/request（ADR 0016）：
  - 服务端新增持久化 `pairing_intents`/`pairing_requests`；10 分钟单次 intent 仅存
    code hash 并常数时间比较，redeem 校验 Ed25519/canonical transcript 后只产生
    `pending_owner_confirmation`，不建立 session/Cookie、设备、密钥、grant 或
    SecretBundle。POST 要求显式 `requestedScope`，GET 不返回明文 code；D1
    approve/deny/revoke 与 Rust device identity/IPC 仍未实现。
  - Settings 提供 Host/Provider 显式 checkbox，空 scope 阻止提交且无全局/all；
    code 仅在创建响应出现一次，重新加载只显示 pending；覆盖稳定错误码、
    390px 布局、Escape 关闭与焦点保持。
  - 回归 145 文件 908/908；typecheck、build（主 chunk 441.49 kB，
    TasksDialog 14.54 kB）与 `npm run smoke:device-pairing` 通过。

- 2026-12-03 ADR 0022 Option A 接受，WP6.3f 关闭：
  - 任务中心不提供通用 retry；失败、停止和 `outcome_unknown` 行保持不可变历史，
    用户通过原会话发送新消息或显式新建委派。
  - Option B 未获授权；任何 Provider 专用重试都必须先有幂等或新执行契约、
    新 execution id/runtime、owner fence 与 append-only 审计。Option C（重放同一
    RPC/turn/命令/审批）继续拒绝。
  - WP6.3 父项仍开放，剩余证据为 `offline`/`outcome_unknown` 不产生 retry 或
    Provider 调用的负向回归，以及 API/UI 只列已实现 `allowedActions` 的验收。

- 2026-12-03 Tier-2 `zgca_pro6000` 接入手册（真实主机未执行）：
  - 新增 `docs/tier2-zgca-pro6000-setup.md`：专用非 root 账号、每轮唯一
    `runId`/远端根/分支/`CODEX_HOME`/SSH key/known_hosts 与临时 app-server 的
    隔离检查表；WSL 继续作为 Tier-1 确定性回归环境。
  - 新增 `scripts/verify-tier2-profile.ps1`，只做本机只读 profile 边界/Git 忽略检查
    并调用官方 dry-run，不启动 ssh、不创建用户、不写远端文件。

- 2026-12-03 WP4.2e-12 local-only `localRoot` 元数据（仅单元测试）：
  - `PathMapping.localRoot` 只对 `local` Host 的 verified 映射持久化 adapter 报告的
    canonical `hostRoot`；SSH/WS/Agent 固定为 `null`，浏览器提交的值不参与写入。
  - `hostRoot` 仍是会话、fork、exec、PTY 与媒体的唯一授权根；删除 Workspace 或
    Host 身份变化时清除映射。

- 2026-12-03 WP6.3e 排队消息意图真源：
  - 新增有界 `queued_message_intents`，只在 Provider 明确确认 queue 写入后记录；
    steer 与全部失败不写。状态仅 queued/delivered/outcome_unknown，按用户保留
    7 天/1000 条，不存 prompt、附件、路径或凭据。
  - `turn/started` 将同一 Host/thread 且不晚于该开始的意图标为 delivered；这是
    启发式而非 turn 成功证据。`GET /api/tasks` 只列 queued/outcome_unknown，
    `allowedActions` 为空。

- 2026-12-03 Windows 0.1.50 T1 桌面运行态验收（非安装包验收）：
  - 临时隔离 Gateway health HTTP 200；真实 Tauri Window/WebView2、托盘图标与
    快捷键注册、托盘 Quit、进程退出、端口释放和临时目录清理通过。
  - 生产 profile 哈希不变，8060 与已安装 0.1.30 exe 未触碰。
  - 已知夹具限制：临时配置 `visible:false` 未生效，窗口可见约 2.5 秒；不得声称
    隐藏窗口验收通过。

## 历史归档

- 2026-12 较早原始记录：[docs/archive/progress-2026-12.md](archive/progress-2026-12.md)
- 2026-11 全部记录：[docs/archive/progress-2026-11.md](archive/progress-2026-11.md)
