# 开发进度归档 · 2026-12

> 本文件保存从 `docs/progress.md` 迁出的 2026-12 原始记录，除 ADR 文件名修正外内容未改写。

## 2026-12-01 其余变更

- 2026-12-01 Windows `0.1.14` 可试用候选（MSI 通过 14/14 隔离验收；未注册安装或启动 App）：
  版本从 `0.1.13` 升至 `0.1.14`，同步 `package.json`、`package-lock.json` 两处、
  `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 自有包块与 `src-tauri/tauri.conf.json`。
  使用独立 `CARGO_TARGET_DIR=artifacts/windows-0.1.14-20261201/.cargo-target`
  完成 `npm run tauri:build`；MSI `AI Agent Workspace_0.1.14_x64_en-US.msi`
  106,699,799 B（SHA-256
  `8c4b31749490094a3d65551dfa125213ccb9ce3a68eebe0ba260c20f28a43c72`），
  NSIS `AI Agent Workspace_0.1.14_x64-setup.exe` 51,277,365 B
  （`77a309384c6f32a917f8dd30763bf45c7e52aaa8a5569331a27ce66c6b986eb5`）；
  `SHA256SUMS` 与独立 `Get-FileHash`/`certutil` 一致，两包均为 `NotSigned`。
  MSI acceptance `accepted=true`：14 个 gate 全通过，包含包哈希、payload、exe 版本、
  health `version=0.1.14`、首次设置页、Gateway 优雅退出、端口释放和临时目录删除；
  使用隔离端口 `23994` 与临时 `CODEX_HUB_DATA`。现有 App PID 7620 和既有 8060
  Gateway 未触碰，未注册式安装、未启动 Tauri App；NSIS 未运行，因此本候选不等于正式
  Release，也未覆盖安装/升级/卸载及托盘、快捷键和桌面 WebView 运行态。
  构建日志、两个安装包与 `SHA256SUMS` 位于
  `artifacts/windows-0.1.14-20261201/`（本地忽略目录）；验收 JSON 只在终端返回，
  未保存为文件。
  只读使用性审阅指出，首次创建管理员后仍需手工添加本机 Host，且 Codex CLI 存在/登录
  尚无安装后就绪引导；下一步优先完成开发计划中的 WP1.5b。
- 2026-12-01 WP6.2b 显式 turn 活动与托盘完成/运行计数（commit `12b332c` 已推送；未安装/启动 App）：
  `turn_activity` 只由 `HostConnection` 收到的显式 `turn/started`、`turn/completed`
  通知写入；重复 start 不会覆盖终态，成功完成只认 `status=completed`，失败/中断/取消
  不会计为完成。Host transport 关闭和 Gateway 启动时，未终结 turn 一律收敛为
  `outcome_unknown`，不重放。新增只读 `GET /api/sessions/activity`：`running` 列表
  bounded，`runningCount` 由 DB `COUNT(*)` 精确返回；`completions` 只含显式成功
  完成，不读会话索引、不探活、不执行 Provider。每 Host 500 条历史清理只淘汰
  `status <> 'running'` 的终态行，running 行不会被清理；定向测试插入 505 个
  running 后断言 DB count 505、列表上限 500。断线或 Gateway 重启把 running 收敛
  为 `outcome_unknown` 后也执行同一上限清理；定向测试覆盖 505 running → unknown
  后终态保留 500，其他 Host 的 running 不被误删。
  Windows 托盘新增 `Activity` 菜单项、精确运行数 tooltip、成功完成去重提醒。菜单
  先写 Rust `activity_open_pending` 再发 `open-activity` 事件；ConsoleView 先订阅，
  订阅完成后通过 `consume_activity_open` 消费 pending（事件回调走同一命令），因此
  启动前点击不丢、重复请求不会叠加导航。pending 消费由模块级 owner broker 串行：
  若消费跨越卸载完成，请求转交给当前活动 owner，或在无活动 owner 时保留给下一次
  订阅，旧 view 不会 drain pending。托盘 running 计数内部/JSON/tooltip 使用精确
  `u64`，不再与审批/失败/完成共享 999 上限。随后打开现有 `ApprovalInboxDialog`；
  新 “Turn activity” 区段消费 `api.sessionActivity()`，展示 running 与最近 successful
  completions，并复用 `onOpenSession` 打开对应 Host/thread。审批徽标仍只计审批与
  失败，静音语义不变。Activity 行与其 Provider 数据保持只读；Open 复用常规
  `selectSession`，对 indexed session 会 PATCH 常规已读水位，因此不是零写动作。
  验证：最终全量 `npm test` 421/421（初轮 415/415）；第二轮定向 `turn-events` + `services`
  7/7（含 505 running 与 pending 单次消费）、`npm run typecheck`、API fixture
  （精确 `runningCount`、
  started → running、completed → completions、缺失 Host 404）、
  `npm run smoke:approval-inbox`（1440px/390px，真实活动区 1 running、1 completed、
  2 个 Open 导航）、`cargo check --lib`、`git diff --check` 通过。本轮 P2 复核另跑
  `turn-events` 2/2、`activity-open` 5/5（含跨卸载消费转交与无 owner 暂存）、
  `approval-inbox` 12/12、Rust lib 12/12（manifest 注入副本）、`npm run typecheck`、
  `npm run smoke:approval-inbox`（1440px/390px）、`cargo check --lib` 与
  attention.rs 定向 rustfmt 通过。本机 `cargo test --lib` 的
  `0xc0000139 STATUS_ENTRYPOINT_NOT_FOUND`
  已定位为**测试目标缺少 Common Controls v6 manifest**：系统按默认清单加载
  `comctl32.dll` v5.82 时，不导出测试 exe 导入的 `TaskDialogIndirect`，因此加载器
  在进入测试前终止；这不是源码断言失败。对测试 exe 副本注入 v6 manifest 后
  Rust lib 测试 12/12 通过。永久修复候选是让 test target 也嵌入同一清单
  （`build.rs` 的 `rustc-link-arg-tests` 或测试包装器注入），本轮只记录、未实施。
  边界：未做真实 Tauri 托盘闪烁/焦点和点击菜单运行态验收，未覆盖 AGY、Claude 或
  未通过 HostConnection 观察到的外部会话；WP6.2 主项仍进行中。
- 2026-12-01 WP2.4a 第三轮 Rail/Composer/Inspector 视觉收敛：Rail 恢复未选标题 400、
  选中标题 500 的层级，增加当前可见会话数，并压紧桌面 rail 顶部、筛选、项目行和会话
  两行节奏；Composer 桌面输入高度 38px、手机保持 40px/16px，禁用发送按钮改为描边低强调，
  菜单限制在视口内并支持 Escape；移动抽屉与 Inspector 增加宽度约束、滚动隔离、安全区，
  触控关闭按钮至少 44px。无 API、会话状态或 Provider 行为变化。验证：
  `npm run typecheck`、`npm run build`、`npm run smoke:providers`（1440px/390px/820px touch）、
  `npm test` 421/421、`git diff --check`；截图在忽略目录
  `artifacts/ui-snapshots-20261201-next/`，不入库。未验证物理触控或安装后的 Windows App。
- 2026-12-01 WP6.2b 补充回归：最终工作区全量 `npm test` 为 421/421；在提交前完成
  `npm run build` 与最新 UI 下 `npm run smoke:providers`（1440px、390px、820px touch）。
- 2026-12-01 Windows `0.1.13` 可试用候选（未签名、未注册安装、未启动 App；未 git add/commit/push）：
  版本从 `0.1.12` 升至稳定 `0.1.13`，同步 `package.json`、`package-lock.json` 两处、
  `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock` 自有包块与 `src-tauri/tauri.conf.json`；
  `beforeBuildCommand` 的版本一致性断言通过并生成 `gateway/version.json`。基线保留：
  `npm test` 414/414、`npm run typecheck`、`git diff --check` 通过。
  `CARGO_TARGET_DIR=artifacts/windows-0.1.13-20261201/.cargo-target` 构建：
  MSI 103,567,958 B（SHA-256 `22bd5f25…56e9`），NSIS 50,219,388 B
  （`c7df8a65…f149`），均 `NotSigned`；两包复制到交付目录并写入 `SHA256SUMS`。
  隔离 MSI 验收 `accepted=true`：脚本当前 14 个 gate 全 true，含新增的第 13 个
  `gatewayVersionMatchesPackage`，health `version=0.1.13`；隔离端口 19940，
  setup required、静态资源 2/2、浏览器 UI 成功；Gateway 经 stdin 优雅退出、
  端口释放、临时目录删除；既有 PID 7620 App 与 8060 Gateway 未触碰，未启动 App。
  日志：`artifacts/windows-0.1.13-20261201/tauri-build.log`、
  `acceptance-0.1.13.json.log`。
- 2026-12-01 WP4.3b Settings 环境汇总切片（未提交、未启动/安装 App/Gateway）：
  Settings > Hosts 增加 `online/total · need attention` 汇总、每台 Host 的遥测状态与
  `CPU/Memory/Disk` 百分比、采样时间、错误分类、`Probe` 与 `Refresh resources`。
  资源读取改为显式触发：打开 Settings 不再自动调用 `/api/hosts/:id/telemetry`，
  未采样行显示 `Resources not sampled`；刷新按最多 2 并发采样，跳过
  disabled/offline/auth-required Host。新增纯函数 `effectiveTelemetryStatus`，
  超过 `expiresAt` 的 `fresh` 投影为 `stale`，过期缓存不再显示为 Fresh。Probe 复用
  `POST /api/hosts/:id/probe` 并在设置内合并状态；启用 Host 后采样其资源。
  验证：`web/test/environments-summary.test.ts` 8/8（汇总、null-safe 指标、probe
  摘要、错误截断、采样目标、分批、过期投影）、`npx tsc -p web/tsconfig.json --noEmit`、
  `npm run build:web`、`npm run smoke:host-dialog`（Edge 1440px/390px；新增断言：
  打开 Settings 期间 0 个 telemetry 请求，显式 Refresh 产生 telemetry 响应，
  启用 Host 后出现 Probe）。未改版本号、无 schema 变更，未触碰
  `target-quick-compose-check/`。
- 2026-12-01 Gateway `health.version` 来源修复（未构建、未安装、未启动 App/Gateway）：
  新增 `server/src/productVersion.ts`，health 版本按 `CODEX_HUB_VERSION` → 打包
  `version.json` → 仓库 `package.json` 解析，规范化后仅接受 1-64 字符版本形字符串，
  失败返回 `unknown`，不再硬编码 `0.1.5`。`scripts/prepare-tauri-gateway.mjs` 在
  `beforeBuildCommand` 中先用同一版本语法校验并断言 `package.json` 与
  `src-tauri/tauri.conf.json` 版本一致（不一致或非法时直接终止打包），再把该版本
  写入 Gateway 资源根目录 `version.json`；隔离验收新增第 13 个 gate
  `gatewayVersionMatchesPackage`，
  要求 health `version` 等于 MSI 文件名版本。0.1.12 产物构建于修复前，health 仍为
  `0.1.5`，该 gate 会在旧产物上失败，需下一次构建重新验收。验证：
  `server/test/product-version.test.ts` 4/4、`scripts/prepare-tauri-gateway.test.mjs`
  5/5（含与服务端版本语法一致性）、`scripts/windows-install-acceptance.test.mjs` 9/9、
  `npm run build:server`、`npm run typecheck`、`node --check` 和
  `git diff --check` 通过。未触碰 `server/test/api.test.ts`、`unit.test.ts`、
  WP2.6 会话生命周期文件、版本号、`target-quick-compose-check/`。
- 2026-12-01 WP2.6a 归档溯源与子会话可识别（未提交、未启动/安装 App/Gateway）：
  `server/src/db.ts` 新增有界 `listConversationArchiveAncestors`；会话索引与
  PATCH `/api/sessions/state` 新增只读 `archivedBy`（用户隔离、最多 20 条、稳定
  插入顺序）与 `archivedByUnresolved`：畸形归档链接不进入 `archivedBy` 但标记
  unresolved，客户端不得把空列表当作“自身归档”。`server/src/contracts.ts` 新增
  严格 `parseConversationIdentityKey`。侧栏对 ready fork 显示来源徽标；由祖先
  归档进入归档视图的会话改用“与祖先一起归档”的控件/文案；取消归档始终以服务端
  真实结果为准，若仍被级联则解释需恢复哪个层级。归档仍是 Hub 元数据，Host 离线
  时确定性更新，不调用或伪造原生 CLI archive。委派任务没有父会话来源字段且真实
  运行时属于 WP8，`pending-settle` 未在本切片伪造。
  本轮修复 P2 级联根因：`inheritConversationArchive` 原先把“派生归档”的祖先也当作
  链接来源。现场为“A 归档 → B 派生归档 → 从 B fork C”时会写入 B→C；恢复 A 后 B
  解除归档而 C 仍被 B 的陈旧链接扣住，`archivedBy` 也错误指向未归档的 B。现在只有
  自身 `conversation_state.archived=1` 的祖先可以建立链接，直接归档根 A→C 保留。
  回归断言：C 的 `archivedBy` 仅含 A（不含 B），恢复 A 后 B 与 C 同时回到活动列表
  且 C 的 `archivedBy` 为空。
  验证：`npm run typecheck`、`server/test/unit.test.ts` 21/21、
  `server/test/api.test.ts`、`web/test/session-archive.test.ts` 5/5、
  `npm test` 410/410（含并行切片的用例）、`npm run build:web`、
  `npm run smoke:providers`
  （1440px/390px/820px touch）、`git diff --check`。共享工作区同时存在
  `health.version`/Host 资源 UI 的并行改动，本切片未回退它们。剩余边界：真实
  CLI 多层 fork 图与端到端浏览器视觉尚未验收；父会话到委派子任务的归档级联待
  WP8 提供真实来源链与执行器。
- 2026-12-01 Windows `0.1.12` 可用候选交付（来自 `main` HEAD `c758f39`，含 WP2.3a 项目内
  新建任务与失败关闭修复）：package/package-lock、`src-tauri/Cargo.toml`/自有
  `Cargo.lock` package 块与 `src-tauri/tauri.conf.json` 同步到 `0.1.12`；使用交付目录内
  绝对 `CARGO_TARGET_DIR=artifacts/windows-0.1.12-20261201/.cargo-target` 完成
  `npm run tauri:build`（日志 `build.log`）。产物：
  `artifacts/windows-0.1.12-20261201/AI Agent Workspace_0.1.12_x64_en-US.msi` 99,168,855 B
  （SHA-256 `414cce38227c254191e045dae38294fe9c74948ddfbc2aa0f3e63b449b4bcbd1`）与
  `AI Agent Workspace_0.1.12_x64-setup.exe` 48,719,328 B
  （SHA-256 `e78b7d87def336a48c0f79b833cfc94fbab6cd7cc692d3d64f4b39ed6df405ea`），
  两个包均为 `NotSigned`，`SHA256SUMS.txt` 已生成并与文件一致。
  隔离验收以显式 `--expected-sha256` 通过 12/12 gate（`accepted=true`）：payload 完整、
  exe ProductVersion/FileVersion 均为 `0.1.12`、health 200、product 正确、
  setup required、静态资源与 Edge 首启页通过、stdin 优雅退出、端口释放、临时目录删除；
  隔离端口 19508。用户 App PID 7620 与既有 8060 Gateway 未触碰，验收子进程无残留。
  `/api/health.version` 仍固定为旧常量 `0.1.5`，只记录不作为构建身份。这是未签名开发
  候选，不是正式 Release：尚未注册式安装、卸载/升级、NSIS 运行与真实 Tauri
  窗口/托盘/快捷键验收。未安装到用户目录、未执行 taskkill、未触碰
  `target-quick-compose-check/`；artifacts 仍在 `.gitignore` 覆盖范围内，不纳入 Git。
- 2026-12-01 WP2.3a 项目内新建任务与 Host 范围下沉：Rail 项目头新增项目内 New task 按钮，
  通过 `onNewSession(logicalProjectId)` 把项目上下文传给 `NewSessionDialog`。新增
  `web/src/lib/newSessionScope.ts` 与 `web/test/new-session-scope.test.ts`，按逻辑项目收窄
  Host/Workspace。审阅发现的 P1 已改为 fail closed：失效 `initialProjectId` 返回空范围并
  显示项目不可用；项目上下文移除 "Provider default location"，多个 Workspace 必须显式选择；
  `projectLaunchGate` 拦截未选、非本项目、跨 Host 的 Workspace，Create 禁用并在
  `create()` 内二次守门；全局新建行为不变。没有会话但有 Workspace 的逻辑项目可从 Settings
  的 Logical projects 列表用 `New task in <项目>` 进入（`ProjectWorkspaceSettings` 可选
  回调，`SettingsDrawer` 透传），未改 API。剩余缺口：Rail 仍由会话派生，零会话项目在侧栏
  不显示；native project 入口、Rail Host filter 传入对话框、快照与实时 Workspace 的并集
  语义未做；真实项目按钮的组件级/E2E 覆盖缺失；`rail-badge-layout.test.ts` 仍渲染旧的
  `host-switch` 结构。验证：`npm run typecheck`、`npm test` 387/387、`npm run build`、
  `npm run smoke:quick-compose`（1440px/390px，隔离端口）、`git diff --check`。未启动或
  安装 App，未触碰既有 Gateway 与 `target-quick-compose-check/`。
- 2026-12-01 Windows `0.1.11` 可用候选交付：`npm run tauri:build` 使用独立 Cargo target 完成，
  MSI `artifacts/windows-0.1.11-20261201/AI Agent Workspace_0.1.11_x64_en-US.msi`
  97,873,490 B，SHA-256 `92ab121ac681f2c25495397cedd21d7a655f9ccae5c019e3b444dbcf842288d3`；
  NSIS `AI Agent Workspace_0.1.11_x64-setup.exe` 48,176,051 B，SHA-256
  `08fa46c63205479b9bc804330024b3a0dc10a4e44b28ab3f21a4fe482ff09463`。两包均未签名。
  修订后的 MSI 隔离验收显式核对预期 SHA、ProductVersion/FileVersion 和 12 个验收 gate；
  Edge 首启页通过，Gateway 优雅退出，端口和临时目录清理通过。用户 App PID 7620、
  8060 Gateway 未触碰。验证：Windows acceptance 12/12 gate、验收脚本 9/9、
  `npm test` 381/381、`npm run typecheck`、`git diff --check`；dry-run 仅为
  `DIAGNOSTIC`，不标记 accepted。`/api/health.version` 仍显示旧常量 `0.1.5`。
  这是可试用的未签名开发候选，不是正式 Release：尚未注册式安装、卸载/升级、
  NSIS 运行、真实 Tauri 窗口/托盘/快捷键验收。此前 0.1.10 的隔离验收记录已由本次
  修订后的 0.1.11 验收取代。详细记录见 `docs/windows-install-acceptance.md`。
- 2026-12-01 Windows 安装隔离验收切片：新增 `scripts/windows-install-acceptance.mjs`、
  `npm run acceptance:windows-install` 与最初 4 个单元测试；当时用无管理员 `msiexec /a`
  对 0.1.10 MSI 做早期脚本验证。脚本后续修复了 PASS/清理门禁并扩为 9 项测试；
  早期运行结果不再作为最终验收依据，当前证据见上方 0.1.11 记录和
  `docs/windows-install-acceptance.md`。
  未提交、未推送、未改 GitHub Issue/Project；未安装到用户目录。
- 2026-12-01 Windows `0.1.10` build-only 交付（未签名、未安装、未启动、未做真实托盘验收）：从当前
  未提交工作区（HEAD `637ee14`，含本轮 WP2.4a Rail/Composer、WP3.3a 本机 Claude binary 与
  WP6.2a 托盘修复；这些改动的验证记录见本文件上一条与 `docs/development-plan.md`，此处不重复）
  将 package/package-lock、Cargo/Cargo.lock 与 Tauri 版本同步到 `0.1.10`，使用交付目录内的隔离
  `CARGO_TARGET_DIR=artifacts/windows-0.1.10-core-ui-tray-20261201/.cargo-target` 完成
  `npm run tauri:build`（日志 `build.log`），未触碰 `src-tauri/target`、既有安装包、App 或 Gateway。
  产物位于 `artifacts/windows-0.1.10-core-ui-tray-20261201/`：
  `AI Agent Workspace_0.1.10_x64_en-US.msi` 96,114,838 B（91.66 MiB）、
  `AI Agent Workspace_0.1.10_x64-setup.exe` 47,496,953 B（45.30 MiB）。SHA-256：
  `5af7f4ac5e505ab2aa97ccf3a06f3ebeb4fca4e4003f2331e808d903f6596bd3`（MSI）、
  `d7989c02df634b7cd4a2646f8c6c420895ccea270bd91658c4d77be4300d913a`（NSIS setup），
  与目录内 `SHA256SUMS.txt` 一致。两个安装包均为 `NotSigned`；本轮未安装、升级、启动或覆盖 App，
  未验证首启、托盘闪烁/菜单/焦点、静音竞态、Rail/Composer 或 Claude binary 的桌面运行态，因此
  这是 compile-only build 交付，不是 Release 或安装验收。既有 App（PID 7620）与 Gateway（8060）
  未触碰；`target-quick-compose-check/` 未纳入构建或交付。构建缓存保留在交付目录
  `.cargo-target/` 下，未纳入 Git。
- 2026-12-01 Windows 体验与托盘逻辑加固：参考 T3 Code 会话分组/渐进披露与 Paseo 低装饰、
  稳定几何的设计原则，完成第二轮 Rail/Composer 收敛。会话行固定保留归档按钮尾槽，hover
  不再挤动元信息；Provider/Host/时间层级更清楚，Composer 间距、工具排、chip 与发送按钮
  在桌面和窄屏更稳定。没有迁移控件或改变 API/会话状态。`npm run smoke:providers` 在
  1440px、390px、820px touch 通过，临时 harness 确认 hover 前后时间元素位置一致。
  同时加固 WP6.2a：审批徽标按本轮可读 Host 更新，失败 Host 的旧审批不再残留计数而其
  历史身份仍参与去重；401/403 清空旧会话提示状态；静音时主动停止托盘闪烁。Rust
  定向测试 8/8，`rustfmt --check` 通过。主线复验：`npm test` 367/367、`npm run typecheck`、
  `npm run build`、`npm run smoke:providers`、`npm run smoke:host-dialog`、
  `npm run smoke:claude-terminal`、`git diff --check` 通过。未安装、启动或覆盖现有 App/Gateway；
  托盘真实闪烁/焦点/菜单仍未运行态验收。WP6.2 未完成，任务完成提醒与运行中计数仍缺失。
- 2026-12-01 WP3.3a 本机 Claude binary 配置隔离验证闭环：补齐 API 集成断言
  `claudeBin` 含控制字符或超过 1024 字符返回 400 `claudeBin is invalid`、空白值不落库、
  前后空白修剪、`PATCH { claudeBin: null }` 清除；同 Host 的 `claude-code` descriptor
  在 `CODEX_HUB_CLAUDE_BIN` 为空时随 Host `claudeBin` 从 `terminal=unsupported` 变为
  `supported`，清除后回退 `unsupported`；SSH Host 即使存储 `claudeBin` 仍为
  `terminal=unsupported`，不被误当作 WP3.3c。同时修正 descriptor 的空白判断：
  `CODEX_HUB_CLAUDE_BIN` 仅含空格时不再报告 `terminal=supported`，与 PTY 启动共用
  trim 语义。`web/test/host-form.test.ts` 增加 local
  往返/trim/清空/非法拒绝与非 local 不泄漏字段断言；`smoke:host-dialog` 断言对话框
  默认 Local 显示 `#claude-bin`、切换 SSH 后隐藏，并编辑 Local fixture 写回
  `/fixture/claude-next`；`smoke:claude-terminal` 在 `CODEX_HUB_CLAUDE_BIN=""` 下验证
  descriptor 翻转后，仍由 Host `claudeBin` 启动隔离合成 PTY。验证：
  `npm run typecheck`、host-form 9/9、`server/test/api.test.ts`、`npm run build`、
  `npm run smoke:host-dialog`（Edge 1440px/390px）与 `npm run smoke:claude-terminal`
  通过；未使用真实 Claude 账号、默认 `HOME`、默认凭据或真实项目，未安装/启动/覆盖现有
  App。剩余：真实用户 Claude 会话验收与 SSH Claude PTY（WP3.3c）；WP3 主项仍未完成。
- 2026-12-01 Windows `0.1.9` build-only delivery（未测试、未安装、未启动）：从当前未提交工作区
  （HEAD `42bba55`，含 WP3.3a 与 WP6.2a 未提交代码）出发，将 package、package-lock、Cargo、
  Cargo.lock 与 Tauri 版本同步到 `0.1.9`，使用独立
  `CARGO_TARGET_DIR=artifacts/windows-0.1.9-wp62a-local-claude-20261201/.cargo-target` 完成
  `npm run tauri:build`，未触碰 `src-tauri/target`、`target-quick-compose-check/` 或 0.1.8 及更早安装包。
  首轮 Rust 编译因 WP6.2a `src-tauri/src/attention.rs` 的 4 个类型/可变性错误失败，原始日志保留为
  `build.log`；随后仅做最小编译修复（审批/失败身份键 `insert` 前 clone、在线 Host id
  `map(str::to_owned)`、`TcpStream` 绑定改 `mut`），未改行为逻辑，第二轮日志为 `build-retry.log`
  并成功产出首版 MSI/NSIS。随后 DeepSeek 修复 Rail `inboxBadge` 白屏 P0，以及 attention 在锁外
  调用 `set_text`、静音状态旧采样竞态；本轮复跑 `npm run typecheck`（首次因 ConsoleView 4 处
  可选 attention 回调报 TS2722，补 `DesktopBridgeReady` 类型收窄后通过；未运行 tests），重新生成
  `web/dist`（入口 bundle 由 `index-DAyaodqU.js` 变为 `index-C6-VB-ul.js`），并使用同一隔离
  `CARGO_TARGET_DIR` 重打包，覆盖交付目录中修复前安装包，日志为 `rebuild-0.1.9-inbox-fix.log`。
  交付文件位于 `artifacts/windows-0.1.9-wp62a-local-claude-20261201/`：
  `AI Agent Workspace_0.1.9_x64_en-US.msi` 95,659,741 B（91.23 MiB）、
  `AI Agent Workspace_0.1.9_x64-setup.exe` 47,373,119 B（45.18 MiB）。
  release EXE FileVersion/ProductVersion 均为 `0.1.9`。SHA-256：
  `84e4ab2ea8e68056f73885bd2eb907096b804cf8b5cd693d098e6eafbf124699`（MSI）、
  `561b37e373d9fab4478dd29aaa3e9d1e4650b87f9728b6477c7a57d3df4411b3`（NSIS setup）。
  两个安装包均未签名；本轮未安装、升级、启动或覆盖 App，未运行 tests 或浏览器 smoke，未验证首启、
  Rail inboxBadge 白屏、托盘注意信号、静音竞态、快捷键、WP3.3a Claude binary 配置或安装/卸载，
  因此这是 compile-only build 交付，不是 Release 或安装验收。独立 Cargo target 构建缓存保留在
  交付目录的 `.cargo-target/` 下，未纳入 Git。版本号、编译修复与类型收窄已提交并推送至
  `b6abe0d`（main）；本次进度文档随后补记此状态。Issue #4/#7 留有 compile-only 进度评论，
  相关 Project 均保持 In Progress。
  安装包仍未签名、未安装或启动，WP 运行验收仍未完成。
- 2026-12-01 WP3.3a 本机 Claude 可执行路径配置切片（代码完成，未运行验证）：Host 对话框
  仅对 local Host 显示 `Claude binary` 并写入 `claudeBin`；POST/PATCH 修剪空白，
  超过 1024 字符或含控制字符返回 400 `claudeBin is invalid`，空值或 `null` 删除存储。
  Provider descriptor 在未设置 `CODEX_HUB_CLAUDE_BIN` 时也可按 Host `claudeBin`
  报告本机 `terminal=supported`，复用现有本机 Claude PTY 入口。未改变 SSH Claude PTY、
  `claudeSshTerminal` 或远程终端行为；WP3.3c 与 WP3 主项继续保持未完成。按本轮约束
  未运行测试、typecheck、build 或 UI smoke，因此该切片代码未验证，也未提交或推送。
- 2026-12-01 WP6.2a Windows 托盘注意信号（代码完成，未运行验证）：新增
  `src-tauri/src/attention.rs` 独立工作线程，每 30 秒从 WebView2 cookie store 读取
  `ch_session`（仅内存、校验字符集与长度、不持久化/不写日志/不进事件 payload），
  再用既有 `TcpStream` 健康探针模式对有界 GET `/api/hosts`、
  `/api/hosts/:id/requests`、`/api/sessions/failures?limit=50` 做只读投影。审批与失败
  分别以 `hostId:requestId`、`hostId:threadId:turnId` 身份键去重：首次成功扫描建立两类
  基线，之后仅新进入键触发托盘提示/`request_user_attention(Informational)`，计数不变但
  身份替换也会提示；审批键集合每次扫描替换（上限 512），失败新键插入有序、上限 512、
  最旧优先淘汰，登出清空基线，cookie 读取失败保留上次状态。托盘工具提示与
  ConsoleView 收件箱徽标使用审批加失败聚合计数；托盘 `Approval inbox (n)` 菜单项只统计
  当前审批数，不含失败。`attention` 事件只发 `{approvals, failures, muted}`。
  Settings 增加设备级 `Tray alerts` 静音
  （`codex.prefs.attentionMuted` + `set_attention_muted`），只关闭托盘闪烁/提示文案，
  不隐藏徽标；托盘 `Approval inbox` 菜单项只显示/聚焦主窗口，不审批、不发送、不重试、
  不写库。自定义 `allow-desktop-bridge` 权限增加 `attention_snapshot`/`set_attention_muted`；
  远程 loopback origin 能力只授予 `core:event:allow-listen`/`allow-unlisten`（Tauri 2.12 的
  `listen` 无 scope，不能按事件名收窄），ConsoleView 挂载时用 `attention_snapshot` 补读
  隐藏/重载期间漏掉的事件。边界：无任务完成通知、运行中计数、Windows Toast 或跨 Gateway 重启基线；
  `cookies()` 由工作线程触发仍会短暂经过 WebView2 UI 线程；按本轮执行范围未运行
  `cargo check`、typecheck、测试或启动 App，托盘闪烁、徽标与静音均未经运行验证。
  未提交、未推送、未改 GitHub Issue/Project；未安装、启动或覆盖现有 App/Gateway。
- 2026-12-01 Windows `0.1.8` build-only delivery：从 `59e4b40`（Quiet workbench UI 已推送）出发，
  将 package、package-lock、Cargo、Cargo.lock 与 Tauri 版本同步到 `0.1.8`，使用独立
  `CARGO_TARGET_DIR=artifacts/windows-0.1.8-quiet-workbench-20261201/.cargo-target` 完成
  `npm run tauri:build`，未触碰 `src-tauri/target`、现有 App/Gateway 或 0.1.7 及更早安装包。
  交付文件位于 `artifacts/windows-0.1.8-quiet-workbench-20261201/`：
  `AI Agent Workspace_0.1.8_x64_en-US.msi` 94,765,796 B（90.38 MiB），
  `AI Agent Workspace_0.1.8_x64-setup.exe` 47,082,641 B（44.90 MiB）。
  release EXE FileVersion/ProductVersion 均为 `0.1.8`。SHA-256：
  `1e3cd6c552774e479d55643346ad231ae7bd51b22fce9ceb68167333d4b78e44`（MSI）、
  `565bbc999138450e9e38e7627912c49a69d2832657e92fdfc723c17162faa1ea`（NSIS setup）。
  两个安装包均未签名；本轮未安装、升级、启动或覆盖 App，也未验证首启、快捷键或安装/卸载，
  因此这是 build-only 交付，不是 Release 或安装验收。独立 Cargo target 构建缓存保留在交付
  目录的 `.cargo-target/` 下，未纳入 Git。
- 2026-12-01 Quiet workbench 视觉收敛完成：在 `theme.css` 增加共享
  `surface`/`surface-raised`/`surface-hover`/`line-strong`/`line-accent`/`text-soft`/
  `danger-text` token，并用于 composer、选中会话行、workbench 错误与 Inspector 层级。
  rail 保留顶部、搜索带和底部边界，只去掉 provider tabs 与 filter disclosure 的叠加分隔线；
  composer 的 permission/model/effort chip 改为透明低强调，仅 hover/focus 显示边框，Send 是
  唯一实心 accent，pending Steer 改为 ghost。Inspector 标签去掉全大写并统一弱化 section、
  强化 session title、12px 500 detail label 层级；会话标题普通态 13px/400、选中态 500，选中
  行使用 `surface-raised` + `line-strong` 边框，不保留 accent inset。`--faint` 提升到
  `#858585`，picker path/empty/placeholder 与 menu hint 改用共享 muted/faint token；数值检查
  下 `--faint` 在实际 surface 上最低 4.54:1、`--muted` 最低 4.91:1。coarse-pointer 下
  composer toolbar icon button、permission/model/effort chip 与 archive 动作均为 44px 高，
  chip 至少 44px 宽；390px 抽屉/composer 结构与共享断点未改，但 coarse-pointer 目标尺寸
  增大。未触碰 0.1.7 安装包或运行中的 App。
  验证：`npm run typecheck`、`npm run build`、
  `node scripts/smoke-provider-ui.mjs`（1440px、390px、820px touch）与 `git diff --check`。
  浏览器 smoke 不验证像素级 contrast、字体渲染或物理触控尺寸；WP2/WP6 主项仍不完成。
- 2026-12-01 Windows `0.1.7` build-only delivery：从 `2ee510c`（WP6.3b 已推送）出发，
  将 package、package-lock、Cargo、Cargo.lock 与 Tauri 版本同步到 `0.1.7`，并使用独立
  `CARGO_TARGET_DIR=artifacts/windows-0.1.7-wp63b-20261201/.cargo-target` 完成
  `npm run tauri:build`，未触碰 `src-tauri/target`、现有 App/Gateway 或旧安装包。
  交付文件位于 `artifacts/windows-0.1.7-wp63b-20261201/`：
  `AI Agent Workspace_0.1.7_x64_en-US.msi` 93,425,087 B（89.10 MiB），
  `AI Agent Workspace_0.1.7_x64-setup.exe` 46,704,539 B（44.54 MiB）。
  release EXE 的 FileVersion/ProductVersion 均为 `0.1.7`。SHA-256：
  `a2b08475c35d2066669d01cfac9e55acf9c8635a2f100b6dee42822833a338fc`（MSI）、
  `91963af3ebce2ccdf986ea34b54783694b68c2f1e5ec33d6d17daaa728040537`（NSIS setup）。
  两个安装包均未签名；本轮未安装、升级、启动或覆盖 App，也未验证首启、快捷键或安装/卸载，
  因此这是 build-only 交付，不是 Release 或安装验收。独立 Cargo target 构建缓存保留在交付
  目录的 `.cargo-target/` 下，未纳入 Git。
- 2026-12-01 WP6.3b 手动 Host 重连闭环完成：收件箱的 Host failures and recovery 只对每个
  Host 最新一条未恢复失败、且本次刷新仍为 enabled 的 Host 显示 Reconnect。动作复用既有
  `POST /api/hosts/:id/probe`，请求期间禁用所有 Reconnect；成功显示 `Host reconnected`，
  失败按稳定 kind 显示固定文案，不暴露原始错误。probe 完成后重新读取 Host 历史，仅成功时
  通过 ConsoleView 的 `sessionsReloadKey` 刷新会话索引；没有自动重试、背景轮询、Host 配置
  写入、审批/委派重放或新后端路由。关闭收件箱本身不刷新索引，该切片已确认并补齐回调。
  扫描中的刷新请求合并为一次有界补跑，probe 等待补跑完成；卸载清理 waiter 并阻止 state
  写回。unknown/internal 使用通用错误文案，409 conflict 映射 Host is disabled；smoke 还覆盖
  不可达 Host 失败时保持按钮且不刷新会话索引。
  验证：`npm test` 364/364、`npm run typecheck`、`npm run build`、
  `npm run smoke:approval-inbox`（1440px/390px；独立可控 WS fixture 断开与恢复、一次 probe、
  固定文案、按钮消失和 `/api/sessions` 重载）与 `git diff --check` 通过。本轮未安装、启动
  或覆盖现有 WinApp/Gateway。
- 2026-12-01 WP2.4a/WP6.1b UI 收敛切片完成：侧栏会话行改为标题加一行
  Provider/Host/状态/时间元数据；筛选闭合披露并显示 active 数量；触控设备归档动作常驻；
  Inspector 初始与切换会话后默认关闭；工作台级 `Ctrl/Cmd+K` 在窄屏打开抽屉并聚焦搜索；
  slash 警示从当前草稿与 capability 派生。AGY 蓝点仍按服务端状态通信，本切片未改状态逻辑，
  运行到结束的清理仍属于未验证状态规范。
  验证：`npm run build`、`npm run typecheck`、`npm test` 350/350、`node --check`、
  `git diff --check` 通过；`node scripts/smoke-provider-ui.mjs` 在 Edge 1440px、390px 和
  820px touch 通过。smoke 断言范围：三档宽度 Recent sessions 空态；筛选默认闭合、计数与
  请求参数；桌面 `Ctrl+K` 聚焦；390px 抽屉打开并聚焦搜索；桌面 Inspector 默认关闭与 slash
  警示清除；820px touch 归档可见。AGY 运行到结束的蓝点/计时未断言。
- 2026-12-01 WP6.1c 会话索引与界面可用性切片完成：聚合索引将 Codex thread/list、AGY 列表和 SSH
  Claude 元数据扫描限制在 15 秒 Provider 预算内，Codex loaded-list ownership hint 为 2 秒；
  SSH Claude 改为异步子进程。失败时返回已成功 Provider 的结果和脱敏告警，工作台以非阻塞提示、
  Retry 和同筛选条件下的旧行保留处理部分失败；普通 Host 会话列表接口保持原时限与语义。
  被保留的旧行若最后状态为 running，会降级为 unknown，避免仅凭旧索引让 Composer 进入
  steer/queue；Retry 或筛选变化后的新结果仍优先替换旧行。
  视觉整理修复无效 CSS token、元数据对比度、会话选中层级、触控目标尺寸、移动端输入字号和 reduced-motion 动画。
  验证：`npm test` 362/362、`npm run typecheck`、`npm run build`、
  `node scripts/smoke-provider-ui.mjs`（Edge 1440px/390px/820px touch）和 `git diff --check` 通过。
  浏览器烟测不等于 WinApp 安装/快捷键验收；本轮未安装、启动或覆盖现有 App/Gateway。
- 2026-12-01 Windows `0.1.6` build-only delivery：使用独立 Cargo target 完成
  `npm run tauri:build`。MSI 为 91,736,355 B（87.49 MiB），NSIS 为 46,198,500 B
  （44.06 MiB），输出在 `artifacts/windows-0.1.6-wp6.1c-20261201/`；
  EXE FileVersion/ProductVersion 均为 `0.1.6`。两个安装包均未签名，SHA-256 记录在该目录的
  `SHA256SUMS.txt`。未安装、升级或启动 App，现有 Gateway 未触碰。
- smoke 范围：隔离 fixture 的搜索只指向 Codex fixture host；重叠或 all-host fixture 查询
  可能卡住，原因尚未确定，因此 all-host live connector 搜索未验证，不能视为真实多 Host
  搜索验收。WP2.4、WP6.1、WP1.6 与 Issue/Milestone 状态不变。
  上游参考仅使用 T3 Code 的 thread sidebar/composer/diffs 文档与 Paseo 的
  design/mobile panels/running indicators 文档作视觉线索，不引入其许可证下的代码。
  本轮未提交、未推送、未改 GitHub Issue/Project。
- 2026-12-01 Windows `0.1.5` build-only delivery：隔离现有运行实例，`cargo check` 与
  `npm run tauri:build` 通过，产物位于 `artifacts/windows-0.1.5-delivery-20261201/`：
  `AI Agent Workspace_0.1.5_x64_en-US.msi` 90,428,702 B（86.24 MiB）与
  `AI Agent Workspace_0.1.5_x64-setup.exe` 45,625,611 B（43.51 MiB）。MSI、NSIS 与
  executable 文件版本均为 `0.1.5`，`SHA256SUMS.txt` 已生成；两个安装包均未签名。
  本轮未安装、未升级、未启动 App，原生安装/升级与全局快捷键交互未检查；这是构建交付，
  不表示部署或 Release 完成。
- 2026-12-01 WP1.6 Windows Quick Compose：新增 `Ctrl+Shift+Space` 轻窗口、会话搜索与
  基于 Host/Provider capability 的发送门禁；未验证/不支持的 Provider 不可写，原生 slash
  不支持时明确拦截。版本升至 `0.1.4`。验证：`npm test` 350/350、`npm run typecheck`、
  `npm run smoke:quick-compose`（Edge，搜索、能力拒绝、slash 防护、AGY 发送及 1440px/390px）、
  `cargo check` 与 MSI/NSIS Release 构建通过。安装包位于
  `artifacts/windows-0.1.4-quick-compose-20261201/`，MSI 84.42 MiB、NSIS 42.75 MiB；
  release exe ProductVersion/FileVersion 均为 `0.1.4`。未安装或升级，也未在真实桌面会话
  中手工验收全局快捷键；现有 App/Gateway 未触碰。GitHub WP1.6 Issue #15 已加入 M1
  Project，状态 Review。
- 2026-12-01 Windows `0.1.3` delivery build：版本已同步 package、Cargo 与 Tauri 配置；
  MSI（83.90 MiB）与 NSIS（42.25 MiB）构建成功，release exe 的 ProductVersion/FileVersion
  均为 `0.1.3`。产物保存在忽略目录
  `artifacts/windows-0.1.3-observer-replay-20261201/`。使用独立临时 Cargo target；
  未安装、启动或覆盖现有 App/Gateway，因此安装、升级与首启流程仍待验证。
- 2026-12-01 Windows 交付构建升至 `0.1.2`，版本号已同步 package、Cargo 与 Tauri 配置；
  MSI（83.47 MiB）和 NSIS（42.23 MiB）构建成功，release exe 元数据为 `0.1.2`。
  安装包包含 WP6.1 快速跳转。本轮未安装、启动或覆盖现有 App；WP1.5 的旧版升级验收
  不等价于本构建的安装/升级 smoke。
- 2026-12-01 WP3.1b Observer bounded replay slice：descriptor 升为 v2；
  HostConnection 为最多 200 条脱敏事件分配连接 epoch cursor，接受 `Last-Event-ID`
  并在历史缺口/连接替换时发显式 reset。重放只覆盖当前内存中的 HostConnection，
  不跨 Gateway 重启。验证：observer 定向测试 4/4、API 集成 1/1、全量
  `npm test` 349/349、typecheck、production build、`smoke:observer-ui`
  （Edge 1440px/390px，含 cursor 重连与 reset 后清空 UI）通过。真实 SSH
  Tier-2/外部模型未验收，WP3 仍进行中。

## 2026-12-01 状态快照（迁移时已过期，仅作历史）

- 更新时间：2026-12-01
- 总体状态：M0 已完成；WP1.1–WP1.5、WP2.1–WP2.5 已完成并验证，WP2.6 的 fork 归档级联已实现、依赖 WP8 的 pending-settle 未完成；WP3 进行中；WP5.3a 只读审批、WP5.3b 持久化委派结果索引、WP5.3c-1 Host 失败/恢复事件历史、WP6.3a Host 生命周期事件持久化、WP6.3b 手动 Host 重连、WP5.4a 服务代理/本机及 Agent WebSocket、WP5.4b1 path-prefix Vite HMR 预览、WP5.4b2 hostname 真实 Edge 预览、WP5.4b3 SSH service forward manager + WSL Tier-1 Edge HMR、WP5.4b4a WSL managed-websocket Tier-1 以及 WP5.4b4b Tier-2 只读 preflight 已完成，WP5.3、WP5.4、WP5 总项仍未完成；Host 生命周期、状态真实性、Provider CLI 探测、Host 路径与 Workspace verification、媒体只读安全、只读跨会话引用、委派预览/fixture/清理、依赖与队列投影、队列只读前端、Host 遥测与人工推荐、HostDialog 资源自动刷新、委派 Diff 审查、人工 merge/apply 只读 preflight、受限计划评审合同、远程入口安全元数据、设备配对意图合同与 WP5.2a Settings 配对只读前置均已完成相应切片；WP4.2g SSH Host 配置完整性、WP4.6b SSH/WS 传输失败分类与状态快照、WP4.6c SSH/WS 认证失败分类、WP4.3a Agent Host 经 outbound connector 的低频遥测、WP4.5c Agent Host 推荐候选与排除原因、WP5.3c-2 Provider turn 终态失败历史已实现并验收；本轮完成 WP8.5j/WP9.5i runtime reservation、Host 配置版本绑定的 capability evidence 失效保护、legacy/structured 互斥、capacity 竞态与 plan-cancel 竞态收敛；生产 evidence publisher 尚未接入，真实 runtime 保持 fail closed。认证失败仍保守归为 `unreachable`、未做真实 SSH 验收，WP4.2/WP4.6 主项与 Issue #5 仍进行中
- 本轮新增：WP8.3a 内部 ProviderAdapter/HostExecutor 合同、`delegation_runtime_runs` CAS 状态与 fake adapter 竞态测试完成；独立审查修复 dispatching/start、cancel/complete、collect 期间取消和终态回写竞态，并补充跨用户关联、token/path 脱敏、UTF-16 与序列化上限；新增单机 Codex native structured adapter，仅允许固定结构化方法并严格校验请求/事件/结果 schema；新增隔离 WSL Tier-1 structured fixture，通过 stdin/stdout JSON-lines 验证 start/events/cancel/collect、伪造 `command/cwd/env/shell` 拒绝与 transport disconnect → `outcome_unknown`；WSL shell runner 使用 base64 解码修复 Windows→WSL 参数变量丢失；新增按认证用户绑定的 DB HostExecutor resolver、verified Workspace root digest、Worktree identity 校验和 runtime HTTP 入口（start、状态、events、cancel），入口只允许确认后的可写 delegation 且只接受有界 taskPrompt；Host API 现在持久化受限 `providers` 能力声明；API fixture 已覆盖确认后的 HTTP runtime start、native events/collect、状态查询和终态 cancel 拒绝。仍未接 ACP、真实 Provider native event stream、UI 执行入口或 acceptance runner。
- 当前 Milestone：M1 · Windows 桌面核心（进行中）
- 当前工作包：WP3.1 · Codex Provider 原生交互；WP3.3a Claude transcript + 本机原生 PTY 可写续接、
  WP3.3b Claude terminal 隔离 smoke、WP6.1 全局搜索/快速跳转已完成，
  WP3.3c SSH PTY 仍待推进；WP5.3a/5.3b 收件箱、
  WP5.3c-1 Host 失败/恢复历史、WP5.3c-2 Provider turn 终态失败历史、WP5.4a 服务代理、
  WP5.4b1 path-prefix HMR、WP5.4b2 hostname 预览、WP5.4b3 SSH forward manager + WSL
  Tier-1 SSH HMR、WP5.4b4a WSL managed-websocket Tier-1 及 WP5.4b4b Tier-2 只读 preflight
  已完成；WP5.4b4 真实 Tier-2、UI capability gate 与审批失效边界待推进
- 下一步：
  - WP3.1：在真实本机 smoke 已覆盖 `initialize`/`thread/list` 的基础上，继续验收
    `turn/*`/`item/*` event stream 的只读、版本化 descriptor/observer；未知
    方法/schema 继续 fail closed，不把 `thread/start`/`turn/start` 映射为
    delegation runtime。
  - WP8.3d：内部 probe/evidence 合同与持久化 publisher 已实现；待真实 Codex
    capability inventory 方法及 schema 被验证后再接入生产 HostConnection。当前未知/
    缺失结果不授予能力，生产 runtime 继续 fail closed。
  - Tier-2：只有专用非 root 账户、独立 SSH key/known_hosts、CODEX_HOME 和
    workspace/profile 均满足隔离条件后，才复用同一合同验证 SSH WS 断线、
    approval marker 失效与 HMR；当前目标机尚未满足这些条件。
  - SSH PTY、ACP 自动调度与真实 acceptance runner 在安全边界未验收前保持关闭。
  - WP6.2a：托盘审批/失败注意信号已代码完成；下一步需在真实 Tauri 会话验收托盘提示、
    失焦闪烁、徽标与设备静音，并再补任务完成通知与运行中计数。
- Claude 可写当前仍限定为 Gateway 本机原生 PTY：不开放 Claude 结构化 Composer `send`、
  `interrupt` 或 approval API；PTY `input-ack` 只确认字节写入。`npm run smoke:claude-terminal`
  已通过隔离合成 CLI 验证 `--resume`、断开重连和 transcript 回写，但不等价于真实用户账号
  会话验收；SSH Claude PTY 继续关闭。
- 2026-11-30 Claude 可写首闭环已落地：新增独立 `claudeTerminal` 生命周期、ConPTY/WebSocket
  原始输入输出、transcript 回读和 Claude capability `terminal`；仅在 local Host 且配置
  `claudeBin` 时公开支持，PTY 子进程过滤 Gateway secret/token/API key 环境变量，畸形 WS
  路径 fail closed。当前机器检测到 Claude Code `2.1.138`，真实用户会话仍需单独验收。
- 阻塞：无；本机 Tauri/Rust/MSVC/WebView2 开发工具链已安装
- 最新回归（WP3.3a 验证闭环）：`npm test` 367/367、`npm run typecheck`、`npm run build`、
  `npm run smoke:host-dialog`（Edge 1440px/390px）、`npm run smoke:claude-terminal` 与
  `git diff --check` 通过；此前 `smoke:observer-ui`、`smoke:delegation-review`、
  `node scripts/smoke-provider-ui.mjs`（1440px/390px/820px touch）记录保持有效。
- 2026-11-30 Windows 可用包验收：重新执行 `npm run tauri:build`，生成
  `src-tauri/target/release/bundle/msi/AI Agent Workspace_0.1.1_x64_en-US.msi`
  （82.33 MiB）和
  `src-tauri/target/release/bundle/nsis/AI Agent Workspace_0.1.1_x64-setup.exe`
  （41.71 MiB）。直接启动 release exe 后，真实 Tauri 窗口进入管理员首次设置页，
  WebView 地址为 `http://127.0.0.1:8060/`；Gateway health 返回 HTTP 200，
  `product=ai-agent-workspace`、`version=0.1.1`，App 进程保持响应。未自动创建管理员
  账号，避免把测试凭据写入本机数据。
- 2026-11-30 WP6.1a 后再次生成 Windows MSI/NSIS 包；默认 Cargo target 因 Windows 文件锁
  无法完成构建，成功构建到隔离目录 `.tauri-target-wp61`。MSI 为 83.08 MiB，NSIS 为
  42.07 MiB。本轮仅确认打包完成，未重复安装/启动验收；安装包保留在该本机目录且已加入
  `.git/info/exclude`，不进入版本库。
- 2026-11-30 WP6.1 键盘快速跳转后重新构建 Windows MSI/NSIS 包，已包含会话筛选和
  `ArrowDown`/`Enter` 跳转：MSI 83.47 MiB，NSIS 42.22 MiB。输出位于
  `.tauri-target-wp61/release/bundle/`；仅构建验收，未重复安装/启动验收。

## 本轮变更

（原文件该节起于 2026-12-01，以下为迁出的该日期条目。）

### 2026-12-01 · WP3.1b bounded observer replay

- `HostConnection` 为已经脱敏、投影的 Codex turn/item 事件分配
  `<connection-epoch>:<sequence>` cursor，并保留最近 200 条；raw notification
  通道及 Provider 写入、审批、owner 语义未改变。
- Observer SSE 接受 `Last-Event-ID`，descriptor 声明 `replayStatus`。同一连接的缓冲
  覆盖 cursor 时重放之后的事件；非法、超前、连接代次变化或历史溢出发送
  `observer-reset` 与当前 cursor。服务端不伪造状态快照，也不持久化事件。
- Web client 校验 v2 descriptor、事件 cursor 与 reset reason；遇到 history gap 清空
  本地活动并提示。API fixture 验证断线后能取得同一失败事件及原 cursor；Edge smoke
  验证自动重连携带 `Last-Event-ID`、reset 清空旧活动并显示 history-gap，且无写请求。
- 验证：observer 定向测试 4/4、API 集成 1/1、`npm test` 349/349、
  `npm run typecheck`、`npm run build`、`npm run smoke:observer-ui`
  （1440px/390px）通过。未触碰现有 App/Gateway；当前 `0.1.3` MSI/NSIS 已独立构建，
  但尚未安装、启动或升级验收，`0.1.2` 安装包不包含本轮改动。
- 边界：这是当前 HostConnection 生命周期内的 bounded replay，不是跨 Gateway 的持久
  历史；真实 SSH Tier-2、外部模型、Provider 版本漂移和 Gateway 重启恢复仍未验收。
  WP3 Issue #4 / M1 继续 Open / In Progress。
