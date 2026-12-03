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


<!-- progress-2026-12-03-raw-log -->
## 2026-12-03 迁出的原始日志

以下为本轮整理前 docs/progress.md 中早于当前摘要的原始记录：

- 2026-12-03 Windows 0.1.50 候选构建（HEAD `090f4eb`，detached worktree）：
  - 六处版本一致 0.1.50；`npm ci`、typecheck、build（主 chunk 435.17 kB，
    TasksDialog 14.54 kB）与 Gateway prepare 通过。
  - MSI 54,203,733 B / SHA-256
    `9fce18e4e0af1a4a51e4929688ae1f97240b01335499acdb22e2c2ddcda98765`；
    NSIS 33,660,509 B / SHA-256
    `19fc0f2144dfd97e994ea2057f6565af421589dfe2bc90a71cbe5594046843b3`；
    两包 Authenticode 均为 NotSigned。
  - MSI 行政解包隔离验收 14/14（`accepted=true`，端口 24652，health
    `0.1.50`，静态/Edge UI、优雅退出、端口释放与临时目录清理通过）；证据
    `artifacts/windows-0.1.50-20261203/msi-acceptance.json`。未注册安装，
    0.1.30 安装态未触碰。

- 2026-12-03 WP6.3e 排队消息意图真源：
  - 新增有界 `queued_message_intents`，只在 Provider 明确确认
    `thread/queue/add`（managed）或 agent/CLI accepted 后写入；steer 与全部失败
    不写。唯一键为用户/Host/thread/客户端消息，状态仅
    queued/delivered/outcome_unknown，按用户保留 7 天/1000 条，不存 prompt
    文本、附件、路径或凭据。
  - `turn/started` 把同一 Host/thread 且不晚于该开始的意图标为 delivered
    （已记录的启发式，不代表 turn 成功）；delivered 不再投影，outcome 由 turn
    承担。`GET /api/tasks` 仅列 queued/outcome_unknown，来源 `queue_intent`，
    Host availability 独立，`allowedActions` 为空。
  - 回归 142 文件 891/891；typecheck、build（主 chunk 435.17 kB，
    TasksDialog 14.54 kB）与 i18n audit 通过。

- 2026-12-03 Windows 0.1.49 候选构建（HEAD `0d82297`，detached worktree）：
  - 六处版本一致 0.1.49；`npm ci`、prepare 断言 5/5、typecheck、build
    （主 chunk 435.07 kB，TasksDialog 14.49 kB）通过。
  - MSI 54,232,116 B / SHA-256
    `00d0b821c3485299ba8ad6bf075b3c64dae1b0ae17a1102aaa3936dd98c7ae19`；
    NSIS 33,655,273 B / SHA-256
    `e405e40de24fd661371c0bd2d218f5c2f96fe505e261cd216921130cff8b057b`；
    两包 Authenticode 均为 NotSigned。
  - MSI 行政解包隔离验收 14/14（`accepted=true`，端口 24650，health
    `0.1.49`，静态/Edge UI、优雅退出、端口释放与临时目录清理通过）；证据
    `artifacts/windows-0.1.49-20261203/msi-acceptance.json`。未注册安装，
    0.1.30 安装态未触碰。

- 2026-12-03 WP6.3d 待审批任务只读投影：
  - `GET /api/tasks` 将当前用户的 live pending approval 按 Host/thread/turn
    叠加到既有 turn 任务，状态为 `waiting_approval`、来源
    `approval_request`；同 turn 取最新请求，无 turn activity 时保留有界合成
    任务，consume/过期/断开/越权后消失。
  - ACP 权限请求没有 turn ID，继续只存在于审批收件箱；不伪造
    `queued_message`，任务动作保持空数组。Task Center 仅提供进入审批收件箱的
    只读导航，不新增审批或写入路由。
  - 回归 141 文件 890/890；typecheck、build（主 chunk 435.07 kB，
    TasksDialog 14.49 kB）与 i18n audit 通过。

- 2026-12-03 WP4.3d Agent 运行平台遥测真值：
  - Agent hello 上报本地 runtime platform 并随 Host config 持久化；Windows
    Agent 的 local runtime 明确返回 unsupported 与固定原因，不再误报 offline。
  - 未知平台使用 5 秒一次性 Node probe；macOS/其他平台返回 unsupported；
    Linux 行为不变。unsupported 指标保持 null，由 WP4.5 排除而非按 0 排名。
  - 回归 141 文件 890/890；typecheck、build（主 chunk 435.07 kB，
    TasksDialog 14.49 kB）与 i18n audit 通过。

- 2026-12-03 Windows 0.1.48 候选构建（HEAD `038b1b7`，detached worktree）：
  - 六处版本一致 0.1.48；`npm ci`、typecheck、build（主 chunk 434.82 kB，
    TasksDialog 14.17 kB）与 Gateway prepare 断言 5/5 通过。
  - MSI 54,203,444 B / SHA-256
    `afd3d083e7d70808b47a29cd8a8da3383a300636ec0f50dede7fa6f01a83543c`；
    NSIS 33,647,305 B / SHA-256
    `b99d3f64858afd829baee4d987c3d1e9d330daf30e9cb729723f3e1fb4b2b7fb`；
    两包 Authenticode 均为 NotSigned。
  - MSI 行政解包隔离验收 14/14（`accepted=true`，端口 24648，health
    `0.1.48`，静态/Edge UI、优雅退出、端口释放与临时目录清理通过）；未注册
    安装，0.1.30 安装态未触碰。

- 2026-12-03 WP6.3c 操作审计与受控委派取消：
  - 新增 append-only `task_operations`，记录 `cancel_delegation_runtime` 的
    accepted/rejected/outcome_unknown、稳定 provider code 与时间；按用户保留
    90 天/1000 条，不写 prompt、路径或凭据。
  - runtime cancel 在 `cancel_requested` 时只观察状态、不二次写 Provider；
    `GET /api/tasks/:taskId/operations` 当前用户、最新优先、默认 50 上限 200，
    无效或越权任务 404。
  - Task Center 仅对 reachable 的运行中委派显示 Stop；双语确认框默认焦点为
    Keep running，pending 禁用，取消后刷新并展示结果与可展开历史。
  - 回归 141 文件 886/886；typecheck、build（主 chunk 434.82 kB）与 i18n
    audit 通过。WP6.3 主项仍待等待审批与排队消息的可信来源。

- 2026-12-03 WP6.3a 只读任务中心：
  - `GET /api/tasks` 只投影当前用户的持久任务证据，支持 1..200 的
    limit、keyset cursor 和稳定 opaque ID；Host availability 是独立轴，
    不重写任务状态。AGY/Claude 无终态证据时保持 unknown，不伪造
    queued/waiting_approval，只对 queued/dispatching/running 的委派列出取消动作。
  - Workspace header 的 ListTodo 按钮懒加载任务中心；All/Running/Queued/Needs
    approval/Finished/Unknown/Host offline 过滤、15 秒刷新和只读动作提示已接入，
    1440 暗色与 390 浅色 smoke 通过，截图仅保留临时目录。
  - `task-projection`、`tasks-api`、Task Center UI 与 lazy-chunk 测试纳入回归；
    WP6.3 的操作历史、等待审批与排队消息真源仍未完成。

- 2026-12-03 WP4.6d Provider 探测分类：
  - SSH 认证失败归 `auth-required`，Host key 拒绝归 `host-key`，网络失败继续
    `unreachable`/`timeout`，CLI 缺失保持 `cli-missing`，Gateway 自身缺失 SSH
    归 `internal`。
  - auth/host-key 拒绝跳过 login-status 探测，Provider 永不标为 available；只公开
    固定脱敏句子和稳定 errorKind，原始 stderr、用户与 Host 诊断不离开探测模块。
  - ADR 0021 记录扩展边界；inventory、Host、New Session 与双语 UI 同步覆盖。

- 2026-12-03 CI/test 确定性：
  - approval-inbox smoke 自建项目导入与 fixture workspace，固定 en-US，使用当前
    header 选择器，并在断线与重连阶段等待真实状态转换。
  - API 测试改用 OS 分配的 ephemeral port，避免 Windows excluded port range 与
    其他 checkout 冲突；i18n audit 以精确 `PATH_LITERALS` allowlist 区分路径文本。
  - `npm test` 139 文件 876/876；CI `47063449165` 的 Linux 与 Windows job 均通过。

- 2026-12-03 WP4.3c Agent 生命周期与遥测真值：
  - Agent 增加单点 `LifecycleController` 与 `stop()`；pending RPC 按每 Host
    256、全局 1024、单类 256 封顶，审批身份历史 2000 条封顶；`bye` 立即结算
    pending，移除 8 秒 RPC 自动重放。
  - 非 local Agent alias 的遥测明确返回 `unsupported`，不再误报 `offline`；
    ADR 0007 同步记录该边界。
  - `smoke:agent-lifecycle` 覆盖 local/WSL 与 `--profile` fail-closed；
    `server/test/agent-lifecycle.test.ts` 纳入回归。真实 `zgca_pro6000` 未运行，
    因缺少专用隔离 profile 继续拒绝真实 Tier-2。

- 2026-12-03 WP6.2b 完成信号真值与显式确认：
  - 托盘完成只在 Provider 有可信终态事件源时计数；本轮 Codex 为
    `codex-turn-event`，AGY/Claude 保持 `unknown`，不把未知完成伪装成历史。
  - 完成提醒只保留未确认项并设 15 分钟 TTL；活动窗口 64 条、去重历史 512 条
    有界；新增 `acknowledge_attention_completions`，UI 显式确认并展示来源矩阵。
  - 轮询线程可停止，确认与轮询竞态不会复活已清除计数；Rust 21/21，
    `web/test/attention.test.ts` 纳入回归。WP6.2 主项仍保持未完成。

- 2026-12-03 WP3.6a 原生输入证据与终端交接：
  - Provider descriptor 分离 structured 与 native PTY 输入能力；未验证通道保持
    `unknown`，不推断 slash/mention 或写入语义。
  - 新增 `ComposerInputHandoff` 与 `terminalHandoff`：bracketed paste 只写入精确
    draft、不附加 Enter；结构化发送按原文提交。Codex app-server 链路不变。
  - `provider-input-capability` 与 `composer-native-handoff` 定向测试纳入回归；
    真实 TUI paste 接收仍待验收，WP3 主项未完成。

- 2026-12-03 WP6.5 长会话与资源边界切片：
  - transcript 改为 2×80 行页窗口，保留滚动锚点并提供加载更早/更新；媒体异步
    按需加载，最近/实时行保持 eager。
  - summary、SSE、session、project、AGY 缓存统一接入 `BoundedCache` LRU；PTY
    关闭隔离，避免连接拆除影响其他终端。
  - `smoke-long-transcript`：1500 blocks → 初始 160 行 / 1161 DOM nodes，
    1440/390 无横向溢出或 pageerror；回归 131 文件 840/840。

- 2026-12-03 WP4.6c SSH host-key 与认证失败分类：
  - 新增稳定 `host-key` errorKind；OpenSSH 认证失败归 `auth-required`，
    host-key → `host-key`，网络失败继续 `unreachable`/`timeout`。
  - stdio proxy 与 managed-websocket 仅在内存保留 8 KiB ANSI-stripped stderr
    尾部用于分类；公开固定脱敏消息，不保存或返回原始 stderr。
  - 决策见 ADR 0021；API、Host 生命周期、双语文案与定向测试同步覆盖。

- 2026-12-03 WP5.6 部署入口与 TLS 边界：
  - ADR 0020 冻结 loopback、LAN HTTP、HTTPS reverse proxy/tunnel 与明确不支持
    Relay/自动 TLS/自动公网暴露的边界。
  - `remote-entry-v2` 新增只读 `boundary`：deploymentMode、bindMode、scheme、
    forwardedProto、trustedProxies、csrfEnforced、cspSet、secureCookie。
  - Settings 显示当前模式与单一 TLS 代理/隧道动作；真实 WLAN smoke 通过，
    0 CSP violation / 0 pageerror。

- 2026-12-04 WP11.4b 跨 Host Provider 认证矩阵：
  - `GET /api/hosts/provider-auth` 只读进程内 probe 缓存，零探测；返回 CLI
    可用性/版本/登录状态/stale/errorKind，不含原始 stderr、路径或 token。
  - `POST .../provider-auth/refresh` 只对显式 target 探测，最多 2 并发；
    disabled/foreign/unsupported 不 spawn。
  - Settings → Environments 增加矩阵、显式 Refresh、未检查/stale 状态。
  - 验证：129 文件 829/829、typecheck、build（主包 393.09 kB）。

- 2026-12-04 WP9.4e Worker 审阅快照与候选分支：
  - 新增不可变 `worker-review-snapshot-v1`：完整 Git tree hash（tracked/
    untracked/binary），source branch/HEAD、Worker base/HEAD，显式一次性 confirm。
  - source HEAD 必须精确等于 Worker base；源前进 `source_moved_since_worker`
    拒绝并要求 rebase/重跑。SSH/WS 明确 `platform_unsupported`。
  - 候选创建只写 commit object + `aiaw/candidate-*` ref；不 checkout/merge/
    push/改 source index。UI 无“合并到当前分支”入口。
  - 浏览器 smoke：快照→确认→候选分支完整通过；source branch/HEAD/index/
    worktree byte-for-byte 不变；1440/390 截图与横向溢出检查通过。
  - 验证：126 文件 822/822、typecheck、build（主包 393.09 kB）。
  - 0.1.44 候选包：MSI 54,136,341 B / SHA-256
    `ec1602bed97616cb4d4a2b4bd148b929ae88355ca8a691106c6e674d4e623307`；
    NSIS 33,607,708 B / SHA-256
    `2e0078833877a82469aa11d8996d180e91d2579fbd56cf8c176c02a2052818d3`；
    隔离验收 14/14，未签名，未注册安装。

- 2026-12-04 WP5 远程入口加固：
  - 非 loopback（`0.0.0.0`/`::`/外部地址）强制 `remote-secure`，不能通过
    环境变量退回 loopback-dev；loopback 保留原行为。
  - remote-secure 全局 CSP：`script-src 'self'`、同源 connect、无
    `unsafe-eval`；首绘主题脚本外置为同源 `/theme-boot.js`。
  - `ch_csrf` Secure 跟随实际 HTTPS/`X-Forwarded-Proto`，纯 HTTP LAN 可用；
    descriptor 报告真实 `csrf.enforced` / `csp.set`，ADR 0018 记录决策。
  - 真实 WLAN `http://10.100.65.196:8602`：首屏/登录/CSRF/写请求通过，
    0 CSP violation / 0 pageerror。
  - 验证：125 文件 813/813、typecheck、build（主包 393.09 kB）。
  - 0.1.43 候选包：MSI 54,135,729 B / SHA-256
    `903665324a71f9057d11e58c9eba865eabef761fba787c03ecb773c4deebfffa`；
    NSIS 33,600,712 B / SHA-256
    `91cb5cd9508d36bf39bb6c0a3b6eb79f3a51725367d6739d0d190d3c913f3168`；
    隔离验收 14/14，未签名，未注册安装。

- 2026-12-04 WP9.4d Worker Diff 审阅：
  - `worker-diff-v1`：只读 patch/stat/changedFiles，tracked diff + 新文件合成
    unified diff；128 KiB 上限、二进制标记、绝对路径/凭据脱敏，不写 index/不合并。
  - Inspector「查看 Diff」面板展示新文件内容与 stat，与「清理 Worktree」独立。
  - 浏览器 smoke 通过，截图 `artifacts/worker-worktree-cleanup-20261204/worktree-diff-1440.png`。
  - 验证：124 文件 807/807、typecheck、build（主包 393.09 kB）。
  - 0.1.42 候选包：MSI 54,130,915 B / SHA-256
    `4b57a7e8e129b5e040d9fdded4b250d0f1151bd5d99a756b5557884c6c838c97`；
    NSIS 33,599,060 B / SHA-256
    `ac3eb58f67151825dde94fa7687799368a2aff1b98ae65ebf9a05c5b8d616cb2`；
    隔离验收 14/14，未签名，未注册安装。

- 2026-12-04 WP10 历史/回滚 + Windows bounded shutdown：
  - `MEMORY.md` apply 归档旧版本到 `memory/users/<hash>/history/`（10 份上限，
    0700/0600）；history/rollback API 显式确认 + baseline CAS + 精确字节恢复，
    回滚前再归档当前版本；不跨用户、不读 HOME。
  - Settings → Projects 增加 history 列表与显式回滚确认。
  - Windows `killLocalWorkerTree` 不再同步 `spawnSync taskkill`，改为非阻塞
    spawn；bounded shutdown 实测从约 2.5s 降到约 65ms。
  - 验证：123 文件 793/793、typecheck、build（主包 390.55 kB）。

- 2026-12-04 WP10.3 条目级过期标记：
  - 新增 `stale-intent` / `stale-apply`：只改指定条目的 `status: stale` 与可选
    `stale-reason`，正文/邻居条目按原字节保留（含 CRLF）；confirm+baselineHash、
    幂等、越界/符号链接/跨用户拒绝；UI Workspace memory 面板显式确认。
  - 验证：122 文件 787/787、typecheck、build（主包 389.22 kB）。

- 2026-12-04 WP10.2 per-user `MEMORY.md` 索引：
  - `CODEX_HUB_DATA/memory/users/<hash>/MEMORY.md`，只引用项目/Host/Workspace/
    entry/date/reference，不复制正文；不读 HOME，不写项目 checkout。
  - `GET /api/memory/user-index`、`POST .../diff-intent`、`POST .../apply`；
    apply 需要 confirm+baselineHash，0600 + fsync + atomic rename + CAS；
    符号链接/越界/跨用户拒绝，旧全局文件忽略且不锁人。
  - Settings → Projects 增加 User memory index 预览与显式写入。
  - 验证：121 文件 779/779、typecheck、build（主包 387.06 kB）；双用户 HTTP
    smoke 通过；CI 待本提交后更新。

- 2026-12-04 WP9.2 写权限策略 + 双 Worker 并行验收：
  - `delegationWritePolicy`：readonly blocked；workspace/full 最多
    `workspace-write`，永不 `danger-full-access`；无 Worktree 明确 read-only
    fallback，策略写入 Worker meta 并在 Inspector 显示。
  - 同一 Host/Workspace 允许两个隔离 Worker 并行；移除 Worker 专属 Workspace
    单槽，Host=2 / global=4 继续约束。
  - `smoke-multi-worker-worktrees.mjs`：两个 HTTP Worker 并行写入
    `worker-a.txt`/`worker-b.txt`，各自 Worktree/branch，源 checkout 无 marker，
    显式清理后 Worktree+branch 消失；UI cleanup smoke 继续通过。
  - 验证：120 文件 771/771、typecheck、build（主包 385.32 kB）。

- 2026-12-04 WP9.3 Worktree 校验 + WP9.5 依赖/冲突调度：
  - `typecheck` 固定 registry：worktree 内执行，缺依赖时回退 source checkout
    `node_modules`；两边缺失返回 `dependencies_missing`；`unit` 明确
    `unsupported`。receipt 持久化并显示依赖来源。
  - 连续 supervisor 使用纯 scheduler：按 `dependsOn` 队列合同筛选 ready，
    创建时间排序；每 Host/Workspace 每波最多一个 Worker；`outcome_unknown`
    保守占配额并阻塞依赖。
  - 验证：119 文件 766/766、typecheck、build（主包 384.88 kB）；CI 待本提交后更新。

- 2026-12-04 WP9.1c SSH 可写 Worker Worktree + WP9.4c 显式清理：
  - POSIX SSH Git checkout 在远端受控目录创建 `aiaw/worker-*` Worktree，
    Worker cwd 固定为远端 Worktree 并使用 `workspace-write`；结束后保留，
    用户可先审 changed files/diff stat 再决定清理。
  - `DELETE /api/delegations/:id/worker/:executionId/worktree` 支持 local 与 SSH：
    重新校验 Host/Workspace/verified root，路径由 execution id 派生；删除
    Worktree+branch，持久化 `worktree_cleanup_json`，二次清理 `already_cleaned`。
  - Worker Inspector 增加显式「清理 Worktree」与「已清理」状态；非 Git/WS
    继续明确 `read-only` 回退。
  - 验证：`npm test` 117 文件 743/743、typecheck、build（主包 381.33 kB）；
    `smoke-worker.mjs`、`smoke-worker-ssh.mjs`（真实 WSL SSH 写 marker、保留、
    显式清理、取消）全部通过；`smoke-worker-worktree-ui.mjs` 通过真实浏览器
    点击「清理 Worktree」并核验 API/Git/文件系统，截图位于
    `artifacts/worker-worktree-cleanup-20261204/`。
  - 0.1.36 候选包：MSI 54,059,483 B / SHA-256
    `52c61205d7d51baf4f498f1457b4da6847e91a945e6ae1a183cb70aed613ee65`；
    NSIS 33,554,250 B / SHA-256
    `0ad534fa691879e1e27627fd346d25a4f4aa82ef318b320df0d7a70c5d043c56`；
    隔离验收 14/14，未签名，未注册安装。

- 2026-12-04 WP9.1b 本地可写 Codex Worker Worktree 隔离：
  - `workspace/full` 委派在 `CODEX_HUB_DATA/delegation-worktrees/worker-<execution>`
    创建独立 `aiaw/worker-*` branch，Worker cwd 固定为该 worktree 并使用
    `workspace-write`；源 checkout 不被直接改写。
  - Worker 结果记录 branch/base/changed files/diff stat；UI Worker Inspector
    显示 worktree branch 与变更文件数。`readonly` 委派继续 `-s read-only`；
    非 Git Workspace 与 SSH/WS 可写明确回退 `read-only` 并在 Inspector 标记，
    不静默伪称可写。
  - 测试：临时 Git repo 内 fixture Worker 写入 marker，验证 branch、worktree
    文件、changed files 与 `worker-result-v1`；源 checkout 无变化。

- 2026-12-03 阶段 3 / WP8.8 完成收口（Done）：
  - 委派新增 `sourceHostId` / `sourceSessionId` 绑定；`DelegationComposeDialog`
    从当前会话自动写入，旧库用幂等迁移补列。
  - 新增 `POST /api/delegations/:id/worker/:executionId/reinject` 与
    `server/src/sessionInjection.ts`：摘要作为真实 user message 进入来源会话；
    Semi-auto 由「回传摘要」按钮触发，Continuous 在 Worker 成功后自动回注，
    失败时暂停控制器并记录原因。
  - Worker Inspector 新增成本归因：按来源会话聚合 Worker 次数、累计 tokens、
    步数与峰值上下文；`SessionUsage.peakUsed` 来自 rollout `token_count`，
    300k/400k 水位仍只做提示。
  - 真实 Gateway 验证 `scripts/smoke-worker-reinject.mjs`：真实 `codex exec`
    Semi-auto 显式回注与 Continuous 自动回注均让主会话收到 `userMessage`。
  - 验证：`npm test` 115 文件 726/726、typecheck、build（主包 379.46 kB）；
    `smoke-worker.mjs` 覆盖成本归因与回传按钮；`smoke-worker-ssh.mjs` 保持通过。
  - Issue #20 / Project 关闭为 Done；#9 保持 In Progress（WP8 其他切片）。

- 2026-12-03 阶段 3 / WP8.8 Gateway Worker 首切片进入 Review（未关闭）：
  - 生命周期与存储：启动显式 `recoverAbandonedDelegationRuntimeRuns()`，
    shutdown 有界 `stopDelegationSupervisor(2000)`；`db.ts` 已拆出
    `server/src/db/delegations.ts` 并保持 barrel；`delegation_runtime_runs`
    去掉 `delegation_id UNIQUE`，以原子表重建迁移允许终态后的新执行代次。
  - Worker：`server/src/delegationSupervisor.ts` 托管本机/SSH `codex exec`，
    独立 0600 stdout/stderr/result 目录、远端 PID 终止、取消与远端目录清理；
    WP9.1 前强制 `-s read-only`，不写真实 checkout。
  - 输出防火墙：`worker-result-v1` golden schema（30 行/4 KiB）、日志 2 MiB
    总量上限、绝对路径/凭据脱敏；`tokens used` 只解析 stdout/stderr 尾部。
  - 预算与恢复：`maxWorkers`/`maxRuns`/`maxTokens`/`maxWallMs` 严格整数校验；
    重启后 abandoned run 为 `outcome_unknown` 且不占配额；终态委派可重新
    reserve。
  - 前端：右侧 Worker Inspector（未知 token、`maxRuns`、tail 刷新、390px
    换行）；上下文水位来自 rollout `token_count`，300k/400k 变色。
  - 验证：`npm test` 115 文件 725/725、typecheck、build（主包 374.15 kB）；
    `smoke-worker.mjs` 通过 API/SSE/UI 1440/390 内部宽度检查；
    `smoke-worker-ssh.mjs` 通过 WSL 真实 SSH 成功、脱敏、schema、清理与取消；
    真实 `codex exec` 0.172.0 本机跑通 `-s read-only`、`-o` 与 stderr
    `tokens used 16,477`（一次性验证，未写入仓库）。
  - 残余：对话级成本归因面板仍只有 supervisor 汇总；“回传摘要给主会话”
    仅复制/预览；真实 Tier-2 长期回收与可写 Worker（WP9.1 Worktree）未验收；
    因此 Issue #20 / Project 保持 Review，不标 Done。
  - 提交 `2152311`；CI Linux + Windows 双绿 run `46969379848`。

- 2026-12-03 阶段 2 / WP3.7 通用 ACP Adapter 与原生 `agy acp` 完成：
  - 新增 `server/src/providers/acp.ts`：ACP v1 stdio JSON-RPC，local 与 SSH
    远端进程，帧大小/超时/取消/退出清理；`initialize`、
    `session/new`、`session/prompt`、`session/cancel`、
    `session/set_config_option` 与 `session/update` 严格投影。
  - 事件映射：消息/思考 chunk、tool_call、usage_update（上下文/成本/步数）、
    config_option_update、request_permission；待审批进入现有
    `/api/hosts/:id/requests`、Approval Inbox 和会话 approval 路由。
  - `agy acp` 复用现有 AGY rail、全局 session index、SSE、Composer 与横向
    Tab：新会话 `agy:<sessionId>`，Composer 发送/停止走现有 AGY API；SSE
    增加 `usage`/`config` 事件，前端显示上下文、Token 成本、步数与
    `thought_level`/model 选择器。
  - Codex 保持 `native-structured` `app-server` 链路；AGY descriptor 新增
    `adapterMode: "acp"`，仅 local/SSH 开放。`ACP_PROVIDER_REGISTRY` 预留
    Gemini CLI / OpenCode / Cursor CLI / Copilot CLI / `claude-agent-acp`，
    未验证项默认禁用。
  - HostDialog 增加 `agyBin`，`HostInput` 支持显式清空；未配置时使用
    documented `agy` PATH 命令，缺失时返回可读启动错误。
  - 验证：`npm test` 688/688、`typecheck`、`build`（主包 350.20 kB）全绿；
    `scripts/smoke-acp.mjs` 覆盖真实 Gateway HTTP/SSE、Approval Inbox、
    usage/config、取消与 1440/390 UI；`scripts/smoke-acp-ssh.mjs` 使用 WSL
    sshd 验证真实 SSH stdio、审批、usage、config 和取消。
  - 边界：本机未安装真实 `agy` 二进制，未对真实 AGY 账号/模型发请求；其他
    ACP CLI 仍为注册表预留。ADR 0017 已标记 Accepted 并补充实现记录。
  - 提交 `aa5dd1f`、`0f7fea8`；CI Linux + Windows 双绿 run
    `46945097482`。

- 2026-12-03 阶段 1 / WP2.7 主题与交互收口完成（提交 `3db0711`、`348cb55`）：
  - 浅色三层表面对齐：`--rail #f4f4f5`、`--bg/surface #ffffff`、
    `--raised/surface-raised #f8f8fa`、`--hover/surface-hover #eceef1`；
    边框 `rgba(0,0,0,0.08)` / `rgba(0,0,0,0.15)`，正文 `#18181b`，次级
    `#63636e`。深色 `--line-strong` 同步到 0.15。
  - 禁用态统一 `--disabled-text #5f5f68` / `--disabled-bg #eceef1`（5.44:1），
    icon/button/inspector/composer 不再用透明度压低可读性；危险/成功/警告
    文本在浅色底均 ≥ 4.5:1。`components.css` 主题颜色字面量为 0。
  - xterm 终端继续读取 `--xterm-*`，`terminalTheme()` 随 Light/Dark 返回
    `#fbfbfc/#1f1f24` 与 `#111111/#d7d7d7`；主题切换只重绘终端，不重启 PTY。
  - 首屏 `index.html` 与 `applyThemeMode()` 的 `theme-color`/inline background
    对齐 `#ffffff`；主题偏好仍是 `codex.prefs.theme`，默认 `system`。
  - 3 个交互回归确认：空态 `Open terminal` 禁用并给 tooltip；`Show Changes`
    在无活动会话或辅栏关闭时 `aria-pressed=false` 且无 `.is-active`；
    `Set up this computer` 后自动探测一次 CLI。
  - 验证：`npm run typecheck`、`npm test` 683/683、`npm run build`（主包
    347.30 kB，无 >500 kB 警告）；Playwright Light/Dark 1440×900 与 390×844
    截图位于 `artifacts/light-theme-interactions-20261202/`，无白底白字、
    无残留暗色块、无横向溢出。CI Linux + Windows 双绿：run `46934425103`。
  - 顺带修复 `server/test/api.test.ts` 的 Claude fixture cwd 使用 Windows
    绝对路径导致 Linux CI 400/409 断言漂移；改为按平台选择不存在绝对路径。
  - Issue #18 / Project `Done`；阶段 2 #19 保持 Backlog，等待用户指令。

- 2026-12-03 三阶段规划与 GitHub 跟踪（docs-only，未修改业务源码）：
  - 阶段 1 / WP2.7：浅色 `System / Light / Dark`、语义 token、终端主题、空态
    `Open terminal`、`Show Changes` 假激活、配置本机 Host 后自动 CLI 探测。
    实现已随 0.1.30 落地，工作包保留 Ready，等待按清单正式复核后关闭。
  - 阶段 2 / WP3.7：Gateway Adapter 层通用 `AcpProviderAdapter`，local stdio +
    SSH 远端 stdio；首批 `agy acp`，再预留 Gemini CLI / OpenCode / Cursor CLI /
    Copilot CLI / `claude-agent-acp`。Codex 原生 `app-server` 链路不变。
  - 阶段 3 / WP8.8：显式 `recoverAbandonedDelegationRuntimeRuns()` /
    `stopDelegationSupervisor()`，单一 `delegation_runtime_runs` 真源，拆出
    `db/delegations.ts`；Gateway 托管 `codex exec`、Worker Tab、`result.md`、
    预算熔断、上下文水位与成本归因；不做自定义 Handoff。
  - 新增 [ADR 0017](adr/0017-acp-adapter-and-gateway-worker-dispatch.md)；
    `docs/development-plan.md` 增加 WP2.7 / WP3.7 / WP8.8 及可量化验收。
  - GitHub：#18（WP2.7 Ready）、#19（WP3.7 Backlog）、#20（WP8.8 Backlog）；
    父 Issue #3 / #4 / #9 同步链接。Project 看板按 Ready / Backlog / Backlog 排期。

- 2026-12-03 Windows 0.1.30 最终安装态验收（未修改产品代码；本轮仅更新 docs）：
  - MSI 54,223,128 B，SHA-256 `8aa04780f36f647e71ecea0b64fb7fd6468a96d67fc0f038d4f00d201abf13a2`；
    0.1.29 → 0.1.30 静默覆盖升级 exit 0，Program Files 路径不变，
    ProductCode `{2C974FF5-…}` State 5，旧 ProductCode State -1。
  - 升级前后生产 profile 633 文件 / 81,551,733 B / SHA
    `f18d6b21…a129` 不变。首启与验收后 640 文件 / 82,065,154 B / SHA
    `53ef70b1…332c`，增长来自正常日志与缓存。
  - 0.1.30 60 s 性能窗口：idle 会话 Gateway 0.052 % 单核 / 68 MB、
    managed app-server 0.130 % / 66 MB、WebView 1.771 % / 628 MB；
    rollout reads=0、SSE=1。running fixture 只做增量追加：
    readCount=21、fullReparses=0、incrementalAppends=21、maxAppendMs=20，
    `runningIncrementalPassed=true`；全部窗口 pageErrors=[]。
  - 安装版交叉复核 60.1 s：App 0.16 % / 32 MB、Gateway 0.08 % / 81 MB、
    app-server 0.21 % / 62 MB、WebView 1.69 % / 606 MB；
    gateway.log 为 0 rollout、25 次廉价 timeline（5–10 ms）。
  - 默认中文 `zh-CN`；Appearance 提供主题“跟随系统/浅色/深色”和语言
    “中文/English”；Projects 默认、Sessions 切换；真实会话显示 35 个
    “运行了命令”卡片；归档/恢复 PATCH 均 200；Terminal CWD
    `C:\Projects\AI创作`；SSH 入口“从 SSH 配置导入”可见。
  - 1440×900 / 390×844 中文浅色/深色截图存入
    `artifacts/windows-0.1.30-20261202/screenshots/installed-*.png`。
    UIA Settings → Diagnostics → Quit app exit 0，8060 释放约 6.4 s，无残留；
    结束时 0.1.30 已安装未运行。

- 2026-12-02 用户真机反馈修复与功能补齐（提交 `e6e8abf`、`63e309c`、`4b99862`、
  `b00684d`、`f554d01`、`2b41ef6`、`c7af351`、`6f5e64d`、`d50d491`、`f986a42`）：
  - P0 会话闪屏：`ConsoleView` transcript effect 依赖 `sessionsByHost`，流内更新索引导致
    循环 reset/重开 SSE；0.1.28 单会话重复 rollout 13,983 次。改为稳定 stream key
    + known session registry + 过滤索引合并；隔离实测首次打开 1 条 SSE，索引刷新不重建。
  - 服务器热路径：SSE `fresh:true` 每次重读整段 rollout；新增 rollout 增量缓存
    （size+mtime+inode，append 从 offset-64B 增量读），24 tick 合成 23.7MB rollout：
    settled 1 次解析、running 只读追加行，CPU 84ms/tick → 0.7–2.6ms/tick；0.1.29
    idle 会话 60s 0 rollout、9 timeline、Gateway 0.29% 单核/83MB。
  - Terminal：local session cwd 允许 Host home 或 verified Workspace 内已存在目录；
    SSH 仍要求 verified mapping；错误区分 path_unverified/outside/offline。
  - Host 导入：读取本地 SSH config 普通别名（跳过 Host *），只引用 key 路径不读私钥；
    Settings/HostDialog 多选导入。
  - 项目导入：`POST /api/projects/import` 事务创建 Logical Project/Workspace，复用未归组
    Workspace、冲突 409；Rail 默认 Projects、Sessions 兼容视图、零会话项目保留、
    未导入计数。
  - i18n：1075 keys zh/en，默认中文，Appearance 语言切换与持久化；审计 0 裸文案。
  - 浅色主题：System/Light/Dark，102 token，components.css 166 个颜色字面量清零；
    xterm 跟随；Open terminal 空态禁用、Show Changes 假激活修复、Set up 自动 CLI 探测。
  - 工具使用：真实 rollout `function_call`/output 按 call_id 配对，新增“运行了命令”
    卡片、MCP/custom/web/tool search、每 turn 折叠；真实 fixture 23 张卡片 smoke。
  - Web service 文案解释“映射已在 Host 运行的端口，不启动服务”。
  - 验证：`npm test` 680/680、typecheck、build；定向 i18n/theme/tool-usage/
    session-stream/session-cache 测试与 smoke；0.1.30 构建、安装态性能/UI 验收完成。
- 2026-12-02 Windows 0.1.29 候选构建（起始 HEAD `f554d01`；构建期间另一进程
- 2026-12-02 Windows 0.1.29 候选构建（起始 HEAD `f554d01`；构建期间另一进程
  提交了仅版本元数据的 `21392b0`，本任务未 commit/push）：
  - 版本 0.1.28 → 0.1.29 六处一致；prepare 断言 5/5；`npm test` 648/648；
    typecheck；删除生成产物后 web/dist 24 文件、主 chunk 215.97 kB。
  - MSI 54,149,352 B `1a6d91d2…9331fd`、NSIS 33,441,617 B
    `57d89190…dcdb1f00`，均 unsigned；安装包 14/14（端口 24441，version
    0.1.29）；T1 生命周期 13/13（端口 25338）；payload 与 web/dist 24/24
    字节一致；生产 profile 723 项未增删。
  - 会话流循环：0.1.28 单会话重复 rollout 13,983 次；0.1.29 打开 idle 会话后
    60 s 内 0 次 rollout、9 次 timeline（8 s 快照节奏）、1 条 SSE 连接，
    Gateway 0.29 % 单核、峰值 83 MB。运行中的长会话仍按 2.5 s 重读 rollout
    （60 s 16 次、38 % 单核、1.5 GB private 峰值），属实时更新残余成本；
    疑似索引刷新重建已消失，但“每会话只读一次”并未字面达成。
  - UIA Settings → Diagnostics → Quit exit 0、端口释放无残留；未注册安装、
    未跑 NSIS。打包后另一进程在 20:18-20:24 修改了 web 文件，未进入本候选。
    证据 `artifacts/windows-0.1.29-20261202/`。
- 2026-12-02 UI 收口（提交 `abea33c`、`dac1147`）：
  - Rail 顶部审批图标移除，统一到 WorkspaceHeader 徽标；桌面 Header Settings
    移除，统一到侧栏 Host 状态条；移动/折叠态保留唯一回退入口。
  - Settings 分组标题精简为 Hosts & CLIs / Projects / Appearance / Diagnostics /
    Security，左栏 196px 完整展示无省略；`<title>` 改为 AI Agent Workspace；
    ApprovalInbox 主行只显示 Host 名，UUID 移入 tooltip。
  - 抽出 WorkspaceOnboardingCard，ConsoleView 2391 → 2334 行。
  - 真实 WebView 发现 `updateSessionState` 被 `jsonBody()` 覆盖成 POST 导致
    `/api/sessions/state` 404；修复为先展开 body 再设 PATCH，并加回归测试。
  - 验证：typecheck、626/626、build（主 chunk 209 kB 无警告）、1440/390 截图、
    Settings 标题完整、移动入口可达；0.1.28 MSI 56,415,036 B，payload 与干净
    web/dist 23/23 字节一致；prepare 脚本先清理旧 gateway assets，消除 orphan chunk。
- 2026-12-02 Paseo 风格 UI 重塑三切片（提交 `3c07859`、`75f9097`、`c4718f5`、
  `0dbe23a`、`aa35150`）：
  - 切片 1：三层中性暗色表面、1px 低对比边框、禁用按钮 5.23:1、SetupView `/v`
    正则转义、LoginView 标题统一、三个弹层 Escape 焦点、offline/CLI-missing Host
    不计入 loaded/不标 Recommended。
  - 切片 2：workspaceTabs reducer + useWorkspaceTabs（canonical ID、容量、closed 12、
    user-bound 持久化、validity、快捷键）；40px Header + 36px 横向 Tab、≤640 下拉、
    终端关闭先 stop、Service Preview Tab、Rail 树形化、Composer 卡片化与三步引导。
    smoke 验证 3 tabs/单一 SSE/reload 恢复/dormant 回退/终端 DELETE。
  - 切片 3：Settings 五分组；配对/Remote/Labs/Users 收进 Security；配对说明语义去重；
    7 对话框懒加载 + LazyPanel；Vite manualChunks 后主 chunk 570.58 → 209 kB。
  - 真实 WebView 发现 `updateSessionState` 被 `jsonBody()` 覆盖成 POST 导致 `/api/sessions/state` 404；修复为先展开 body 再设 `method: PATCH`，并加回归测试；全量 625/625。
  - flaky heartbeat 测试改 fake clock 手动 tick。
  - 边界：Paseo 命令面板未实现；Service path-prefix 仍只 handoff；Ctrl+W/T 浏览器
    保留需 Tauri 验收；LazyPanel 构建产物缺失时 Retry 仍失败。
- 2026-12-02 Daily Driver 交付波次（提交 `7600377`、`4d8218f`、`dbb926b`、`810ac1d`、
  `6f6f1e3`）：
  - 底座：HTTP gzip/multipart 与 Agent WS gz 帧统一 32 MiB 上限，超限 413/丢弃帧；
    gunzip `maxOutputLength`；WS heartbeat 检查 `readyState`、close/error 清理并 unref。
  - CI：Linux 与 windows-latest 都执行 `cargo test --lib`（Windows 用 manifest wrapper
    解决 TaskDialogIndirect 加载失败，13/13 真实通过）；CI 连续两次 success。
  - Diagnostics：Settings 显示 App/Gateway 版本、phase、URL、日志目录，提供 Restart
    Gateway、Open logs、Quit app（二次确认）；`quit_app` 触发 RunEvent::Exit，
    Gateway graceful stop。T1 WebView 的真实 UIA 点击验证：app exit 0、
    `Gateway stopped`、8060 释放、无残留。
  - Local CLI：Diagnostics 汇总本机 Codex/Claude/AGY availability/version/loginStatus，
    missing/unauthenticated/unknown 给出可操作文案；Check again 强制刷新，首读用缓存。
  - 实验能力收敛：`Delegate task` 从 rail 移到 Settings → Labs，文案明确 review-only；
    Config inventory 仅留在 HostDialog；主流程不再出现必 409 的入口。
  - 安装路径根因修复：WiX AppSearch 读取 HKCU 遗留无名 InstallDir，卸载器只清命名值；
    已清理并重装到 `C:\Program Files\AI Agent Workspace`。
  - 0.1.23：MSI 126,806,940 B SHA-256
    `6b88d14312d6c40a44d4c9726a2cdfc8313364fe0c038923c3bb9de4d97bf60d`；
    NSIS 58,614,657 B SHA-256
    `77b202dce0495d66527cf285610c6b0a85fb5148829659fc4d20f3f4d9255481`；
    安装包 14/14、T1 lifecycle 13/13、MSI payload 与 web/dist 421/421 字节一致。
  - 已知缺陷：自定义 `AI_AGENT_WORKSPACE_PORT` 时 Tauri capability 仍只允许 8060/5173，
    桌面命令会不可用；生产 8060 正常。托盘菜单 Quit 仍无自动化证据。
- 2026-12-02 Daily Driver 安装闭环（0.1.23）：
  - 静默升级 exit 0；旧 ProductCode `{A6C83BE1...}` 移除，新 `{42D5BEBA...}` State 5，
    UpgradeCode `{2718213F...}` 相同，WIX_UPGRADE_DETECTED + RemoveExistingProducts。
  - 安装目录 `C:\Program Files\AI Agent Workspace`，File/ProductVersion 0.1.23，
    5776 文件；升级前后用户数据均 586 文件、SHA `c5b282f1...7713`。
  - 首启：App 139972 / Gateway 155056，health 200，setup-status required=false，
    WebView2 版本 0.1.23；Diagnostics 显示 Codex `available · v0.171.0-alpha.13.2 ·
    login unknown`、Claude/AGY `not configured`。
  - Settings → Diagnostics → Quit app UIA 实际点击：App exit 0、Gateway stopped、
    8060 释放、约 4.9s、无残留进程，未强杀。
  - 最终用户数据 595 文件 59,137,714 B（正常日志/缓存增长），安装未重置。
- 2026-12-02 托盘菜单 Quit 真机验收（0.1.23 安装版）：
  - 托盘按钮 UIA `AutomationId=NotifyItemIcon`，位于隐藏图标溢出窗；右键打开
    Win32 `#32768` 菜单，UIA 读到 Approval inbox / Activity / Open / Quit 四项。
  - 真实鼠标点击 `Quit`：`gateway.log` 只追加 `Gateway stopped`（+0.46s），
    8060 拒连 +2.44s，App 进程消失 +2.52s，App/Gateway/WebView2 残留均为 0；
    全程未使用 Stop-Process。
  - 两次通过（手工链路 + 脚本一体化链路）；证据 `artifacts/tray-quit-20261202/`
    （report.md、run3.log、菜单截图、脚本）。
  - 边界：纯键盘选择未成功，依赖 UIA 菜单项坐标点击；未覆盖审批/owner/SSH
    生命周期中的退出；NSIS 运行态与全新用户/VM 首启仍未验收。
- 2026-12-02 Codex API key 认证分类修复（提交 `b87d57b`）：
  - `codex login status` 实际输出 `API key configured - sk-...`，原 probe 分类为
    unknown，Diagnostics 误报未登录。现在大小写/前缀兼容地把 `API key configured`
    且 exit 0 分类为 authenticated；负向文案优先，exit 非 0 仍 unknown；裸 exit 0
    仍 unknown。
  - 测试覆盖 stdout/stderr、混合大小写、`-` 前缀、exit 非 0 与 key 泄漏断言；
    真机 probe 返回 authenticated，序列化结果不含 `sk-`/原始输出。
  - `npm test` 594/594；UI 文案 `Signed in, or using a configured API key...`，
    不显示 key。0.1.24 正在构建。
- 2026-12-02 安装态 Codex CLI 解析修复（提交 `821f258`）：
  - 真机首启后 Host `win` 报 `codex app-server failed: spawn codex ENOENT`、
    `/api/sessions` warning。根因：安装态 Explorer PATH 只提供 npm 的
    `codex.cmd`/`codex.ps1`，Node `spawn("codex")` 不执行 `.cmd`；开发 shell
    额外有真实 `codex.exe`。
  - `resolveGatewayCodexBinary` 在 Windows 回退搜索 WindowsApps 别名、npm 目录、
    `~/.codex/bin` 与 `Program Files\WindowsApps\OpenAI.Codex_*\app\resources\codex.exe`，
    按版本排序取可用 exe，明确拒绝 `.cmd/.ps1`。`openLocalManaged` 用绝对路径
    spawn，失败返回可操作错误；SSH 仍使用远端 `codexBin`。
  - 真实机器 PATH 仅 npm 时解析到 Codex `0.171.0-alpha.13.2` 打包 exe；
    `npm test` 600/600。
  - 0.1.25 安装态复现：PATH 仅 npm 的 T1 环境 Host `win` 返回 60 条真实
    Codex sessions、`warnings=null`；Diagnostics 显示
    `Codex available · v0.171.0-alpha.13.2 · signed in`。MSI 127,502,207 B
    SHA-256 `8567fac442ec4ccd5db03249a733b1815b5e8a89aefc40829626fb0c1fbf86f0`，
    安装包 14/14、T1 lifecycle 13/13、payload 423/423。
  - 生产安装已升级到 0.1.25（Program Files），升级前后用户数据不变；真机
    `/api/sessions?limit=5` 返回 5 条、warnings 空，UI “100 sessions loaded
    across 1 loaded host”，不再出现 `win` 加载失败。Diagnostics
    `Codex available · v0.172.0 · signed in`（Host `codexBin` 指向 npm 0.172；
    默认解析器仍会优先 WindowsApps 0.171 包）。Settings Quit 优雅退出 exit 0、
    Gateway stopped、8060 释放、无残留。
  - Daily Driver 辅助验收 5/5：启动 health 0.1.25；第二次启动 exit 0 单实例；
    Ctrl+Shift+Space 打开 Quick Compose、Esc 隐藏；Restart Gateway 后 PID 更替、
    health 200、UI 重载仍 100 sessions 无 warning；Settings Quit 无残留。
    证据 `artifacts/daily-driver-aux-20261202/`。
- 2026-12-02 0.1.22 候选与 CI 稳定化（提交 `9603d72`、`a9f1ddc`）：
  - Windows 0.1.22：MSI 124,871,582 B SHA-256
    `0c5a38f82958a1da5335c52aab996b94bda65875116e7fa1e22fcb12828e943c`；
    NSIS 57,618,407 B SHA-256
    `861512ee46c01abe06a4334a76b3010507078bd80e2c196fd821b266ed2099c6`；
    unsigned，位于 `artifacts/windows-0.1.22-20261202/`。安装包 14/14、T1
    lifecycle 13/13、MSI payload 与 web/dist 410/410 文件字节一致。
  - CI 首跑（ubuntu）暴露 3 处平台假设，已改为环境感知：Windows 路径断言按平台；
    Codex CLI 缺失时 probe 断言 200 + `cli-missing`，不伪造会话；SSH terminal
    测试用平台合法 `codex` stub 覆盖真实解析分支。本地 569/569。
  - 仍未做注册式安装/托盘 Quit/NSIS；`ConsoleView` 仍 2142 行/48 useState，
    `db.ts` 仍 2579 行、类型按域拆分与 `attention.rs` 拆分留在后续切片。
- 2026-12-02 P0/P1 工程整改（提交 `ac55fca`、`0dbadf5`、`00b9f6c`、`9337aea`、
  `e92d5d6`、`cdcdb0f`、`202eeef`）：
  - CI 与测试发现：新增 `.github/workflows/ci.yml` 与 `scripts/run-tests.mjs`，
    自动扫描 87 个测试文件（原 package.json 硬编码 80 个，补回
    `subagent-scheduler`、`host-dialog-telemetry`、`host-overlay`），`npm test`
    569/569。CI 跑 typecheck/test/build + `cargo check`，不跑注册安装/凭据/WSL。
  - 文档瘦身：`docs/progress.md` 2260 -> 435 行，历史按 11/12 月归档到
    `docs/archive/`；`development-plan.md` 第 4 行千字状态串改为紧凑状态块；
    AGENTS.md/README 当前状态同步；ADR 重复 `0003` 改为 `0003a` 并修引用。
  - 空 catch 治理：`host-connection.ts`、`db.ts`、`claude.ts`、`memoryWrite.ts`
    关键清理/IO/协议错误改为结构化诊断，保留 intentional ignore 注释；新增 5 项
    可观测测试，日志不含密钥或 workspace 原文。
  - `web/src/lib/api.ts` 1945 -> 37 行 barrel，按 auth/hosts/sessions/providers/
    delegations/memory/services/terminal/media 拆分，89 个方法逐字等价；新增结构测试。
  - `server/src/db.ts` 3511 -> 2579 行，迁出 schema/core/hosts（schema 450、
    hosts 485、core 66），启动迁移幂等；新增 db split 结构测试。
  - `ConsoleView.tsx` 2318 -> 2142 行，`useState` 59 -> 48，抽出
    `useHostsData`/`useSessionIndex`，保留 220ms debounce、partial-index 旧行与错误文案。
  - 未做：`ConsoleView` 剩余状态、API 类型按域再拆、Rust attention.rs 拆分、
    真实注册安装验收；0.1.22 构建中。
- 2026-12-02 Codex SSH 终端 HTTP/WS 闭环、跨项目记忆索引与设备身份 ADR（提交
  `ec2b373`、`89770f9`、`163ebed`，已推送）：
  - 新增 `scripts/smoke-codex-ssh-terminal-http.mjs`：隔离 WSL sshd + 远端
    app-server + 独立 Gateway，通过 HTTP 建用户/Host/Workspace/session/terminal，
    走鉴权终端 WebSocket 输入 `/`、`status` 和 Enter 读 TUI 输出；断线收到 `exit`，
    重开成功，DELETE 释放 TUI/spawn 目录，优雅关闭回收隧道与远端 app-server；
    `production8060Listeners=[]`、`defaultCredentialsTouched=false`。
  - 该 smoke 抓出并修复两个真实 bug：SSH 断线后新 app-server thread 为
    `notLoaded`，直接 reopen 502，现在仅在该错误下先 `thread/resume` 再复核 owner；
    Windows DELETE 同步删 spawn 目录时 conhost 仍占用 cwd，改为首次同步后有界
    异步重试（6 × 250ms）。
  - WP10.2 跨项目记忆索引：`GET /api/memory/index` 只读当前用户、enabled Host、
    verified Workspace 的 `PROJECT_MEMORY.md`；最多 32 Workspace、每 Workspace 40 条、
    全局 120 条、文档 64 KiB、摘要 200 字符；不读默认 HOME、不遍历任意目录、
    不返回全文、不写文件；未验证/disabled/WS/Agent 跳过，单 Workspace 失败标
    `error` 而非空。UI Settings 增加 Memory index 搜索视图。
  - ADR 0016 设备身份与配对合同：Ed25519/X25519 私钥只存 OS 密钥库，Hub 只存公钥与
    fingerprint；单次 code 只创建 pending request，owner 按 fingerprint + scope
    显式批准；Tauri IPC 仅 loopback；D0/D1 切片，不含 SecretBundle。
  - 验证：`npm test` 536/536、`npm run typecheck`、`memory-index` 8/8、
    `smoke:codex-ssh-terminal-http` 连续两次通过、`smoke:providers` 通过。
  - 边界：强杀 Gateway/断电不保证清理远端 app-server；DELETE 保留 Host 级隧道；
    记忆索引只做读取与搜索，不做用户级 `MEMORY.md`；设备身份仅合同与 ADR，
    尚无代码实现。
- 2026-12-02 Windows 0.1.20 最终候选（提交 `720a804`，已推送）：
  - 干净源码窗口构建：HEAD `9577c8c`，tracked diff 指纹构建前后一致
    `d4560bbc...`，MSI payload 403 个文件与 `web/dist` 字节一致。
  - MSI 123,214,324 B，SHA-256
    `12180c771e28e26822fe3ed96d6bd7a502031cf2c74ba2869c3c36e71f97a908`；
    NSIS 57,086,971 B，SHA-256
    `66c51490a19921fa9b09d947b9b41644387dc9479bfcb95d394cd3cf5193eb6d`；
    unsigned，位于本机忽略目录 `artifacts/windows-0.1.20-20261202/`。
  - 安装包隔离验收 14/14（隔离端口 26103，版本 0.1.20，Graceful shutdown，
    临时目录清理，8060 前后不可达）；T1 生命周期 13/13（端口 26358，
    托盘/热键/单实例/强杀回收，生产 profile 625 项摘要不变）。
  - 本候选包含：Codex SSH PTY、Claude SSH PTY 硬化、委派入口与兼容性/焦点修复、
    Host config inventory、nativeInput 能力描述、项目记忆确认写入与竞态硬化、
    PWA 壳、UI 权限可达与触控/标题/metadata 修复、归档与索引错误态、Quick Compose
    焦点。验证：`npm test` 536/536、typecheck、build、全部定向 smoke 测试。
  - 仍未验收：注册式 MSI 安装/升级/卸载、NSIS 运行态、已安装 App 桌面首启、
    托盘 Quit 人工点击、签名包、全新用户/VM；Codex SSH PTY 未走 Gateway HTTP
    浏览器终端 WebSocket，真实审批重放与强杀远端 app-server HUP 未验收。
- 2026-12-02 并行波次：PWA、安全硬化、配置 inventory、Codex SSH PTY 与 UI 修复（提交
  `6892b74`、`5a43b0b`、`49839f9`、`2df6079`、`aa2adfe`、`d025644`、`43ddd99`、
  `4907808`，已推送）：
  - PWA：manifest（standalone、192/256/512 图标）、最小 service worker 仅缓存应用壳
    与静态资源；`/api`、`/svc`、`/auth`、`/media`、`/hmr`、`/ws` 直接放行；离线
    重载显示 `The Gateway is unreachable...`，不伪造数据。生产构建注册 SW，开发模式
    不注册。安装需 HTTPS 或浏览器认可的 loopback。
  - 安全硬化：memory apply 增加远端 `cd -P` realpath 校验、本地/SSH 写入前 baseline
    CAS、O_EXCL 跨进程锁（5s 超时/60s stale 回收）、稳定错误码；Claude SSH 重连
    single-flight、清理预算 23s、`pid_file_missing/incomplete/unverified` 可观测、
    DELETE 未确认返回 409、SSH 子进程最小环境白名单（保留 ProgramData 等必要项）。
  - 委派：UI 只列目标 Host 支持的 Provider；服务端 `provider_not_supported` 409；
    调度投影使用实际 targetProvider 并显式 blocked；modal 打开聚焦、Escape 关闭、
    Tab 圈定、关闭返还焦点；Source Agent 必须显式选择。
  - 配置 inventory：`GET /api/hosts/:id/config/inventory` 与 Host
    `configRevision`；字段分级 syncable/reference/local-only/authorization；默认零
    stat/零 SSH/不读 auth.json，`validate=1` 才做有界只读检查；Settings/HostDialog
    展示 revision、路径状态、probe 摘要与未知字段。
  - Codex SSH PTY（切片 A）：远端 loopback app-server + SSH local forward +
    Gateway 本地 node-pty TUI；明文 token 不进远端，版本不一致/未 managed/offline/
    disabled 全部 fail closed。PTY 退出后重开重新获取 target/port/token/版本/
    Workspace 并原子替换；SSH 终端常驻提示 `@` 文件来自 Gateway 本机；对外响应
    省略临时 cwd、错误脱敏；版本解析严格化。
  - UI：390px 权限 chip 恢复可达（34px 图标/44px 触控 + 4 项菜单）；粗指针 header
    44px；桌面 rail 空态收敛为单行，主区保留行动入口；移动 header 次要动作进
    overflow 菜单，标题最小 96px；session metadata 分主/次并允许换行。
  - ADR：[0014 Codex SSH PTY 拓扑](adr/0014-codex-ssh-pty-topology.md)、
    [0015 CLI Profile/SecretBundle 同步边界](adr/0015-cli-profile-secret-sync-boundary.md)。
  - 验证：`npm test` 536/536、`npm run typecheck`、`npm run build`、
    `smoke:providers`（1440/390/820 touch 与权限位）、`smoke:host-dialog`、
    `smoke:delegation-review`、`smoke:claude-ssh-terminal`、`smoke:codex-ssh-terminal`
    （真实 WSL sshd + 远端 app-server + Gateway TUI attach，0.172.0）与
    `web/test/pwa.test.ts` 8/8 通过。
  - 边界：PWA 推送/离线数据未做；Codex SSH PTY 未走 Gateway HTTP 浏览器终端
    WebSocket，真实审批重放/owner 竞争未验收，强杀不清理远端 app-server；SSH
    Claude 未确认真实账号；SecretBundle/设备身份未实现（ADR 0015 仅合同）；
    `delegationApply` 仍有 local-kind 遗留条件；UI 未做真实超长标题与
    Windows 125%/150% 缩放验收。
- 2026-12-02 Windows 0.1.19 可试用候选（提交 `52fb1cf`，已推送）：
  - 从 `63d2e64` + 版本元数据构建，MSI 与 T1 变体在同一源码窗口内完成，web chunk
    字节级一致。产物在本机忽略目录 `artifacts/windows-0.1.19-20261202/`：
    MSI 119,709,848 B，SHA-256
    `2ae86f414e4ffdd4ef4c624350e596cf744049693dac8a5aaff6ab33adfeaec7`；
    NSIS 55,744,514 B，SHA-256
    `847c0b8478244dbee98f0ee657bfe115857f8c2a6e295e927f2ed21b2c7cb65b`；
    均为 unsigned，未注册安装、未启动已安装 App。
  - 安装包隔离验收 14/14：版本一致性、payload、文件版本、隔离 Gateway health
    `0.1.19`、setup required、静态资源、Edge 首启无 pageerror、优雅退出、端口释放、
    临时目录清理；端口 20465，8060 前后不可达。
  - T1 生命周期验收 13/13：托盘/热键窗口、单实例转发、强杀后 WebView2/Gateway
    回收、端口 25835 释放、生产 profile 625 项摘要不变；T1 exe SHA-256
    `4e95499acb2c18e1e0d567f77c22ca1c2b7c6b6b59e9dbe32f95cca407221035`。
  - 本候选包含：SSH Claude PTY、委派创建入口与 taskPrompt、nativeInput 能力描述、
    项目记忆确认写入、归档/索引错误态与 Quick Compose 焦点修复、UI 第二轮。
  - 构建后安全审阅发现的 SSH/memory 竞态修复仍在进行，未进入本候选；因此本包可用，
    但不含后续硬化。托盘 Quit、注册式安装/升级/卸载、NSIS 运行态仍未验收。
- 2026-12-02 WP10.4 用户确认后的项目记忆写入（提交 `63d2e64`，已推送）：
  - 新增 `server/src/memoryWrite.ts`：只允许写 `PROJECT_MEMORY.md`；`AGENTS.md`
    返回 `403 memory_rules_immutable`；要求 verified Workspace root、Host enabled、
    非符号链接目标；`baselineHash` 必须等于 diff-intent 返回的哈希（或 `missing`），
    过期或并发变化返回 `409 baseline_mismatch`。本地用同目录临时文件 + fsync +
    rename；SSH 用远端 sha256 校验 + 临时文件 + `mv`，失败清理临时文件。
  - 确认合同：`POST /api/workspaces/:id/memory/apply` 接收
    `{ document, content, baselineHash }`；diff-intent 继续拒绝写入并返回
    `baseline.state/hash`、`proposedHash`、`applyEndpoint`；同一 Workspace 的写入
    串行化，重复/并发确认只有一个成功。审计返回旧/新 hash、旧/新字节数、
    `entryCount`、`diagnosticCount`，不跨 Workspace 读写。
  - UI：Workspace Settings 的 memory 面板增加草稿、Diff 预览、显式 Apply 和
    二次确认文案；预览阶段文件不变，确认后才写入并显示 `applied` 审计。
  - 验证：`npm test` 496/496、`npm run typecheck`、`npm run build:web`、
    `memory-scope` 11/11、`api` 路由集成、`api-client` 10/10，以及浏览器
    Playwright smoke（预览不写、Apply 二次确认、Confirm 后写入）通过。
  - 边界：既有 `PROJECT_MEMORY.md` 超过 1 MiB 时 baseline 不可用并拒绝写入；
    SSH 极端断链可能残留 `.PROJECT_MEMORY.md.apply.*` 临时文件，但目标文件不会被
    半写覆盖；未做跨项目用户级 `MEMORY.md` 索引，也未做自动记忆提议。
- 2026-12-02 SSH Claude PTY 与委派创建入口（提交 `6eadce7`、`ef3b201`，已推送）：
  - Claude SSH 原生续接：`ssh -tt` 远端 `sh -c` 在已验证 canonical cwd 内执行
    `claude --resume <nativeId>`，只转发原始字节；前置为 Host enabled、kind=ssh、
    显式 Host `claudeBin`、transcript 能找到该 native session、verified Workspace
    映射。local 仍允许 `CODEX_HUB_CLAUDE_BIN` 回退，SSH 不继承 Gateway env。
    `input-ack` 仅表示写入 SSH stdin，不代表 turn 完成。
  - 远端回收：关闭 SSH 子进程触发 HUP；随后以唯一 `/tmp/aiaw-claude-pty-*` PID
    文件、进程 argv 同时匹配 binary 与 `--resume <nativeId>` 才 `TERM`，短暂等待
    后仍匹配才 `KILL`；DELETE 等待回收，Gateway shutdown 有界等待。
  - Provider descriptor 对 SSH Claude 只在显式 `claudeBin` 时声明
    `terminal=supported` / `nativeInput=native-pty`；HostDialog 可为 SSH Host
    配置远端 Claude binary。
  - 委派入口：rail 头部新增 `Delegate task`，`DelegationComposeDialog` 选择
    source Agent、目标 Host/verified Workspace/Provider、任务文本、permission、
    acceptanceProfiles；提交后直接进入 `DelegationReviewDialog`。`POST
    /api/delegations` 新增可选 `taskPrompt`（32k 上限，幂等 DB 迁移），仅作为
    评审元数据；runtime start 仍必须提交自己的 taskPrompt，不因计划文本隐式执行。
  - 验证：`npm test` 491/491、`npm run typecheck`、`npm run build`、
    `smoke:claude-terminal`（local，`realClaude=false`）、
    `smoke:claude-ssh-terminal`（真实 WSL sshd + `ssh -tt`；sshTty/resume/reconnect/
    disconnectCleanup/deleteCleanup/transcriptWritten=true，
    gatewaySecretsReachedRemote=false）、`smoke:delegation-review`（桌面创建计划 +
    移动端布局）通过。
  - 边界：远端 resize 是显式 no-op（`ssh -tt` 无独立 resize 通道）；回收是
    best-effort，SSH 不可达或 Host 禁用时主要依赖远端 HUP，机器断电/Gateway 强杀
    未覆盖；未使用真实 Claude 账号，不证明真实模型行为；委派仍是 review-only，
    不启动 Provider、不创建 Worktree、不执行 acceptance；Codex SSH PTY 未完成。
- 2026-12-02 WP3.4 原生 `/`、`@` 通道与结构化 Composer 分离（提交 `8e95795`，已推送）：
  - `ProviderCapabilityDescriptor` 新增 `nativeInput.slash/mention`，取值
    `native-pty | native-transcript | unsupported | unknown`；它描述 Provider
    自身语法所在的通道，`capabilities.slash/mention` 继续只描述工作台结构化输入。
  - 能力矩阵：Codex 结构化 Composer `unsupported`（app-server `turn/start` 不解析
    TUI slash 或 mention），Codex 本机 TUI `native-pty`（`codexTerminal.ts` +
    PTY smoke），Codex SSH/WS/Agent `unsupported`；Claude 本机配置 `claudeBin`
    的 PTY `native-pty`，SSH/无 binary `unsupported`；AGY stream-json `unknown`
    （仓库内无 CLI 解析 `/`、`@` 的证据）。
  - Composer 继续原样透传行首 `/` 和原生 `@`；`@session` 选择器使用独立 chip，
    不吞掉 Provider 原生 mention。结构化路径不会因存在原生 PTY 而放行 slash，
    避免把 `/model` 之类静默当普通 prompt 发送；拦截原因会指出应在 Provider
    终端运行。
  - 验证：`npm test` 485/485、`npm run typecheck`、`provider-capability` 19 项、
    `server/test/api.test.ts` 与 `npm run smoke:providers` 通过。
  - 边界：Codex/Claude SSH PTY 仍未实现；AGY 原生解析未验证；工作台尚无把
    slash 草稿一键路由到 Provider 终端的交互，本轮只保证能力描述与透传不被吞。
- 2026-12-02 Windows 0.1.17 候选、真实 Tauri 生命周期验收与日常可用性修复（提交
  `dea335f`、`61ee66d`、`8fc4192`，已推送）：
  - Windows `0.1.17` 候选已构建并通过隔离验收，产物在本机忽略目录
    `artifacts/windows-0.1.17-20261201/`：MSI 116,847,611 B，SHA-256
    `e25c0b9be3cecf682018bb527557180babefdb5d087bd09a23eb7819ab962f07`；NSIS
    54,675,880 B，SHA-256
    `f358638e868623b1d6193f3a63e1bcb3e6e29ff89496330cc68c99cf80ac9364`；均为
    unsigned。安装包验收 14/14（版本一致性、payload、文件版本、隔离 Gateway
    health `0.1.17`、setup required、静态资源、Edge 首启无 pageerror、优雅退出、
    端口释放、临时目录清理）；隔离端口 19686，8060 前后均不可达。
  - `scripts/tauri-lifecycle-acceptance.mjs` 在 `0.1.17` T1 变体上实测 13/13：
    identifier/app root 嵌入、Gateway health、tray 与 hotkey 窗口、
    hotkey 归应用占用（1409）、第二实例转发 exit 0、单进程、强制终止后
    WebView2 + Gateway 子进程回收、端口 23995 释放、生产 profile 625 项摘要不变。
    证据 `artifacts/windows-0.1.17-20261201/lifecycle-acceptance.json`，T1 exe
    SHA-256 `68d4b3519c91e79a53ee416e8e5ea40fd9f7c1e17e6a601173742e1f710a0e90`。
  - 验收脚本自身缺陷已修：`processById` 改用 `Get-CimInstance Win32_Process`，
    不再因 `Get-Process` 对已退出 PID 返回 exit 1 而在清理循环中断；修复后
    正式脚本复跑仍为 13/13。
  - 日常可用性修复：归档恢复成功后行立即移出 Archived（Active/Archived 只保留
    各自视图的行）；Hosts 与会话索引加载失败显示 `Hosts unavailable` /
    `Sessions unavailable` 与 Retry，不再误报 `No hosts configured` 或空会话；
    Quick Compose 打开后等待默认会话 capability，可发送时聚焦消息框、不可发送时
    聚焦搜索框，点击结果后在 textarea 启用后再聚焦。
  - 验证：`npm test` 483/483、`npm run typecheck`、`cargo check`、安装包验收
    14/14、T1 lifecycle 13/13、`npm run smoke:providers`（新增 hosts/sessions
    失败恢复场景）与 `npm run smoke:quick-compose`（新增初始焦点断言）通过。
  - 候选包对应源码状态：`dea335f` + `61ee66d`（`BUILD-INFO.txt` 记录的 tracked
    diff fingerprint `af37d16...` 即这两次提交的内容）；`8fc4192` 仅改验收脚本，
    不影响安装包。未注册安装、未启动已安装 App、未执行 NSIS、托盘 Quit 与
    升级/卸载仍未验收；不得称为正式 Release。
- 2026-12-01 Claude 输入回执、UI 第二轮与 Tauri 生命周期验收脚本（提交 `958e2d9`、
  `058e080`、`583b8e7`，已推送）：
  - `server/src/claudeTerminal.ts` 把 WebSocket terminal input 帧处理抽为
    `writeClaudeTerminalInput`：帧 id 必填且 <=100 字符、单帧 <=16 KiB、
    backlog <=256 KiB，原始字符串（含 `\r`、NUL、ESC）直接交给 `IPty.write`；
    成功返回 `input-ack`，进程未运行、write 抛错、非法/超大帧与 backlog 满返回
    `input-error`，失败帧不消耗预算。新增 3 组隔离单测，不 spawn 真实 PTY。
    `web/src/lib/providerCapability.ts` 明确 ack 仅表示字节到达终端，不代表 turn
    完成；Claude `send` 仍为 unsupported，写入口仍是 `terminal`。
  - UI 第二轮：`Active / Archived` 收敛为分段控件（桌面 28px、触控 44px），
    项目/会话层级与折叠权重收敛，rail 搜索 48px、项目头 44px、归档按钮 40px、
    设置 44px 的触控 hitbox；Inspector 标题改为 sentence case、计数 chip、
    摘要独立 surface 与安静空态。截图证据在本机忽略目录
    `artifacts/ui-polish2-20261201/`（1440/390/820 touch、空态与 inspector）。
  - 新增 `scripts/tauri-lifecycle-acceptance.mjs` 与其单测：强制显式隔离变体
    identifier、绝对 app root、非 8060 端口；检查变体元数据、Gateway health、
    tray/hotkey 窗口、单实例转发、强制终止后的 Job Object 回收与端口释放，
    并在前后比对生产 profile 摘要。托盘 Quit 需要人工点击，脚本不伪造。
  - 验证：`npm test` 482/482、`npm run typecheck`、
    `node --test scripts/tauri-lifecycle-acceptance.test.mjs` 7/7、
    `npm run smoke:providers`（1440/390/820 touch、空态、搜索态、索引告警）、
    `npm run smoke:quick-compose` 与 `git diff --check` 通过。
  - 边界：首次全量测试曾出现一次 WSL fixture 冷启动间歇失败
    （`installFixtureSource` 在 45s 处 `exit unknown`），单独重跑与后续全量
    复跑均通过，未修改该夹具；真实 Tauri 运行态（托盘 Quit、强杀回收）
    要等本脚本在新变体上实际执行后才算验收。Windows `0.1.16` 候选包尚未包含
    本轮 UI/Claude 改动，需要重打 `0.1.17`。
- 2026-12-01 Windows 可用性与 UI/会话投影收敛（并行切片，未重打安装包）：
  - `server/src/chatProjection.ts` 现在只在结构化 provenance/kind 明确命中时过滤
    `AGENTS.md`、harness 和 environment 上下文；真实 user/assistant、未知 metadata
    和无 metadata 文本均保留。`rollout` 的 `response_item`/`item_completed` 与
    `mapTurn` 共用该投影，新增 9 项回归。没有用文本猜测删除消息。
  - Windows 托管 Gateway 绑定 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`；正常退出仍走
    Gateway shutdown，强制终止桌面进程时由 Job Object 回收 Gateway 及其派生 CLI。
    `cargo check` 通过，独立 Windows probe 验证关闭最后一个 Job handle 后子进程在
    5 秒内退出。真实 Tauri 强杀和托盘 Quit 尚未重新运行验收。
  - 参考 T3 Code 的项目/会话渐进披露与 Paseo 的低装饰、稳定 hitbox，补充共享 surface
    token、Rail/Transcript/Composer 层级、选中行 accent、空态和移动 coarse-pointer
    触控尺寸；不改会话/API 语义。截图保存在本机忽略目录
    `artifacts/ui-polish-20261201/`。
  - 验证：`npm test` 472/472、`npm run typecheck`、`npm run build`、`cargo check`、
    `npm run smoke:providers`（1440px/390px/820px touch、空工作区、搜索空态、索引
    告警）、`npm run smoke:quick-compose`、`npm run smoke:claude-terminal`、
    `npm run smoke:observer-ui` 和 `git diff --check` 均通过。
  - Windows 可试用候选为 `0.1.16`（MSI SHA-256
    `5ae7ade2b019ffa278ef5855a34da34f042688807fecc2bd06937f21531f8afe`，unsigned，
    隔离验收 14/14）；本地文件位于 `artifacts/windows-0.1.16-20261201/`，未上传仓库。
    边界：app-server timeline/turn/SSE item 没有 rollout provenance 时继续 fail-open，
    不根据文本猜测过滤；正式 MSI 首启、注册式升级/卸载、托盘 Quit 和真实用户 Claude
    会话仍未验收。不把该候选宣称为正式 Release。
- 2026-12-01 WP1.5b 首个会话 loopback synthetic turn → 刷新索引 → 重开回复（隔离
  浏览器验收；非外部模型）：证据 `artifacts/wp15b-firstuse-turn-20261201/`
  （`evidence.json`、`01-setup.png`、`02-workspace-verified.png`、`05-first-turn.png`、
  `06-first-session-indexed.png`、`07-reopened-session.png`、`hub.log`、`harness.mjs`）。
  隔离 Hub `127.0.0.1:6830`、loopback `127.0.0.1:6829/v1/responses`，独立
  `CODEX_HUB_DATA`/`CODEX_HUB_WEB`/`CODEX_HOME` 与 workspace；真实 Codex CLI
  `0.171.0-alpha.13.2`，剥离 `ALL_PROXY`/`HTTPS_PROXY`/`HTTP_PROXY`；loopback
  仅收到 1 次 `POST /v1/responses`，`externalModel=false`。Edge 完成 setup →
  Local Host → logical project → verified Workspace → Codex session → Composer 发送
  `Synthetic first message`；即时帧显示用户消息、`Synthetic loopback reply.` 与
  Idle；重载后 rail 索引 1 条 `Synthetic first message`，点击重开可见回复；
  `pageErrors=[]`。
  边界：合成 turn 完成过快，未捕获 Running 帧；未验证外部模型、真实网络或真实
  凭据；重开后额外渲染大段 AGENTS/environment 上下文为 assistant 块，rollout 无
  对应 assistant 文本，疑似 transcript 投影 bug，另 agent 正在定位。不代替正式
  MSI/Tauri 桌面首启、安装/升级/卸载验收（T1 仍只是测试变体）。本轮 docs-only，
  不改代码或版本；WP1.5b 保持 In Progress。
- 2026-12-01 WP1.5b T1 Tauri 首启测试变体实测（docs-only 记录；不是正式 MSI 验收）：
  来源干净 `HEAD 9d61863`（`0.1.15`）。以临时 `--config` 只覆盖独立 identifier
  `com.piqiuni.aiagentworkspace.t1acceptance`、绝对 `appDirectoriesOverride` 与
  隐藏窗口标题，`--no-bundle` 构建；产物仅在
  `artifacts/windows-0.1.15-tauri-first-launch-t1-20261201/`，exe SHA-256
  `0C8D4AA5D7CB86F1586DC9FE3DFC0F0DDD15208C7431B04D4036D22F4A7A59A4`。运行时
  隔离端口 `23996` health `{"ok":true,"product":"ai-agent-workspace","version":
  "0.1.15"}`，`/api/auth/setup-status` 为 `{"required":true}`；窗口枚举见真实
  `Tauri Window`（标题 `AI Agent Workspace [T1 first-launch acceptance 0.1.15]`、
  visible=False）、`tray_icon_app` 与 `global_hotkey_app`；`msedgewebview2.exe`
  使用 `<app-root>\EBWebView`，History/Cache 含 `127.0.0.1:23996`；Gateway 子进程
  使用变体自带 runtime，日志含 listening 与 health check passed；
  `CTRL+SHIFT+SPACE` 启动前空闲、运行中探测返回 `1409`。生产 profile 625 项元数据
  运行前/中/后 SHA-256 均为 `B966B3BD...`，8060 前后空闲。
  终止时强制结束父进程，Gateway 子进程未随父进程退出、`23996` 仍监听；已按测试
  PID 定向清理子进程后释放端口。正常托盘 Quit 未测。
  边界：T1 只是测试变体，不是用户安装版本；未重打/未安装 MSI/NSIS，未验收正式
  MSI 桌面首启、注册式安装/升级/卸载、托盘 Quit、单实例转发、全新用户/VM 或完整
  DOM 交互。Issue #17 / Project 状态同步；本轮不改代码、不加 artifacts。
- 2026-12-01 P1 Workspace verification 成功/失败竞态保护 + Windows 0.1.15 候选（提交并推送）：
  验证路由在 bounded probe 前记录 Host `updatedAt`、Workspace 身份与 `cwd`、
  PathMapping 快照。成功分支通过 `commitVerifiedPathReport` 先复核这些状态仍当前，
  否则返回 `409 { code: "conflict" }`，不保存 verified、不更新 Host
  platform/caseSensitivity/homePath、不删除媒体 refs；成功响应重新读取写入后的
  Workspace 与 PathMapping。失败分支复用同一复核：确定性路径拒绝仍可记录 failed 并
  撤销 verified；非确定性失败保留已有 verified 映射和媒体 refs；迟到失败不会覆盖
  探测期间发生的 Host/Workspace/映射变化。真实桌面首启仍是独立未完成验收。
  同一 Host 上两个 Workspace 并行 Verify 时，后完成者可能因 Host `updatedAt` 已变
  收到 `409 conflict`，可安全重试；这是刻意的 fail-closed 取舍，P2 跟进为按 Host
  语义合并写回，不牺牲映射与媒体安全。
  验证：`server/test/workspace-verify-race.test.ts` 8/8（Host 编辑、映射更新、
  Workspace 删除/迁移/`cwd` 变化、Host disable、identity 重配、正常提交）；
  `npm test` 453/453、`npm run typecheck`、`npm run build`、
  `npm run smoke:providers`（Edge 1440px/390px/820px touch、empty workspace、
  search-state copy、partial-index warning）与 `git diff --check` 通过。
  Windows 0.1.15 MSI/NSIS 位于 `artifacts/windows-0.1.15-20261201/`（本地忽略
  目录），MSI SHA-256
  `0f084b0f89e0df32c11d662af89dfcfffd4927d72852887a781ea42b921627eb`，
  `SHA256SUMS` 与 `acceptance.json` 一致；MSI 14/14 隔离验收、unsigned、未注册
  安装、未启动桌面 App，本地试用可用。真实 Gateway+Edge 首次使用点击流已在隔离
  浏览器完成（见下条）；真实桌面首启仍未验收。
- 2026-12-01 WP1.5b 真实 Gateway+Edge 首次使用点击流（隔离浏览器验收，docs-only
  补充）：证据 `artifacts/wp15b-firstuse-browser-20261201/`（`evidence-summary.md`、
  `evidence.json`、01–06 截图、`harness.mjs`、`hub.log`）。隔离 Gateway
  `127.0.0.1:10314`、独立 `CODEX_HUB_DATA`/`CODEX_HUB_WEB`/`CODEX_HOME` 与
  workspace；Edge 完成：创建管理员 → `Set up this computer` 建立唯一 Local Host →
  Settings 注册并 Verify Workspace → 缺 CLI 时显示 `Codex CLI not installed` 且禁用
  Create session → 恢复真实 Codex（隔离 `CODEX_HOME`）后显示 `Codex CLI not signed
  in`、CLI `0.171.0-alpha.13.2`、不阻断创建 → Check again 结果一致 → 新建
  `Untitled session` 成功、对话框关闭、composer 出现。未发送首条消息、未发起模型
  请求、未使用真实凭据；未证明刷新后索引持久化（重载后 session 索引为 0），不声称
  已登录、模型可用或 Tauri 首启。首条消息与刷新恢复仍待验收。
- 2026-12-01 WP1.5b verification/readiness 契约与窄屏 UI 修复（随本轮提交；仅单元测试与
  浏览器 smoke）：
  ConsoleView 在无选中会话时，只有搜索/筛选生效且匹配数为 0 才显示
  `No matching sessions`；存在匹配时显示 `No session open` 并使用实际会话计数。
  窄屏 drawer 关闭时不再隐藏索引部分失败警告：主工作区提供摘要和 Retry，1024px
  以上隐藏该重复提示，桌面仍由 rail 展示。NewSessionDialog 对
  offline/auth-required Workspace 隐藏 Verify workspace，文案要求先重连或登录后
  手动验证，不再承诺重连后自动验证；已有 verified 映射继续展示持久化状态。
  服务端 P1 修复：失败结果仍可记录为 failed，但只有 `invalid_path`、
  `path_unverified`、`path_outside_scope` 这类确定性路径拒绝才能覆盖已有 verified
  映射并删除媒体 refs；transport、auth、capability 等非确定性失败返回错误但保留
  已有 verified 映射。验证前读取 Host
  `updatedAt` 与 PathMapping 行，结束时复核，迟到结果不能覆盖更新后的映射或 Host
  编辑。readiness 自动 probe 发送 `force:false` 复用 60 秒有效缓存；Check again
  发送 `force:true` 强制刷新。Host 配置变更推进 probe epoch，旧配置的缓存和
  in-flight 结果不会复用。API 契约见 `docs/API.md`。
  验证：`npm test` 445/445（该切片时点；本轮全量见上方 453/453）、`npm run typecheck`、`npm run smoke:providers`
  （含生产构建；1440px/390px/820px touch、empty workspace、搜索命中计数和窄屏
  索引警告场景）通过；定向 `server/test/api.test.ts` 1/1、
  `server/test/provider-probe.test.ts` 8/8 通过；`git diff --check` 通过。
  边界：WP1.5b 仍为 In Progress；首条消息与刷新后的索引恢复仍未验收，Tauri 正式
  首启隔离验收仍未完成。未使用真实凭据、真实 CLI probe 或模型请求；随本轮
  commit/push。
- 2026-12-01 WP1.5b UI 空态与 session 菜单收敛（随本轮提交；仅单元测试与浏览器 smoke）：
  ConsoleView 主空态不再渲染 `Recent sessions` 列表，改为单一
  `workbench-start` 面板：`Projects` + 当前 scope Host（无启用 Host 时为
  `No active host`）的 scope 行、一个标题、一句说明和恰好一个 accent CTA
  （无配置或未启用 Host 时 `Set up this computer`，有启用 Host 但无打开会话时
  `New session`，搜索中 `Clear search`）；主面板不重复列会话，也未在 setup CTA 旁再放
  `Add host`。会话头桌面保留 artifacts/terminal 直接图标入口，各自打开右侧
  inspector；Claude 无 artifacts，terminal 仅在已验证终端模式显示。Fork、
  Web services、activity 等次要会话动作收进单个 `More session actions` 图标
  菜单，暴露 `aria-expanded`，`Escape` 与菜单外 pointer 按下关闭。不改 API、
  会话状态、Provider 行为或 rail 交互。验证：定向 `codex-readiness` /
  `workspace-verification` / `workbench-layout` 单元测试 24/24；文档同步时
  复跑 `npm test` 442/442、`npm run typecheck`、`npm run smoke:providers`
  （含生产构建）在 Edge 1440px/390px/820px touch 与 empty workspace fixture
  通过，断言 scope 行、单一 accent CTA、无 `Add host`、空面板无
  `.recent-sessions`（1024px/390px）、头部 3 个图标按钮和 More 菜单 3 项可
  Escape 关闭。边界：仅浏览器 smoke/单元测试，未安装或启动 WinApp、未使用
  物理触控设备、未跑真实隔离新用户 Hub 点击流。设计参考（只读公开
  文档，未运行原项目 UI）：T3 Code 把 archive 作为显式生命周期、以单一
  command palette 管线程与环境，队列/steer 是每客户端默认
  https://github.com/pingdotgg/t3code/blob/main/docs/user/thread-sidebar.md
  https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md
  Paseo 以字重/颜色而非字号建立层级、每个 surface 至多一个 accent CTA、
  触控目标 44pt，并把移动端左/右抽屉建模为单一 normalized position
  https://github.com/getpaseo/paseo/blob/main/docs/design.md
  https://github.com/getpaseo/paseo/blob/main/docs/mobile-panels.md
  以上只作为已核对的原则引用，不等同本项目验收。
- 2026-12-01 WP1.5b Windows 首次使用纵向切片（随本轮提交；未安装或启动 App）：
  后端新增幂等 `POST /api/hosts/local-default`。`ensureDefaultLocalHost` 在 SQLite
  immediate transaction 内复用用户首个 `kind=local` Host，或只插入一个
  `{ name: "Local", kind: "local", enabled: true }`；重复调用返回同一 Host 与
  `created=false`，并发重试不会产生第二个 Local Host。若已存在的 Local Host 被
  disabled，该显式恢复动作会重新启用它并返回 `restored=true`；无启用 Host 时
  ConsoleView 仍显示 “Set up this computer”，避免恢复流程假成功或丢失入口。该动作
  只由显式首次使用入口或 API 触发，不在 setup、login、页面挂载时隐式写库。首次
  设置提交遇到已有管理员时返回 `409`，Web 端改为显示“设置已完成，请登录”并提供
  返回登录页的入口。
  `ProviderProbe` 增加可选 `loginStatus`：Codex 在 local/SSH Host 上通过既有注入
  runner 再执行一次有界 `<cli> login status`。先匹配 not-logged-in 文本再判断退出码，
  因此“exit 0 + Not logged in”不再误报 `authenticated`；只有明确的 logged-in 文本
  才算 `authenticated`，裸 exit 0 视为 `unknown`。原始 stdout/stderr 和 API key 文本
  都不返回客户端，结果沿用 60 秒缓存。Host 配置变更会推进 probe epoch 并清掉缓存与
  in-flight 引用，旧配置上的慢探测不能加入或回写新配置的缓存。该字段只表示 CLI
  登录态，不代表网络或模型可用。
  SSH Host 上 Gateway 本机 `ssh` 可执行文件缺失/不可执行（例如 `spawn ssh ENOENT`）
  归为 `availability=unknown`，表示 transport 未启动、远端 CLI 尚未被检查；远端
  shell 真正返回 `command not found` 才归为 `missing`，避免误导用户去远端安装 Codex。
  新建 Codex 会话前，NewSessionDialog 对 local/SSH Host 显式执行该 probe，展示 CLI
  版本、配置路径（SSH 空值为 Host 默认 CLI，local 为 Gateway 默认）与登录态，并提供
  Check again。loading 与 CLI 缺失会阻断创建并给出安装/配置指引；probe 错误、未登录、
  未知可用性或未知登录态只显示警告而不硬锁 session，因为 CLI 可能通过 API key 或
  环境认证，Host 仍在真正
  启动时校验。authenticated 文案明确说明模型与网络可达性要到发送请求时才检查。无
  Host 时 ConsoleView 提供 “Set up this computer” 幂等入口；手动 Add host 保留在
  Projects/rail 中，空态不重复第二个入口；不自动创建 Host。Workspace 选择现在直接
  显示 verified/unverified/failed 状态：未 verified 时禁用 Create session 并提供
  Verify workspace 按钮，不再等提交后才失败。
  本轮修复后的边界：NewSessionDialog 首帧与 Host 切换时把 probe pending 记为
  loading 并 fail-closed，上一 Host 的 settled 结果不能解除新 Host 的阻断；
  Verify workspace 失败后重新读取 `/api/workspaces`，展示 adapter 已持久化的
  failed 映射而不是保留旧行，刷新失败单独显示警告；SSH Host 上空 `codexBin`
  文案为 `Path Host default CLI`，local/其他 Host 仍为 `Path Gateway
  default`，避免把 Gateway 路径说成远端路径。
  测试：新增 `web/test/codex-readiness.test.ts` 并注册到 `npm test`；
  provider-probe 覆盖 authenticated/unauthenticated/unknown、exit 0 假阳性、配置
  变更竞态与无原始输出泄漏；API fixture 覆盖 local-default 的 `created=true/false`、
  disabled Local Host `restored=true` 和 `loginStatus` 形状；workspace verification
  测试覆盖未验证 Workspace 在提交前阻断。`npm test`、`npm run typecheck`、
  `npm run build`、`git diff --check` 结果见本轮终端。边界：WP1.5b 整体仍未完成；
  没有使用真实凭据、真实 Codex CLI probe 或模型请求；真实隔离新用户 Hub 点击流
  （含 CLI 缺失/未登录修复后重试）仍未验收，Tauri 首次启动隔离验收仍未实现。
  GitHub：Issue #17、Milestone M1、Project In Progress 随本轮 commit/push 同步；
  仍为 In Progress。
