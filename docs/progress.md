# 开发进度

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
- 2026-11-30 WP3.3b 隔离 smoke 已完成：`npm run smoke:claude-terminal` 启动临时
  Gateway，使用登录 Cookie、真实生产 HTTP/WS 路由、临时 `CLAUDE_CONFIG_DIR`、`HOME`、
  `XDG_CONFIG_HOME` 和 workspace；合成 CLI 严格要求 `--resume <nativeId>`，验证 PTY
  输入回执、断开重连、重新启动和 JSONL transcript 回写。未调用真实 Claude 账号或读取
  默认用户会话，真实 CLI 版本契约仍保持关闭。

- 2026-11-30 WP6.1a 会话筛选切片完成：会话侧栏新增 Provider、status、逻辑 Project
  与 Host 组合过滤，`Ctrl/Cmd+K` 聚焦全局搜索框；API 客户端覆盖组合 query 参数，
  Edge smoke 覆盖 1440px/390px 控件存在、快捷键聚焦、请求筛选和无水平溢出。
- 2026-11-30 WP6.1 快速跳转完成：搜索框 `ArrowDown` 聚焦首条匹配会话，`Enter` 打开该会话；
  移动抽屉在跳转后关闭。`npm run smoke:providers` 已在 Edge 1440px/390px 验证搜索请求、
  键盘焦点、会话跳转和页面布局。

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
- 2026-11-30 新增 WP8.5c/WP9.5b：`GET /api/delegations/admission` 只读暴露确定性的多委派准入投影，支持有界并发参数并复用用户隔离的 queue/run 状态；不确认、不执行、不写库。新增纯函数和 API 回归，真实 Provider 动态调度仍未启用。
- 2026-11-30 新增 WP8.5d/WP9.5c：`GET /api/delegations/schedule` 复用 admission 投影，输出可审计的 Subagent 候选、依赖、Host/Workspace 冲突组、owner、timeout 和 acceptance 元数据；调度策略固定为当前模型 `low`，DeepSeek 明确禁用，执行权保持 `projection_only`。API 回归覆盖并发限制、用户隔离和 GET 不写库。
- 2026-11-30 新增 WP8.5e/WP9.5d：委派审查界面只读消费 scheduler projection，展示 model/reasoning/deepseek/execution policy 及选中任务的 decision、reason、冲突组、owner、timeout、acceptance；没有新增执行、确认或取消入口。
- 2026-11-30 新增 WP8.5f/WP9.5e：`POST /api/delegations/schedule/dispatch-intents` 支持用户显式选择多个 admitted delegation，重新计算 schedule 后以 SQLite 事务创建待确认 intents；selected 任一 deferred/unknown/既有 intent 时整体返回 409，验证零写入。该入口仍不确认、不启动 Provider、不创建 Worktree、不执行 acceptance。
- 2026-11-30 新增 WP8.5g/WP9.5f：委派审查支持 checkbox 多选和 `Prepare intents` 显式动作；客户端把 delegation IDs 放入 JSON body、并发限制放入 query，服务端返回的 `selected/admitted/created/deferred` 与 UI 类型一致。UI 不新增 confirm/execute/Provider/Worktree/acceptance 操作。
- 2026-11-30 新增 WP8.5i/WP9.5h runtime-aware queue/admission：统一合并 legacy `delegation_runs` 与 `delegation_runtime_runs`，使 active/unknown 执行正确占用全局、Host、Workspace 槽位；过期计划上的活跃执行继续占位，unknown 不解锁依赖或允许重放。两种执行记录的插入互斥，阻止同一计划重复建立 legacy/runtime run。该项修复调度输入，不会自动启动 Provider 或子 Agent；scheduler 策略仍为当前模型 low，DeepSeek 未启用。

### 2026-11-30 · WP8.5j/WP9.5i runtime reservation and capability evidence

- structured runtime 的插入改为 SQLite `BEGIN IMMEDIATE` 原子预留：在任何 Provider RPC 前重新确认当前用户、已确认 dispatch intent、计划仍可执行、Provider/Host/Workspace 绑定一致，并检查默认全局 4、单 Host 2、单 Workspace 1 的容量。预留行在 adapter `start` 请求期间就占槽位，避免多个并发启动越过只读 admission projection。
- legacy fixture executor 与 structured runtime 共用同一容量统计和 delegation 互斥检查；active、cancel-requested、以及 `outcome_unknown` 均继续占用容量，计划过期不会释放仍在执行或结果未知的槽位。
- runtime 记录持久化版本化 `provider-runtime-capabilities-v1` evidence，并绑定单调递增的 Host 配置版本。Host 更新与 evidence 清理在同一事务内完成；延迟到达的旧 Host 报告因配置版本不匹配而拒绝；同一配置版本内更旧的 evidence report 也不能覆盖更新报告。执行前重新读取当前 Host evidence；stale、changed、fixture-only 或能力不完整均 fail closed。
- 计划取消现在在 SQL 条件中拒绝已有 legacy 或 structured runtime 记录，并在路由层二次检查，以避免取消与执行插入之间的竞态产生“已取消但仍运行”的计划。
- 将底层 runtime insert 收窄为 reservation 内部实现；测试专用 SQLite fixture 只用于持久状态和队列投影测试，不能被生产模块调用绕过能力、intent 或容量门禁。
- 修复 accepted-but-malformed Provider start 与并发 cancel 的竞态：重新读取当前 CAS 状态，终态原样返回，非终态收敛到 `outcome_unknown`，不再遗留无法轮询的 `cancel_requested`。
- 新增并发 reservation、默认 Workspace/Host/global 容量上限和 cancel/reserve 原子互斥回归。生产 capability evidence publisher 尚未接入；API fixture 直接在隔离测试 DB 注入 evidence，因此普通 Host 的 runtime 入口仍 fail closed。
- 边界：本轮没有新增动态 Provider 启动、ACP、真实 Codex native event stream、UI execute 入口、Worktree 创建或 acceptance runner；多 Subagent 调度仍是可审计 `projection_only`，策略使用当前模型 `low`，DeepSeek 明确禁用。
- 验证：`npm test` 336/336、`npm run typecheck`、`npm run build`、
  `npm run smoke:delegation-review`（1440px/390px）通过；`git diff --check`
  在提交前复查。

### 2026-11-30 · WP8.5c/WP9.5b admission projection 验收

- 只读 `GET /api/delegations/admission` 已合并并推送（`ccc8312`、`1b064ec`）。
- 投影按依赖、过期时间、队列/执行状态以及全局、Host、Workspace 并发上限确定性选择 `admitted`；其余任务返回明确的 deferred reason。
- 当前接口不确认 dispatch intent、不启动 Provider、不创建 Worktree、不执行 acceptance，也不写数据库；它是调度前的可观测输入，不是执行器。
- 验证：`npm test` 326/326、`npm run typecheck`、`npm run build`、
  `npm run smoke:delegation-review`、`git diff --check`。

### 2026-11-30 · WP8.5d/WP9.5c subagent schedule projection 验收

- 新增 `subagent-scheduler-v1` 纯函数和只读 `GET /api/delegations/schedule`。
- 多任务投影保留依赖关系、Host/Workspace 冲突组、并发延后原因、owner、超时与 acceptance profile；策略返回 `model=current`、`reasoning=low`、`deepseek=forbidden`。
- `execution=projection_only`、任务 `execution=not_started`，不确认、不执行、不创建 Worktree、不运行 acceptance、不写数据库。
- 验证：API 定向测试通过；全量 `npm test` 326/326、`npm run typecheck`、`npm run build`、`git diff --check` 通过。

### 2026-11-30 · WP8.5e/WP9.5d scheduler projection UI 验收

- `HubClient.delegationSchedule()` 读取只读调度投影；委派审查按选中计划展示策略和调度结果。
- UI 仅显示 `projection_only` 与 `acceptance=blocked`，不把 admitted 误报为已执行，也不新增 Provider、Worktree 或 acceptance 操作。
- 验证：`npm test` 326/326、`npm run typecheck`、`npm run build`、`git diff --check`。

### 2026-11-30 · WP8.5f/WP9.5e batch dispatch-intent preparation 验收

- 新增批量 intent 预备 API；请求必须显式列出当前用户的 delegation IDs，且全部通过最新 admission projection。
- DB 使用 `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` 原子创建 intents；容量不足、依赖未满足、缺失计划或已有 intent 都不会留下部分写入。
- 返回的 intents 状态固定为 `queued_for_confirmation`；不会产生 runtime、run、Provider 连接、Worktree 或 acceptance 执行。
- 验证：`server/test/api.test.ts`、`npm test` 326/326、`npm run typecheck`、`npm run build`、`git diff --check`。

### 2026-11-30 · WP8.5g/WP9.5f batch intent UI 验收

- 委派审查列表支持多选；只有选中任务全部为 `admitted` 且没有已知 intent 时，`Prepare intents` 才可用。
- 409 会保留选择并显示服务端原因；成功后只刷新 intent 状态，任务仍处于待确认状态。
- 验证：API/UI 定向测试 24/24、全量 `npm test` 326/326、`npm run typecheck`、`npm run build`、`npm run smoke:delegation-review`、`git diff --check`。

### 2026-11-30 · WP3.1b/WP5.4b4 zgca_pro6000 Tier-2 条件审计

- `scripts/tier2-profiles/zgca_pro6000.env` 当前不存在，仓库仅保留不含凭据的
  `.env.example` 模板；因此尚未执行真实开发机 observer 或 SSH WebSocket 验收。
- 本机 `ssh -G zgca_pro6000` 显示该 alias 会落到用户 `root`、一个外部地址和自定义
  端口。它不满足 Tier-2 隔离契约：不能复用 SSH alias、root、默认 `~/.ssh`、
  默认 `CODEX_HOME` 或真实项目目录。
- 解除条件：在目标主机创建专用非 root `aiaw-test` 账户，准备独立 SSH key 与 pinned
  `known_hosts`，确认该账户可在隔离目录执行 `codex --version`；本机将 profile 写入
  gitignored 的 `scripts/tier2-profiles/zgca_pro6000.env`，并为每次运行设置新的
  `CODEX_SSH_TIER2_RUN_ID`。profile 必须使用直接可解析的 hostname/IP，不能依赖
  `~/.ssh/config` 的跳板或用户覆盖。
- 条件满足后才允许运行：
  `CODEX_SSH_TIER2_PROFILE=zgca_pro6000 CODEX_SSH_TIER2_RUN_ID=<8-32位小写hex> CODEX_SSH_TIER2_OBSERVER_ALLOW=1 npm run smoke:ssh-observer -- --profile zgca_pro6000`。
  该命令仍只执行只读 preflight；真实 app-server observer、SSH WS/HMR 和 UI capability
  gate 需要单独验收。

### 2026-11-30 · WP5.2b remote-secure CSRF 最小合同

- 新增 `server/src/csrf.ts` 与 `CODEX_HUB_REMOTE_SECURITY_MODE`：
  `loopback-dev`（默认）保持现有本地 Cookie 写请求兼容，`remote-secure` 才启用
  浏览器 Cookie CSRF 检查。
- 新增受保护的 `GET /api/auth/csrf`，为已登录用户生成随机 `ch_csrf` Cookie 和
  token；remote-secure 下依赖 `ch_session` 的写请求必须提交匹配的
  `X-CSRF-Token`，并通过同源 `Origin` 检查。Bearer Agent 请求不走浏览器 Cookie
  CSRF 边界；未登录 login/setup 请求保持可达。
- 缺失/错误 token 返回 `403 csrf_token_invalid`，跨来源返回
  `403 csrf_origin_rejected`。未接入 pairing 登录，不改变 CSP/HSTS、Secure session
  Cookie、WebSocket 鉴权或 Relay。
- 新增 `server/test/csrf.test.ts`（3 项）；定向测试 3/3。随后完成全量
  `npm run typecheck`、`npm test`（319/319）和 `npm run build`，未发现类型回归。

### 2026-11-30 · WP4.4 HostDialog 资源自动刷新

- `HostDialog` 在首次读取资源后每 15 秒自动刷新；自动刷新不占用手动
  Probe/Save 的 busy 状态。
- 使用请求代次和 latest-response-wins 语义，迟到响应不能覆盖较新的采样；
  effect cleanup 会使旧请求失效，组件卸载或刷新周期切换不会回写过期状态。
- 新增 `web/test/host-dialog-telemetry.test.ts`，覆盖旧响应被丢弃的竞态。
- 验证：定向测试 1/1、`npm run typecheck`、`npm run build`、
  `npm run smoke:observer-ui`（1440px/390px）、`npm test`（310/310）。
  `npm run smoke:host-telemetry` 需要显式 SSH target；本轮未使用不符合隔离契约的
  `zgca_pro6000` root alias。

### 2026-11-30 · WP5.6a 远程入口安全模式

- 新增 ADR 0013，冻结 `loopback-dev` 与 `remote-secure` 两种远程入口模式。
- 明确 `Secure` Cookie、CSRF、CSP/HSTS 只能在远程部署边界确认后启用；
  WebSocket 继续使用会话 Cookie/Origin，不把 CSRF token 当作 WebSocket 认证。
- 明确设备 pairing intent 不是登录凭据；在设备密钥绑定、授权范围和撤销合同
  完成前，不消费短码创建 session、Cookie 或 Host 权限。
- 该项是安全设计完成，不代表 CSRF middleware、设备授权或 Relay 已实现。

### 2026-11-30 · WP8.3c 委派 runtime readiness

- 委派审查的 Runtime 区域新增只读 readiness 投影，显示
  `native-structured-v1` 合同、实际 adapter version、Provider event stream
  `unverified`、synthetic fixture `not_production` 和
  `executionAuthority: none`。
- Codex 以外 Provider、缺失/禁用 Host 或未知 adapter version 显示 blocked；
  没有新增执行按钮、后端权限、自动调度或 synthetic fixture 生产化声明。
- 修正前端版本判断以匹配后端 `CodexNativeStructuredAdapter` 的真实 descriptor
  version `"1"`；定向委派测试 17/17、typecheck 通过。

### 2026-11-30 · WP10.2b Workspace memory 只读 UI

- Workspace Settings 为已验证的 Workspace 增加只读 memory 面板，展示
  `AGENTS.md`/`PROJECT_MEMORY.md` 的状态、条目 provenance、stale 标记和 diagnostics。
- 面板只调用现有 `GET /api/workspaces/:id/memory`，未新增写入口；未验证 Workspace
  不允许读取，diff-intent 仍只显示 blocked 结果。
- 提交：`5f3abf1`。随后全量回归 `npm test`（319/319）、typecheck、build 和
  observer UI smoke 均通过。

### 2026-11-30 · WP5.2c 前端 CSRF token recovery

- `HubClient` 在 `remote-secure` 写请求收到 `403 csrf_token_invalid` 时，通过当前
  HubClient 获取 `/auth/csrf` token，并只重试原 mutation 一次；GET、匿名登录/setup
  和其他 403 不会被自动重放。
- JSON mutation 与媒体上传共用同一缓存 token；切换 HubClient 时清除 token，避免
  跨用户或跨 Gateway 复用。token 只进入 `X-CSRF-Token` header，不进入 URL 或日志。
- 提交：`ac3b534`；新增 `web/test/api-client.test.ts` 覆盖 JSON mutation、上传、
  GET 不重试和 HubClient 切换，随后全量回归 `npm test` 319/319。

## 已完成

- [x] 确认产品方向：Windows 桌面 App 首发、单主机 Gateway、项目优先导航。
- [x] 确认同 CLI 原生 fork、跨 CLI 上下文分支、App 管理 Gateway 的语义。
- [x] 将当前 `codex-hub` 源码复制为新仓库基线；排除 `node_modules`、构建产物、运行数据和 `.env`。
- [x] 将长期设计、执行计划、进度、开工提示词和 ADR 分离。
- [x] 创建私有 GitHub Repository、5 个 Milestones 和首批 14 个 Work Package Issues。
- [x] 推送初始提交 `9df0fb7` 到 `main`。
- [x] 创建 GitHub Projects v2 开发看板，关联仓库与 14 个工作包 Issue；按 Status 分列，状态统一为 Backlog、Ready、In Progress、Blocked、Review、Done。
- [x] 将 WP0 Issue 移至 Ready，其余工作包保持 Backlog。
- [x] 基线验证：`npm run typecheck` 通过、`npm test` 6/6 通过、`npm audit` 0 漏洞。
- [x] WP0.1：建立现有功能回归矩阵，区分自动覆盖、条件覆盖和真实 Provider/Agent 验收缺口。
- [x] WP0.2：Vite `/api`、SSE、媒体、Agent WebSocket、`/svc` WebSocket 与 HMR 均经运行验证到达正确服务。
- [x] WP0.3：冻结 API error/ownership/Provider vocabulary；加入按用户作用域的 JSON 写操作幂等处理、响应重放和 outcome-unknown 防重放。
- [x] WP0.4：定义 Project、Workspace、Conversation、ConversationFork 身份与关系；区分逻辑 Project ID 和 Provider-native project ID。
- [x] WP0.5：记录 Windows 11 Pro build 26300 上 Hub 空闲、Edge 打开合成会话、三个在线 Agent connector 三种状态的进程树基线；方法、读数和非覆盖范围见 `docs/resource-baseline.md`。
- [x] WP1.1：创建 Tauri 2 工程，复用 `web/` React UI；`npm run tauri:dev` 同时启动 Hub/Vite 并连接桌面 WebView。

## 本轮变更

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

### 2026-11-30 · WP8.3d internal capability evidence publisher contract

- 新增 `server/src/providerRuntimeCapabilityEvidence.ts`：固定只请求
  `codex/native/capabilities`，严格解析版本化方法清单，并绑定 Host ID、
  `updatedAt`、adapter ID/version 与观测时间。只有精确方法匹配且 schema 明确验证为
  v1 才映射为 `supported`；明确缺失映射为 `unsupported`，未知、非法 schema、
  transport/RPC 错误均保持 `unknown`。
- 内部 publisher 默认调用现有事务 DB saver；Host 配置版本变化、过期或乱序报告被拒绝。
  没有新增 API/浏览器写入口，也没有接入 runtime 启动路径。
- 当前真实 Codex app-server 未声明/实现 capability inventory 方法，因此 production
  HostConnection 尚无可验证的报告来源；不能发布 `supported` 生产 evidence，runtime
  继续 fail closed。该切片仅完成安全合同，不代表 WP8.3d 验收完成。
- 验证：`node --import tsx --test server/test/delegation-runtime.test.ts`（21/21）、
  `npm run typecheck` 通过。未运行全量测试/build，未启动真实模型或接入 ACP。

### 2026-11-30 · WP8.5i/WP9.5h runtime-aware queue and admission

- Queue、admission、schedule、review 与 dispatch-intent evaluator 现在统一读取 legacy 与 structured runtime 执行状态；`outcome_unknown` 保留为 unknown，不被误投影为普通 failed。
- Active/unknown 执行会占用 global、Host、Workspace 容量；计划过期不会释放仍在运行或结果未知的执行槽位。Unknown 依赖保持阻塞，也不会被重新 admitted。
- SQLite 条件插入在 legacy 与 structured runtime 两侧互相排斥，防止同一 delegation 同时拥有两套执行记录；冲突路径返回前不会继续启动执行。
- 验证：`npm test` 331/331、`npm run typecheck`、`npm run smoke:delegation-review`（1440px/390px）通过；smoke 同时完成生产 build。`git diff --check` 在提交前复查。
- 范围边界：本轮没有新增动态 Provider 启动、自动子 Agent 调度、ACP 或 acceptance runner；策略仍使用当前模型 low，DeepSeek 禁用。

### 2026-11-30 · WP8.5d1/WP8.5h/WP9.5g Subagent audit and batch confirmation

- Scheduler projection 新增 owner Agent ID/name 与计划创建/过期时间；审查 UI 显示 owner agent 和计划过期时间，不把这些审计字段解释为执行授权。
- 批量 dispatch-intent confirmation 重新评估所选任务；SQLite 使用 `BEGIN IMMEDIATE`，逐条要求 user/delegation/status 匹配，整批成功或回滚。未知、blocked、终态、跨用户、重复确认或竞态均 fail closed。
- API 测试覆盖全成功、确认后无 execution run、混合有效/终态项零部分更新、重复确认、未知 ID、跨用户以及并发双确认只有一个成功。
- 前端只在所选任务全部 admitted 且 intent/currentState 都是 `queued_for_confirmation` 时启用批量确认；成功只刷新 projection，409 保留选择并显示错误。后端仍不启动 Provider/runtime、不创建 Worktree、不运行 acceptance。
- 验证：`npm test` 328/328、`npm run typecheck`、定向 Web 测试 26/26、
  `npm run build`、`npm run smoke:delegation-review`（1440px/390px）及
  `git diff --check` 通过。

### 2026-11-30 · WP3.1/WP8 runtime capability gate

- structured runtime 的 Host 能力门禁现在允许 `local`、SSH（`providers` 缺省或包含
  `codex`）以及显式声明 `providers: ["codex"]` 的 WS Host；未声明能力的 WS、
  排除 Codex 的 SSH 和 `agent` Host 继续 fail closed。
- 新增回归测试覆盖 SSH 默认 proxy、显式 Codex、Provider 排除、WS 缺失/声明能力。
- 该门禁仍只是 capability hint；确认后的 dispatch intent、verified Workspace、
  root digest、Worktree identity 和 adapter fail-closed 校验仍是写入边界。

开始实现后，每轮按下面格式追加，不抄写所有历史任务：

### 2026-11-30 · WP3.1/WP8 real WebSocket native lifecycle fixture

- 新增受限 `fake_codex_app_server.py` native 模式：显式 `--allow-anonymous`
  仅供测试使用，支持 deterministic `succeed`、`cancel` 和
  `method-missing` 场景；不运行 shell、模型或用户命令，仍要求 loopback
  与隔离 `run-root`。
- 新增 `server/test/host-connection-native.test.ts`，通过真实
  `HostConnection(kind: "ws")` 与 `WebSocketTransport` 验证
  `initialize`、`codex/native/start|events|collect|cancel`、取消、Provider
  method 缺失和 transport disconnect。断线与未知 Provider 结果均落到
  `outcome_unknown`，没有把 transport accepted 当成 Provider 成功。
- 该 fixture 证明的是 Gateway transport/adapter/CAS 的纵向合同，不证明真实
  Codex app-server 已实现这些方法；SSH managed transport、ACP、UI 执行入口、
  acceptance runner 和 `zgca_pro6000` 真实 Provider 仍保持关闭。

### 2026-11-30 · WP3.1/WP8 runtime HTTP integration

- Host API 接受受限的 `providers` 能力声明，只允许已注册 Provider ID，拒绝重复或未知值；
  该字段是 capability hint，不授予执行权限。
- API fixture 创建显式 `providers: ["codex"]` 的 WS Host、verified Workspace、
  delegation 和确认后的 dispatch intent，真实穿过 runtime start、events/collect、
  状态查询和终态 cancel 拒绝。
- 该验收仍使用确定性合成 WebSocket app-server，不调用模型、不执行 shell/acceptance；
  它证明 HTTP route、DB resolver、HostConnection、native adapter 和 CAS 的纵向拼接，
  不证明真实 Codex app-server 已实现 `codex/native/*`。

### 2026-11-30 · WP8.3b read-only runtime summary

- 新增 `GET /api/delegations/:id/runtime`，先按认证用户检查 delegation，再按
  `created_at DESC` 读取最新 `delegation_runtime_runs`；计划存在但没有 runtime
  时返回 `execution: null`，跨用户或未知计划返回 404。
- `DelegationReviewDialog` 读取该只读 summary，展示 state/revision、开始/结束时间、
  adapter 版本和 bounded summary/error；不增加启动、取消、Provider、ACP、shell 或
  acceptance 操作。
- API 回归覆盖无 runtime 的 null、有 runtime 的最新 executionId/state；验证结果：
  `npm test` 303/303、`npm run typecheck`、`npm run build`、`git diff --check`。

### 2026-11-30 · WP3.1b read-only Codex protocol observer

- 新增 `server/src/codexProtocolObserver.ts`，冻结
  `codex-app-server.v1` descriptor：read 方法仅列出 `initialize`、`thread/list`、
  `thread/read`、`thread/loaded/list`；写方法仅作为明确的“不可由 observer 执行”
  描述，不授予任何权限。
- `observeCodexNotification` 只接受 `turn/started|completed` 与
  `item/started|completed`，要求有效 thread/turn/item 身份和已知状态，输出不含原始
  params/transcript 的 bounded 结构；失败错误最多 500 字符并脱敏绝对路径。
- 未知 method、缺失字段、控制字符和未知 turn status 均 fail closed。该切片没有接入
  ACP、PTY、真实模型或 delegation runtime 写入口；真实 Host event stream 仍需专用
  fixture 与版本兼容验收。

### 2026-11-30 · WP3.1b HostConnection read-only observer subscription

- `HostConnection` 新增独立的 `subscribeObserved(listener)` 通道。收到合法 Codex
  notification 后先经过 `observeCodexNotification`，仅把版本化、bounded、脱敏的
  观察事件发送给该通道；未知方法、坏 schema 和不支持的通知不会泄露。
- 原有 `subscribe()` raw notification 通道保持兼容，观察 listener 抛错会被隔离，
  不改变 transport、turn failure history、server request 或 pending approval 状态。
- 新增 `server/test/host-connection-observer.test.ts`，使用真实本地 WebSocket
  验证 initialize、turn completed 事件、绝对路径脱敏、未知 method 丢弃和 unsubscribe。
- 验证：`npm test` 305/305、`npm run typecheck`、`npm run build`、
  `git diff --check`。边界仍是只读观察，不启动模型、不接 ACP/PTY、不授予
  delegation runtime 写权限。

### 2026-11-30 · WP3.1b observer reconnect generation boundary

- 扩展真实本地 WebSocket fixture：同一个 `HostConnection` 断开后，旧 transport
  的通知不会继续进入 raw 或 observed channel；重新 `ensureConnected()` 建立新
  transport 后，观察通道恢复接收新事件。
- 同时验证观察 listener 抛错不会阻断 raw notification 或其他 observed listener。
  该测试只验证订阅生命周期和连接代次，不引入 cursor、事件 replay 或 Provider 写入。
- 验证：observer 定向测试 2/2，`npm test` 305/305，`npm run typecheck`、
  `npm run build`、`git diff --check`。

### 2026-11-30 · WP3.1b Host-level observer SSE

- 新增 `GET /api/hosts/:id/codex/observer`，在现有 Host 权限和 disabled
  守卫之后建立只读 SSE；首帧为 `observer-descriptor`，后续为
  `codex-observed`，可按 `threadId` 过滤。
- 路由只消费 `HostConnection.subscribeObserved()` 的版本化 bounded 事件；
  不转发 raw notification、原始 params、transcript、工具输出或 Provider
  请求体，不提供 Last-Event-ID replay/cursor，也不启动或执行任何写操作。
- API fixture 覆盖未知 Host `404`、非法 `threadId` `400`、disabled `409`、
  不可达上游 `502`、descriptor、合法 `turn/started`、失败事件的绝对路径脱敏、
  raw 字段不泄露和连接关闭后的取消订阅。
- 验证：`node --import tsx --test server/test/api.test.ts`（1/1）及本轮
  `npm test`（305/305）、`npm run typecheck`、`npm run build`、
  `git diff --check`。
- 边界：仍未接入真实 Codex Provider event stream，不支持事件 replay/cursor，
  不代表 ACP、PTY、delegation runtime 或 UI 写入口已经完成。

### 2026-11-30 · WP3.1b deterministic observer event-stream fixture

- 测试专用 `fake_codex_app_server.py` 新增
  `codex/test/emit-event-stream`，只在已初始化的隔离 fixture 中推送固定的
  `turn/started`、`item/started`、`item/completed`、`turn/completed` 四条通知；
  不调用模型、shell 或用户命令。
- `HostConnection(kind: "ws")` native 测试验证事件顺序、thread/turn/item 身份、
  failed 错误和绝对路径脱敏；同时确认 raw subscription 保留原始 payload，而
  observed channel 不泄露 `secret.txt` 或未知字段。
- 验证：fixture Python `py_compile`、native 定向测试 5/5、全量
  `npm test` 306/306、`npm run typecheck`、`npm run build`、
  `git diff --check`。
- 该切片只证明 Tier-1 synthetic server-push transport/observer 合同；真实
  Codex app-server event stream、版本漂移/重连兼容、ACP、UI observer 消费和
  `zgca_pro6000` Tier-2 仍未验收。

### 2026-11-30 · WP3.1b observer consumer and Tier-2 preflight boundary

- 新增 `web/src/lib/codexObserver.ts`，连接 Host-level observer SSE，要求首个
  有效 `codex-app-server.v1` descriptor，严格核对 read/observed/write 白名单、
  `read_only` 与 `replay:none`；重连后重新要求 descriptor。事件只投影为有界
  `ObserverActivity`，不写 `TranscriptStore`，不暴露 send、approval、interrupt
  或 delegation。
- 新增 `scripts/smoke-codex-cli-observer.mjs` 与
  `smoke:ssh-observer`，复用 Tier-2 isolation audit。必须显式设置
  `CODEX_SSH_TIER2_OBSERVER_ALLOW=1`；远端只检查隔离 workspace、branch、
  `CODEX_HOME` 和 `codex --version`，不启动 app-server，不做 initialize，不接
  模型、shell、session 或 delegation。输出固定 `protocol=unavailable`，禁止
  把 CLI 可执行误报成真实 observer。
- 验证：observer consumer 定向测试 3/3，Tier-2 config 测试 13/13，
  `node --check` 通过；默认 `npm run smoke:ssh-observer` 按预期拒绝网络。
- 边界：真实 Codex app-server event stream 仍需在隔离本机/远程环境中完成
  initialize、只读通知和版本兼容验收；当前 preflight 只证明安全前置条件。

### 2026-11-30 · WP3.1b local real Codex app-server read-only smoke

- 新增 `scripts/smoke-codex-local-observer.mjs` 与
  `smoke:local-observer`。脚本使用临时 `CODEX_HOME`、临时 workspace，清除
  API key/token/proxy 环境变量，启动真实 Codex app-server WebSocket，并只执行
  `initialize`、`initialized`、`thread/list`（带有界排序/数量参数）。
- 明确禁止 `thread/start`、`turn/start`、模型请求、shell、session 写入和
  delegation；连接失败、认证失败、协议失败和 spawn 错误均 fail closed。
- 本机使用 Codex CLI `0.172.0` 的实际 Windows 二进制完成 smoke，输出
  `initialized=true`、`threadList=true`、`model=false`、`shell=false`、
  `threadStart=false`、`turnStart=false`；未使用真实账户、真实会话或模型端点。
- 这证明真实 app-server 的初始化和只读 thread/list 可达，不证明
  `turn/*`/`item/*` event stream、版本漂移、SSH 远程传输、ACP 或 delegation
  runtime 已完成。

### 2026-11-30 · WP3.1b local real Codex turn/item observer smoke

- 新增 `scripts/smoke-codex-local-turn-observer.mjs` 与
  `smoke:local-turn-observer`。测试 harness 使用临时 `CODEX_HOME`、workspace
  和 loopback Responses SSE synthetic model；只有 harness 自身调用
  `thread/start`/`turn/start` 生成测试事件，生产 observer 仍只解析通知。
- 本机真实 Codex `0.172.0` app-server 成功发出并被
  `observeCodexNotification` 接受：`turn/started`、`item/started`、
  `item/completed`、`turn/completed`。`observedMissing=[]`、
  `itemEventsComplete=true`、`absolutePathLeak=false`。
- 明确边界：`syntheticModel=true`、`externalModel=false`，未调用真实模型、
  shell、审批或真实用户会话；缺少必需事件、解析失败或绝对路径泄露均以非零
  状态 fail closed。
- 该切片证明真实 app-server 的本机事件形状与 observer parser 可拼接，不证明
  外部模型、SSH 远程 event stream、版本漂移/重连 cursor、ACP 或 delegation
  runtime 已完成。

### 2026-11-30 · WP3.1b/WP5 read-only observer activity panel

- 新增 `CodexObserverPanel`，挂接现有会话的 Activity 入口；只有当前 Provider
  为 Codex 且 observer descriptor 通过 `codex-app-server.v1`、
  `read_only`、`replay:none` 校验时才订阅 Host observer SSE。
- 面板只保留最近 12 条 bounded turn/item 活动，展示连接阶段、失败/拒绝状态和
  脱敏错误；切换会话、重连或组件卸载会清空旧活动。
- 该切片不写 `TranscriptStore`，不改变 Composer、发送、审批、打断或 delegation；
  非 Codex、未知 descriptor/event、disabled Host 和上游错误均保持不可用。
- 验证：`npm run typecheck`、observer 定向测试 3/3、`npm test` 310/310、
  `npm run build`、`git diff --check`；尚未新增真实浏览器 observer SSE fixture，
  后续需补 1440px/390px UI smoke 和零写请求断言。

### 2026-11-30 · WP3.1b/WP5 observer browser smoke

- 新增 `scripts/smoke-codex-observer-ui.mjs` 与 `smoke:observer-ui`，使用临时
  Hub、合成 WebSocket/SSE fixture 和 Edge，覆盖 1440px/390px。
- 断言合法 Codex observer descriptor 后显示只读 turn/item 活动，并通过请求路由
  证明 observer 交互不产生 POST/PUT/PATCH/DELETE；不连接真实模型、ACP 或 SSH。
  未知 descriptor/非-Codex 隐藏仍由组件/单测覆盖，本 smoke 不宣称覆盖该场景。

### 2026-11-29 · WP8.3a ProviderAdapter / HostExecutor runtime contract

- 缺口：ADR 0012 已确认委派要拆成 `ProviderAdapter × HostExecutor × policy`，但运行时还没有内部合同。fixture executor 是一次性本地 Git/FS 流程，不能表达 Provider 原生 run ID、取消请求、断线后未知结果或取消/完成竞态。
- 合同：新增 `server/src/delegationRuntime.ts`。`ProviderAdapter` 固定 `descriptor/start/events/cancel/collect`，能力 `unknown` 或 PTY `opaque` 路径 fail closed。`HostExecutorRequestV1` 只携带 execution/delegation/Host/Workspace/root digest、Worktree branch/directory ID、受限 taskPrompt、允许的 acceptance profile ID、deadline 和 cancelEpoch；校验拒绝 `command`、`cwd`、`env`、绝对 root 路径、未知 profile 及越界 task。
- 状态机与 CAS：状态为 `queued → dispatching → running → cancel_requested → terminal`。adapter 抛错或断线、结果收集失败进入 `outcome_unknown`；取消已请求时收到 succeeded/failed 进入 `outcome_unknown`，只有 Provider 显式 canceled 才结算 canceled；取消未确认也不显示 canceled。新增 `delegation_runtime_runs` 表，返回 `revision` 的 compare-and-swap transition；同一 delegation 只允许一条 runtime 执行记录，`recoverAbandonedDelegationRuntimeRuns` 在 Gateway 重启时把未终态记录标为 `outcome_unknown`。
- 结果边界：`boundRuntimeResult` 只保留脱敏 summary、repo-relative changed files、受限 artifact 引用和稳定 errorCode/error；绝对路径、`..`、过长的集合和额外字段不进入持久结果。该结果不是完整 transcript，也不是 merge/apply 授权。
- 测试：新增 `server/test/delegation-runtime.test.ts`（12 项），覆盖终态不可变、有界成功结果、accepted-but-disconnected、无 replay、dispatch 前取消、取消/完成竞态、显式 canceled、取消未确认、start 拒绝、PTY/unknown fail closed、HostExecutor 注入字段拒绝、SQLite revision/CAS 与重启回收。
- 验证：`npm run typecheck`；`node --import tsx --test server/test/delegation-runtime.test.ts`（12/12）；`npm test`（267/267）；`npm run build`。fixture executor 与既有 delegation_runs 语义未改。
- 边界：本切片没有 HTTP 路由、UI、Provider adapter 或 HostExecutor RPC；不启动模型、不接任意 SSH command、不执行 acceptance profile。下一步是单机 Codex native structured adapter，再接 WSL Tier-1 HostExecutor。

### 2026-11-30 · WP8.3a runtime race hardening

- 修复：dispatching 期间取消后晚到的 Provider accepted 结果现在通过 CAS
  保留 `cancel_requested` 和 native run 关联；只有显式 Provider `canceled`
  终态才结算 canceled，未知/不支持取消进入 `outcome_unknown`。
- 修复：成功事件的异步 `collect` 与取消并发时按最新状态收敛，不留下永久
  `cancel_requested`；取消 API 等待期间若其他 writer 已结算终态则返回已持久化终态。
- 边界加固：运行时插入重新校验 Delegation、Host、Workspace 属于同一用户且
  目标关联一致；Provider 结果补充 token/path 脱敏、UTF-16 安全截断与 256 KiB
  序列化上限。
- 测试：专项 16/16，`npm test` 271/271，`npm run typecheck`、
  `npm run build`、`git diff --check` 通过。提交 `4260687` 已推送至 `main`。

### 2026-11-30 · WP3.1/WP8 Codex native structured adapter

- 新增 `server/src/codexNativeAdapter.ts`，只实现 Codex 的
  `ProviderAdapter` 边界；连接接口只允许固定的
  `codex/native/start|events|cancel|collect` 方法，不接 ACP、PTY、shell、
  任意 SSH command 或 HTTP 路由。
- transport 前校验 execution/delegation/native run ID 与 cursor 的长度和控制
  字符；Provider 返回严格校验 accepted、事件 kind/status/nativeRunId、取消
  outcome 及 collect 结果字段，descriptor 能力声明深冻结。
- 新增 `server/test/codex-native-adapter.test.ts`（5 项），覆盖固定方法、
  非 Codex 拒绝、坏响应、unsupported/unknown cancel、非法输入不触发 transport。
- 验证：`npm test`（276/276）、`npm run typecheck`、`npm run build:server`
  通过。该 adapter 仍未接入真实 Provider 或自动调度；下一步是受控单机
  HostExecutor/WSL Tier-1 fixture。

### 2026-11-30 · WP3.1/WP8 Codex native HostExecutor seam

- 新增 `server/src/hostExecutor.ts`，在 HostExecutor v1 请求进入 runtime
  前重新解析并核对 user、Host、Workspace、root digest、worktree branch 和
  directory ID；身份不存在或发生变化时分别返回 ownership/identity 错误。
- HostExecutor 只允许当前 Codex structured adapter；AGY 等未接入 Provider 在
  resolver、runtime store 和 transport 之前返回 `provider_adapter_unsupported`。
  调用方不能注入 `command`、`cwd`、`env`、`shell` 或绝对 root；已认证用户
  由 HostExecutor dependency 显式绑定，resolver 返回其他用户时拒绝。
- 已将经过验证的 `taskPrompt` 原样作为有界结构化字段传入 Provider start；
  `cancelEpoch` 现在随 runtime 初始记录持久化并参与取消竞态版本；acceptance
  profile 与 deadline 仍是 Hub/runtime policy，尚未被当作 Provider 执行权限或
  自动验收授权。
- 成功路径通过 `startRuntimeExecution` 接入已有 CAS 状态机；仍没有真实 DB
  resolver、HTTP/RPC 路由、SSH/WSL fixture、ACP、真实模型或 acceptance runner。
- 新增结构化 lifecycle seam：`pollHostExecutorEvents` 将 Provider events 逐项
  交给 CAS（含 terminal collect 与断线 `outcome_unknown`），
  `cancelHostExecutorExecution` 复用既有取消状态机；不新增 shell、PTY 或 HTTP
  权限。
- `server/test/host-executor.test.ts` 现为 11 项，覆盖结构化启动、taskPrompt/
  cancelEpoch 透传、events/collect、cancel、断线 unknown、四类伪造进程字段、
  Workspace identity 变化、认证用户不匹配和非 Codex fail-closed。
- 验证：`npm test`（287/287）、`npm run typecheck`、`npm run build`、
  `git diff --check`。下一步是受控 WSL Tier-1 fixture，并保持真实
  acceptance runner 关闭。

### 2026-11-30 · WP3.1/WP8 DB resolver and runtime HTTP entry

- 新增 `server/src/hostExecutorResolver.ts`：resolver 以认证用户为固定作用域，
  重新读取 delegation、Host、Workspace 和 verified PathMapping；校验计划仍为
  `planned`、未过期、Provider/权限/acceptance profile/deadline 一致，且
  Workspace branch、Host 归属和已登记 canonical root 未变化。root digest 由
  Host/Workspace/mapping identity、path semantics、verified root 组成，不接受调用方
  绝对路径。
- 新增 `server/src/routes/delegationRuntime.ts`：`POST /api/delegations/:id/runtime`
  要求 dispatch intent 已确认，只接受 `taskPrompt`，服务端生成 execution ID；
  `GET .../runtime/:executionId`、`GET .../events` 和 `POST .../cancel` 均按用户及
  delegation 复核。入口复用 `HostConnection` 缓存与 CAS runtime store，不把
  transport accepted、HTTP 202 或连接成功伪报成 Provider 成功。
- 测试：新增 `server/test/host-executor-resolver.test.ts`，覆盖有效身份、伪造
  root/branch/provider、未验证 mapping 与 disabled Host；全量 `npm test` 291/291，
  `npm run typecheck` 通过。
- 边界：现有 Codex app-server 尚未实现 `codex/native/start|events|cancel|collect`，
  因此真实启动仍会进入失败或 `outcome_unknown`，没有 ACP、UI 执行入口、自动
  acceptance 或真实 `zgca_pro6000` runtime 验收。

### 2026-11-29 · WP5.1a Composer local draft persistence

- 缺口：Composer 草稿只存在 React state；切换会话、刷新浏览器或手机端被系统回收重载后，未发送文本会丢失，与 WP5“断线重连不丢草稿”验收不符。
- 存储：新增纯模块 `web/src/lib/composerDraft.ts`，按 `codex.draft.<hostId>:<sessionId>` 写入设备本地 `DesktopBridge` 存储，记录 `text` 与 `updatedAt`；最多 32,000 字符，空/纯空白文本删除记录，损坏 payload 或存储异常只返回 `null`，不阻塞输入。
- 接入：Composer 在 Host/会话切换时恢复对应草稿；输入、`@file` 插入同步保存；发送成功、排队或清空时删除。草稿只在本设备，不写 Hub、不跨设备同步，也不保存附件或引用 chip；被截断的 32,000 字符之后内容不恢复。
- 测试：新增 `web/test/composer-draft.test.ts`（5 项），覆盖 Host/会话隔离、空白删除、损坏 payload、长度上限和存储异常；`scripts/smoke-provider-ui.mjs` 在 1440px 与 390px 真实 Edge 中新增“输入 `Review @src/example.ts ` → 刷新 → 重新选择会话 → 草稿恢复”断言。
- 验证：`npm run typecheck`、`node --import tsx --test web/test/composer-draft.test.ts`（5/5）、`npm run smoke:providers`（1440px/390px 通过）。
- 边界：WP5.1 主项仍未完成（远程浏览器真机验收、其他响应式流程未统一验收）；WP5.2 远程登录、配对短码消费、远程审批写操作与离线恢复仍未实现。该草稿不改变任何会话所有权或发送权限。

### 2026-11-29 · WP5.2a Settings device pairing read-only precondition

- 缺口：`GET/POST /api/auth/device-pairing` 与 blocked/pending contract 已存在，但 Settings 没有入口；用户无法看到已有 intent、短码、过期时间，也无法区分“配对准备”与登录授权。
- API/UI：新增类型化 `api.devicePairing()` / `api.createDevicePairingIntent()`；Settings 新增 Device pairing 区域，显示原始 `blocked` / `pending_confirmation`、not granted、不创建会话/Cookie、无入口点、单次短码与相对过期时间。创建按钮复用现有 POST，409 冲突与未登录 401 都映射为区域内的可见错误。
- 权限边界：服务端 pairing 路由未改；没有远程登录、短码消费、会话建立、Cookie 修改、Host 权限授予、公开入口或 Relay 创建。文案明确“Pairing metadata is not a login and grants no session, cookie, or Host access.”。
- 测试：新增 `web/test/device-pairing.test.ts`（4 项），覆盖 blocked/pending 投影、确定性过期标签、409/401 文案和 HubClient GET/POST 路径；新增 `scripts/smoke-device-pairing.mjs` / `npm run smoke:device-pairing`，用隔离 Hub 与真实 Edge 验证 blocked → 201 pending → 短码/过期 → 重复创建 409 → 清 Cookie 后 401，并在 1440px/390px 检查无横向溢出。
- 验证：`npm run typecheck`、`npm test`（239/239）、`npm run build`、`npm run smoke:device-pairing`、`git diff --check`。
- 边界：WP5.2 总项仍未完成；配对短码消费、远程登录、会话查看/打断/审批/排队/离线恢复均未实现，本切片不代表任何配对设备已被授权。

### 2026-11-29 · WP6.3a / WP5.3c-1 Host failure and recovery history

- 缺口：`HostState` 只保留最后一次 `status`/`errorKind`，`HostConnection` 被替换或 Gateway 重启后，`online → offline → online` 的恢复历史完全丢失；WP5.3c 无法区分首次连接与真实恢复。
- 持久化：新增 `host_events` 表，只在连接真实结算时记录 `unknown|offline → online`、`online → offline`、`offline → auth-required` 等转换；错误摘要路径脱敏且最长 500 字符，按 Host 保留最新 200 条。重复观察同一状态不写事件。历史写入是 best-effort，数据库异常不会改变连接状态或把成功握手降级为失败。
- API/UI：新增只读 `GET /api/hosts/events`（可选 `hostId`、`limit`），不接受写入、不探测、不自动重试。收件箱新增 Host failures and recovery 区域；纯投影只展示失败与“此前确有失败”的恢复，`unknown → online` 不伪装成恢复。会话/turn 失败仍没有持久终态事件源，不在本轮从当前状态推断。
- 测试：`server/test/host-events.test.ts` 覆盖 200 条上限和 Host 过滤；`server/test/api.test.ts` 使用真实 WS fixture 覆盖 online 事件无重复、auth-required/unreachable 稳定 kind、`online → offline → online` 三事件序列与未知 Host 404；`web/test/host-history.test.ts` 覆盖失败/恢复投影、排序、错误摘要和空态。
- 验证：`npm run typecheck`、`npm test`（235/235）、`npm run build`、`npm run smoke:approval-inbox`（1440px/390px）、`git diff --check`。
- 边界：WP5.3c 与 WP6.3 主项仍未完成；没有自动重试、事件推送、跨进程事件总线或会话/turn 失败持久化。

### 2026-11-29 · WP4.6b SSH/WS 传输失败分类与状态快照

- 缺口：`StdioTransport` 关闭时抛出 `app-server exited (code=255, signal=none)`，`WebSocketTransport` 抛出 `websocket error at <url>` / `transport closed`；这些真实文本未命中 `unreachable` 规则，已建立连接掉线会被记成 `errorKind: "internal"`。真实 `exited (code=127, signal=none)` 也未命中 `cli-missing`，而 `spawn ssh ENOENT` 被误报为“Host 缺少 Codex CLI”。
- 修复：`server/src/probe.ts` 同时接受 `exited with code 255` 与 `exited (code=255, ...)`，新增 `transport closed`、`websocket error` 和 OpenSSH 常见不可达措辞（大小写不敏感）；`exited (code=127, ...)` 归为 `cli-missing`；Gateway 自身缺失 `ssh` 可执行文件归为 `internal`，不再声称目标是 Codex CLI。
- 状态快照：SSH HostConnection fixture 在隧道未就绪失败时断言 `status: "offline"`、`errorKind: "unreachable"` 和 `lastErrorAt`；主 fixture 用真实 WebSocket 错误文本模拟已建立连接关闭，断言同一状态组合，随后重连仍清除 `errorKind`。
- 测试：`server/test/unit.test.ts` 增加真实 transport/OpenSSH 文本的分类表；`server/test/codex-input.test.ts` 增加状态快照断言。
- 验证：`npm run build:server`、`node --import tsx --test server/test/unit.test.ts server/test/codex-input.test.ts`（26/26）、`npm test`（231/231）、`npm run typecheck`。
- 边界：未连接真实远端、未修改 UI SSH capability gate、未做真实 SSH 验收；SSH 代理仍丢弃 stderr，认证失败继续保守归为 `unreachable`。本次不改变 approval/输入 `outcome_unknown` 语义与不自动重放策略；WP4.6 主项与 Issue #5 保持 In Progress。

### 2026-11-29 · WP4.5c Agent Host recommendation candidates

- 排序：`rankHostRecommendations` 的候选类型扩展为 local/SSH/Agent；Agent 只有在 fresh、未过期且至少一个资源信号可用时才进入排名。non-Linux/unsupported、offline、stale、error、缺失样本继续进入 `excluded`，WS 保持 unsupported。
- 采样：`GET /api/hosts/recommendation` 只对 enabled local/SSH/Agent 调用既有 15 秒 telemetry 缓存；Agent 经 outbound `exec`，不需要入站端口。路由不启动 Provider、不派发任务、不改变 Host 或会话状态。
- 前端：New Session 已按 `recommendations` 查找 Host 并显示 headroom；Agent Host 现在可获得同一 score/预选提示。手动选择仍可覆盖第一名，推荐失败不阻塞创建。
- 测试：`host-recommendation.test.ts` 覆盖 Agent 与 local/SSH 共同按 headroom 排名、WS unsupported；API Agent fixture 断言 Agent 进入 recommendations、`fresh=true` 且未列为 unsupported；新增 `host-recommendation-display.test.ts` 覆盖 Agent Host 的 headroom 文案、预选提示和缺失/无分数回退。
- 边界：Agent 推荐仅基于可获取的资源指标，不代表模型/Provider 可用性或任务成功率；Windows Agent exec 未验收时可能进入 offline 排除。未接真实开发机，未提交。
- 验证：`npm run typecheck`、`node --import tsx --test server/test/host-recommendation.test.ts web/test/host-recommendation-display.test.ts`、`node --import tsx --test --test-force-exit server/test/api.test.ts`、`npm test`（250/250）、`npm run build`。

### 2026-11-29 · WP4.3a Agent Host telemetry through outbound connector

- 路由：`GET /api/hosts/:id/telemetry` 对 Agent Host 复用现有 Agent `exec` 请求/`execResult` 回执，执行与其他远端相同的 20 秒上限、只读 `/proc`、`getconf`、`df` 脚本；不监听开发机入站端口、不使用 SSH key、不访问默认 Agent 状态。
- 语义：沿用 15 秒缓存和并发去重；Agent 未连接、执行失败或输出不完整归为 `offline`/`stale`，非 Linux 明确 `unsupported`，WS Host 继续 `unsupported`。错误只返回稳定摘要，不暴露 Agent 命令 stderr。
- UI：HostDialog 已有 Resources 按钮与 `fresh/stale/offline/unsupported`、CPU/内存/磁盘展示，不新增写入口；推荐排序仍只取 local/SSH，未改变人工选择边界。
- 测试：API Agent fixture 新增 `execResult` 编排，断言 Agent Host telemetry 为 `fresh`、CPU/内存/磁盘读数、采样时间和无错误；既有 WS unsupported 与 cache 回归保持。
- 边界：非 Linux Agent 不提供指标；未接真实开发机 Agent，未覆盖 Agent 断线中途、exec 超时或权限错误的产品验收。未提交。
- 验证：`npm run typecheck`、`node --import tsx --test --test-force-exit server/test/api.test.ts`、`npm test`、`npm run build`。

### 2026-11-29 · WP4.6c SSH/WS authentication failure classification

- SSH proxy：`StdioTransport` 仅在配置 classifier 时保留最多 16 KiB stderr 尾部，退出时交给纯 `classifySshStderr` 匹配稳定 OpenSSH 认证文本；公开错误固定为 `ssh authentication failed`，原始 stderr 不进入 Host 状态、日志或 API。
- WS：HTTP upgrade 401 通过 `ws` ErrorEvent 文本识别，公开固定为 `websocket authentication failed`；`ready()` 与 `onClose` 使用同一脱敏错误，不返回 URL。403、500、ECONNREFUSED 等保持 `unreachable`。
- 状态：WebSocket 在 `ready()` 阶段失败时，HostConnection 现在按认证文本设置 `auth-required`，而不是先固定 `offline`；错误 kind 仍由现有稳定分类器给出。
- 测试：新增 `server/test/connection-auth.test.ts`（3 项）覆盖 OpenSSH 文本、原生子进程 stderr 脱敏和无泄漏、WS 仅 401 分类；API fixture 新增 HTTP 401 WS Host，断言 probe/Host 状态 `auth-required`、`error=websocket authentication failed`，且不含 URL/401 原文。
- 边界：managed-websocket SSH 启动仍通过受管 SSH 子进程且不捕获 stderr，因此认证失败继续保持 `unreachable`；SSH proxy 的真实主机认证失败与 remote managed tunnel 未做真实 Tier-2 验收。未提交。
- 验证：`npm run typecheck`、`npm test`（250/250）、`npm run build`、`git diff --check`。

### 2026-11-29 · WP5.3c-2 Provider terminal turn failure history

- 事件源：从 Codex app-server 协议 schema 确认 `turn/completed` 的 `params.turn` 含显式 `status` 与 `TurnError`。Gateway 仅在 `status=failed` 时写入 `turn_failures`，不把 `interrupted`、`completed`、缺失通知或当前 session/rollout 快照猜成失败；错误消息路径脱敏并限制 500 字符。
- 持久化：新增 `turn_failures` 表，按 user/Host 隔离，`(host,thread,turn)` 唯一以忽略重放通知；每 Host 保留最新 200 条。写入是 best-effort，数据库异常不改变连接或 turn 状态。
- API/UI：新增只读 `GET /api/sessions/failures`（可选 `hostId`、`limit`），不探测、不读取 Provider、不重试、不重放。收件箱新增 Session failures 区域，纯投影按时间倒序并显示 Host、会话标题回退、turn ID、error code、脱敏错误与时间；Open 只跳转现有会话。
- 测试：新增 `server/test/turn-events.test.ts` 覆盖显式 failed 提取、completed/interrupted/缺失字段拒绝、路径脱敏、去重、用户/Host 过滤和 200 条上限；`web/test/session-failures.test.ts` 覆盖排序、身份去重、空态与缺失标题/消息；API fixture 发送重复 `turn/completed` 并断言只保存一条、Host 过滤与未知 Host 404。
- 范围：不修改审批/输入 owner、不自动重试或重放；未连接真实 `zgca_pro6000`，未提交。未观测到的外部 desktop 会话仍可能没有 `turn/completed` 通知，这是事件源可见性边界，不由快照补猜。
- 验证：`npm run typecheck`、`npm test`（250/250）、`npm run smoke:approval-inbox`（1440px/390px）、`git diff --check`。

### 2026-11-29 · WP4.2g SSH Host 配置完整性

- 契约/UI：`HostInput` 增加 `sshKnownHostsPath` 与 `codexSshTransport`；新增纯投影 `web/src/lib/hostForm.ts`，默认 `proxy`，只有 `kind=ssh` 才提交这两项。`HostDialog` 增加 server-side known hosts 路径和高级 Codex transport 选择，`managed-websocket` 不改变现有 HTTP-only 服务预览或 UI SSH WebSocket/HMR 能力门。
- 测试：新增 `web/test/host-form.test.ts`（6 项），覆盖新建默认 `proxy`、编辑保留 known hosts/managed transport、切换为非 SSH 后不泄漏字段、空值显式 `null` 清空、输入校验；`web/test/service-preview.test.ts` 增加 managed SSH transport 仍不支持浏览器 WS/HMR 的断言。新增 `scripts/smoke-host-dialog.mjs` / `npm run smoke:host-dialog`，用禁用 SSH Host fixture 验证创建/编辑字段回写、代理默认值以及 390px 对话框无横向溢出。
- 范围：仅修改浏览器 API 类型、表单投影、HostDialog、样式、测试与 smoke；未修改 Gateway 核心，未连接真实主机。验收：Host 表单支持 server-side `known_hosts` 路径与 Codex SSH transport（默认 `proxy`），非 SSH Host 不提交 `sshKnownHostsPath`/`codexSshTransport`；390px 窄屏对话框与页面无横向溢出。WP4.2 主项与 Issue #5 保持 In Progress。
- 兼容：`codexSshTransport` 不再参与 Host 身份比对，缺少该字段的旧 SSH 行保存或切换到 `managed-websocket` 后仍保留 verified `path_mappings` 与 `media_refs`；只有 `sshTarget` 等机器身份变化才撤销映射与 ref、清空 verification。可选 `sshPort`/`sshKeyPath`/`sshKnownHostsPath`/`codexSshTransport` 接受 `null` 或空白以显式清除，不再被 PATCH 合并静默保留；非 SSH Host 的 SSH 字段被忽略且不回显。
- 验证：`npm run typecheck`、`npm test`（231/231）、`npm run smoke:host-dialog` 通过。

### 2026-11-29 · WP5.4b3 WSL Tier-1 SSH WebSocket/HMR acceptance

- 夹具：新增标准库 `remote_hmr_fixture.py`，仅绑定远端 `127.0.0.1`，提供 `/`、`/healthz` 和 `vite-hmr` WebSocket；新增受限 `synthetic_stdio_app_server.py`，只接受 Hub 服务 HTTP proxy 所需的 `python3 -c` `command/exec`，不启动模型、不创建 thread/turn。
- 隔离：`smoke-service-ssh-hmr.mjs` 为每轮创建临时 Hub 数据、临时 `HOME`/`USERPROFILE`/`CODEX_HOME`、Windows SSH key、pinned `known_hosts`、WSL 远端根和 loopback `sshd`；Gateway 只连接 `127.0.0.1`，真实开发机、默认 SSH 配置、默认 Codex 会话和凭据均未使用。
- 真实路径：服务页面先经 SSH Host 的 HTTP proxy 返回，再由 Edge 访问 `/svc/<id>/hmr`；Hub 的 SSH service forward 使用 `ssh -N -L` 把远端 loopback WebSocket 接入浏览器。页面从 `HMR marker v1` 更新到 `v2`，协商子协议为 `vite-hmr`。
- 生命周期：浏览器关闭后 Gateway 绑定的 SSH forward 从 1 个降到 0；停止远端 fixture 后浏览器 WebSocket 收到断连且同一 forward 被释放。forward 意外退出的 1011 语义仍由 `server/test/service-sockets.test.ts` 覆盖；本次远端服务主动停止观察到的是正常 close `1000`。
- 验证：`node --check scripts/smoke-service-ssh-hmr.mjs`、`node --test scripts/fixtures/ssh-service/remote-harness.test.mjs scripts/fixtures/ssh-service/wsl-sshd-fixture.test.mjs`（7/7）、两个 Python self-test、`npm run build:server`、`npm run typecheck`、`node scripts/smoke-service-ssh-hmr.mjs`、`git diff --check`。
- 边界：该 smoke 使用受限 `codexSshTransport: proxy` 作为 HTTP proxy 的无模型 app-server fixture；没有覆盖 managed-websocket、`zgca_pro6000`、真实远端用户、SSH PTY、审批 replay/失效或 UI capability gate。WP5.4b4、WP5.4、WP5 与 Issue #6 继续进行中。

### 2026-11-29 · WP5.4b4a WSL managed-websocket Tier-1 acceptance

- 真实路径：新增 `scripts/smoke-service-ssh-hmr-managed.mjs`，显式创建 `codexSshTransport: "managed-websocket"` 的 SSH Host；Gateway 通过 SSH 启动标准库 `fake_codex_app_server.py`，建立独立 app-server `ssh -L`，再用受限 `command/exec` 代理服务 HTTP。
- 验收：真实 Edge 观察 `/svc/<id>/hmr`、`vite-hmr` 子协议和 `HMR marker v1 → v2`；浏览器关闭释放 service forward，远端 HMR fixture 停止后浏览器断连且 forward 归零；fake app-server 日志包含 `initialize` 与服务代理 `command/exec`。
- 隔离：复用临时 WSL `sshd`、临时 key/known_hosts、临时 Gateway 数据与 per-run remote roots；不使用模型、thread、turn、真实 `CODEX_HOME`、真实凭据或 `zgca_pro6000`。`npm run smoke:service-ssh-hmr-managed` 连续运行通过，清理后无本地或远端残留。
- 边界：完成的是 WSL Tier-1 managed-websocket transport；真实开发机/专用账号 Tier-2、自动重连、审批 marker 失效和 UI capability gate 仍待 WP5.4b4 后续切片。

### 2026-11-29 · WP5.4b4b Tier-2 read-only preflight

- 入口：新增 `scripts/tier2-preflight.mjs` 与 `npm run preflight:ssh-tier2`。默认 dry-run 解析命名 profile、叠加显式环境变量、验证隔离合同和本地测试 artifacts，并输出文本或 `--json` 审计报告。
- SSH 边界：每次 preflight 固定 `-F NUL`/`-F /dev/null` 和空 `GlobalKnownHostsFile`，`known_hosts` 必须包含目标主机/端口的可审计条目；只有显式 `--preflight` 与 `CODEX_SSH_TIER2_ALLOW_NETWORK=1` 才运行一次 20 秒上限的只读 SSH command。
- 测试：新增 13 项 preflight 编排测试，覆盖缺失/危险配置、网络门拒绝、known_hosts 错配、注入 runner 单次调用、远端路径逃逸、失败不重试和缺失 profile；与 fixture/config tests 一并纳入 `npm test`。
- 验证：`npm test`（224/224）、`npm run typecheck`、`npm run build`、`node --check scripts/tier2-preflight.mjs`、`python scripts/fixtures/ssh-service/selftest.py`、`python scripts/fixtures/ssh-service/selftest_app_server.py`。
- 边界：本轮未连接 `zgca_pro6000`，未启动 Gateway、模型、thread/turn、审批或远端写操作；真实主机 preflight 需后续人工准备专用账号和一次性隔离目录。

### 2026-11-29 · WP5.4b3 SSH Host WebSocket forward integration

- 路由：`handleServiceUpgrade` 对 `kind: "ssh"` 进入 `openSshTunnel`，经默认 `connectionFor`（测试可注入）取得 HostConnection，仅调用 `connection.forwards.acquire(host.id, host.config, service.port)`；HTTP 代理未改。local 继续直连出口，agent 继续既有 `svcws` 帧隧道，原有鉴权、hostname token 与 disabled 拒绝顺序保持。
- 生命周期：每个 browser tunnel 持有自己的 `SshForwardLease` 与 manager 订阅；forward 建立后复用 `lease.localPort` 建 loopback WS。browser close、browser error、direct socket 失败、manager `stopped`/forward exit、HostConnection `closeAsync` 都走同一个幂等清理：先退订、再 `lease.release()`、再关闭 direct socket，最后关闭 browser。Host 被替换时旧 manager 的 stopped 事件会关闭旧 tunnel 并释放订阅。
- SSH 存活探测：共享 `sshOptions` 加入保守的 `ServerAliveInterval=15` / `ServerAliveCountMax=3`，覆盖 service forward、managed SSH 隧道和 one-shot SSH；manager 与 managed SSH 回归测试断言这些参数。未做真实 SSH 网络验证。
- 安全边界：forward 意外退出只以 1011 关闭匹配 `hostId + remotePort + localPort` 的 browser tunnel，不改 HostConnection 状态、transport、pending approvals 或服务映射；agent 帧和 agent disconnect 现在只作用于 `mode: "agent"` 的 tunnel，不能误伤 SSH/local tunnel。UI capability gate 未改，SSH 预览菜单仍不会承诺 WS/HMR。
- 测试：`server/test/service-sockets.test.ts` 增至 10 项，新增 SSH echo（同一 forward lease）、forward exit 仅关闭绑定 tunnel、browser close 释放 lease/订阅、HostConnection close 关闭 tunnel 并退订；`server/test/ssh-forward-manager.test.ts` 增至 9 项，覆盖 readiness 失败回收和 manager 关闭后的 acquire 拒绝。fake runtime 不执行真实 SSH。原有 local/hostname/disabled/鉴权/agent 回归保持。
- 验证：`npm run typecheck`、`node --import tsx --test server/test/service-sockets.test.ts server/test/ssh-forward-manager.test.ts`（19/19）、`npm test`（201/201）、`npm run build`、`git diff --check`。
- 未完成/限制：本段只记录 forward manager 基础与 server socket 接入；Tier-1 WSL Edge HMR 验收见本轮后续段落。仍未覆盖真实 `zgca_pro6000`、自动重连、审批 marker 失效和 UI capability gate。WP5.4b4、WP5.4 与 Issue #6 保持进行中。

### 2026-11-29 · WP5.4b3 SSH forward lifecycle foundation

- 抽象：新增 `server/src/rpc/sshForwardManager.ts`，以 Host + 远端 service port 为键管理 `ssh -N -L` 生命周期。并发 `acquire` 共享同一个 forward、分配一个本地端口并引用计数；最后一个 lease `release` 时才结束进程。意外退出只广播 `SshForwardExit` 给绑定 tunnel，不读写 Host 状态或 app-server transport。
- 解耦：forward 进程不进入 `managedChildren`，也不由 `trackManagedChild` 的 close 回调关闭 transport。`HostConnection` 只持有一个独立 manager；`closeAsync` 追加 `closeAll()`，使禁用 Host、配置替换与 Gateway 关闭都能清理 forwards；manager 关闭后拒绝新的 acquire。`acquire` 在 disabled Host、缺失 target 或非法 port 时于 spawn 前拒绝，SSH 子进程启动后还需通过有界 loopback listener readiness probe。
- 参数复用：把 `quote`/`sshOptions`/`sshArgs`/`remoteCommand` 移到 `server/src/rpc/ssh.ts`，`HostConnection` 与 forward manager 共用同一组 SSH 参数约定；forward 额外固定 `-N`、`ExitOnForwardFailure=yes` 与 loopback `-L`，不注入 `CODEX_HOME`。
- 测试：新增 `server/test/ssh-forward-manager.test.ts`（9 项），覆盖同一远端端口单飞、不同端口独立、意外退出只关闭绑定 tunnel、旧 lease 不误杀 replacement、`closeHost`/`closeAll`、disabled/非法参数/启动失败后重试、readiness 失败回收子进程、关闭后拒绝 acquire、`HostConnection.closeAsync` 清理与不把 Host 标记 offline，以及顽固子进程的有界关闭。`package.json` 的测试清单已纳入。
- 验证：`npm run typecheck`、`node --import tsx --test server/test/ssh-forward-manager.test.ts`（8/8）、`npm test`（197/197）、`npm run build`、`git diff --check`。
- 未完成/限制：`handleServiceUpgrade` 已接入 SSH Host，但 UI 仍只承诺 HTTP；未接入真实 `zgca_pro6000` 或 WSL SSH Tier-2，未验证真实 SSH 权限、延迟、远端应用 ready、审批 marker 失效与 WS HMR。manager 未做远端自动重连；当前 readiness 只覆盖本机 listener。WP5.4b3、WP5.4、WP5 与 Issue #6 保持进行中。

### 2026-11-29 · WP3.1b read-only request inventory and handoff diagnose

- 契约：新增纯 `server/src/requestInventory.ts`，按当前 app-server `ServerRequest` union 固定分类 command/file-change/permissions/apply-patch/legacy exec approval、user input、MCP elicitation、dynamic tool call、auth refresh 与 attestation；未知方法保持 `other`，不凭方法名猜测审批。`GET /api/hosts/:id/requests` 保留 `requests`、`connected`、`hostStatus`，并加入同快照的 `inventory`（`total`、`byCategory`、`byMethod`、`items`）。
- Diagnose：新增只读 `GET /api/hosts/:id/sessions/:sid/input-control/diagnose`，复用 `inspectCodexHandoffState` 的 `thread/read`、`thread/queue/list` 与当前 pending 列表，返回 active turn、queued input、pending approvals、按 method 分类的请求、owner 状态与 blockers；`handoffReady` 仅在无 blocker 时为 true。该路由不调用 `beginHandoff`/`transfer`/`resume`，不写 switching，不发送任何 request response。
- 收件箱：`ApprovalInboxDialog` 不再只显示“其他请求数量”，改为只读行展示 Host、thread、精确 method、相对时长与 Open；有 thread 才提供导航，无 thread 显示 No session。仅 command/file-change approval 保持原有可操作路径，其他请求零 decision POST。
- 验证：新增 `server/test/request-inventory.test.ts`（3 项）；扩展 `server/test/api.test.ts` 断言 inventory 与 diagnose 只发送 `thread/read`、`thread/queue/list` 且不产生 response；扩展 `web/test/approval-inbox.test.ts`（11 项）覆盖 inventory 分类和不可路由审批；扩展 `scripts/smoke-approval-inbox.mjs` 发布一个 approval 与一个 `item/tool/requestUserInput`，在真实 Edge 的 1440px 与 390px 检查两类只读行、两类 Open 导航和零 decision POST。`npm run typecheck`、`npm test`（189/189）、`npm run build`、`npm run smoke:approval-inbox` 和 `git diff --check` 通过。
- Issue 语义：该切片只推进 WP3.1 的请求可见性与 handoff 前置诊断；不完成其他 server-request 应答、owner/handoff 竞态、Gateway 重启或 SSH PTY。GitHub WP3 Issue #4 保持 Open / In Progress，WP3.1 总项仍未完成。

### 2026-11-29 · WP5.4b2 hostname Vite HMR and cookie acceptance

- 入口：新增 `CODEX_HUB_SERVICE_SCHEME`，默认仍为 HTTPS；验收使用 `CODEX_HUB_SERVICE_DOMAIN=localhost:<hubPort>` 与 `CODEX_HUB_SERVICE_SCHEME=http`，浏览器直接访问 `http://<label>.localhost:<port>/`，不修改 hosts、不配置 DNS/TLS、不使用真实凭据。
- 协议：hostname HTTP 和 WS 仅在 query `token` 等于 `service.token` 时消费并移除认证 token；`ch_service` Cookie 已认证时，同名应用 query token 保留。首个 service token 请求铸造 host-only `ch_service`，Hub `ch_session` 不进入服务子域，浏览器 Cookie 仍不转发给上游应用。
- 验收：新增 `npm run smoke:service-hostname`，使用隔离 Hub 数据目录、随机登录凭据、合成 Agent Host 与 Vite 6。真实 Edge 验证 Hosted/脱敏预览 UI、首请求 Cookie、无 token 的 Cookie 复用、HTTP echo 保留 `token=app-token`、WS 经 hostname origin 完成 `src/main.js` HMR 更新。
- 验证：`npm run typecheck`、`npm test`（185/185）、`npm run smoke:service-hostname`、`git diff --check`。
- 未完成/限制：hostname 预览仍依赖通配子域或本机 `*.localhost` 映射；SSH-kind WebSocket runtime 生命周期仍未验收，因此 SSH 预览继续只承诺 HTTP。WP5.4b 总项、WP5.4、WP5 与 Issue #6 保持进行中。

### 2026-11-29 · WP5.4a service preview transport and proxy policy

- HTTP：loopback 目标固定为 HTTP，不信任 `x-forwarded-scheme`；请求 Cookie 去除 `ch_session`/`ch_service`。path-prefix redirect 归一化到服务路径，且不转发上游 `Set-Cookie`；hostname 模式抑制 scheme 绝对 redirect，过滤保留名 Hub Cookie，并删除应用 Cookie 的 `Domain` 属性。
- WebSocket：`local` Host 通过 Hub 认证后直连 `127.0.0.1:<port>`；`agent` Host 继续用既有 `svcws` 隧道；`ssh` Host 未启用直连。仅 hostname 模式清除用于 Hub 服务认证的 `token` query；path-prefix 模式保留应用 query。浏览器 Cookie 不转发到上游，disabled Host fail-closed、预连接消息缓冲及关闭清理均有隔离测试。
- 测试稳定性：`npm test` 先单次构建 `server/dist`；产物陈旧时，独立测试进程编译到各自的 `server/dist/fixtures/<pid>`，避免多个 Node test worker 同时截断共享输出。`npm test` 连续复跑 179/179 通过。
- 验证：`npm run typecheck`、`npm run build`、`node --import tsx --test server/test/service-sockets.test.ts`（6/6）、`git diff --check`。
- 未完成/限制：未做真实浏览器或 Vite HMR smoke；本地 WS echo 不代表完整 HMR。path-prefix 仍与 Hub 同源且丢弃应用 Cookie，不提供安全隔离；hostname 仅支持 host-only 应用 Cookie，绝对 `Location` 会被抑制，服务应使用相对 redirect。服务管理 UI 的能力说明/警告、端口预览完整体验及 SSH-kind WS 仍待后续。WP5.4 总项及 GitHub #6 保持 In Progress。

### 2026-11-29 · WP5.4b1 path-prefix Vite HMR preview

- 协议：path-prefix 服务代理保留 `/svc/<id>/...` 上游路径，HTTP、直接资源 Referer fallback 与 WebSocket upgrade 一致；应用以 Vite `--base=/svc/<id>/` 挂载，不再需要测试中间件补前缀。hostname WS 仅在 query `token` 等于 `service.token` 时剥离认证 token，应用 token 保留。
- 预览 UI：`servicePreview` 纯投影返回模式、脱敏展示 URL、真实导航 URL、WS 能力与警告；仅接受 http/https 的生成子域或 `/svc/<id>/` path-prefix URL。disabled Host 与非法 URL 禁用导航；SSH 保留 HTTP 预览但不显示 HMR 提示。长 label 在 390px 允许换行且不产生横向溢出。
- 验证：真实 Edge + Vite 6 smoke 通过 UI 创建映射并确认预览，页面经 Hub WS 隧道完成 `src/main.js` HMR 更新；1440px HMR、390px 警告/长 label 布局通过。`web/test/service-preview.test.ts` 5 项、`server/test/service-sockets.test.ts` 6 项、typecheck 通过。hostname 真实浏览器验收、SSH WS 生命周期和服务预览实际端口体验仍未完成；WP5.4b、WP5.4、WP5 与 Issue #6 保持进行中。

### 2026-11-29 · WP5.3a read-only approval inbox

- 能力：新增跨 Host 只读审批索引，只显示在线 Host 上可路由的 Codex command/file-change approval；每次刷新先拉取最新 Host 状态，显示 Host、会话、请求摘要与时间，并区分其他未支持请求、Host 扫描失败、offline、auth-required 和 unknown。offline/unknown/auth-required 不会被误报为空审批。每 15 秒轮询并支持手动刷新。
- 操作边界：收件箱只调用现有 `GET /api/hosts/:id/requests`；无批准/拒绝按钮、无新服务端路由、无审批写请求。`Open` 关闭收件箱并跳转至对应 Host/session，由原会话处理审批。该读取现在在同一次 Hub 快照中返回 `requests`、`connected` 与 `hostStatus`，因此 Host 在请求之间掉线不会被误报为“在线且为空”；15 秒刷新不会让慢扫描持续作废自身。
- UI/测试：桌面 Rail 与窄屏入口可打开对话框；新增 `web/src/lib/approvalInbox.ts` 与 `web/test/approval-inbox.test.ts`（10 项）。`scripts/smoke-approval-inbox.mjs` 使用隔离 Hub 与 app-server fixture，并添加未连接 Host；在 1440px 和 390px 验证空/未知状态、pending approval 展示、Hub 列表请求失败后旧行清空并可恢复、会话跳转、审批及通用 request 回执零 POST、长 Host 名与页面无横向溢出。
- 验证：`npm run typecheck`、`npm test`（167/167）、`npm run build`、`npm run smoke:approval-inbox`、`node --check scripts/smoke-codex-ssh-approval.mjs`、`git diff --check` 通过。
- Review 修复：`GET /requests` 快照解释抽为纯函数 `scanApprovalRequests`，只有 `connected: true` 且 `hostStatus: "online"` 才计入成功扫描；断连时丢弃请求列表并把残留 `online` 归为 `unknown`。Host 列表请求失败时清除旧 inbox 与旧检查时间，避免陈旧审批继续显示。首次 Host 列表失败的空态改报“审批状态不可用”。同步修正 `scripts/smoke-codex-ssh-approval.mjs` 的新回执断言。
- 未完成/风险：其他 server-request 类型只计数，不展示或操作；没有聚合持久化委派结果；当前 Host 在线状态不是恢复历史，也没有会话/turn 失败事件历史；真实 Codex CLI/SSH Host 与真实离线网络故障场景未验收。WP5.3 与 GitHub #6 保持进行中。

### 2026-11-29 · WP5.3b persisted delegation results inbox

- 能力：复用 `GET /api/delegations` 的持久化 plan + `execution`，在收件箱按只读 Delegation results 展示 terminal `failed` 与 `completed_with_diff`；按 `endedAt ?? updatedAt` 倒序，每 plan 最多一条。只接受持久化 execution 状态，不读取 queue、不根据 Host 当前在线状态推断历史，不展示 queued/running/canceled。
- 操作边界：新增纯投影 `web/src/lib/delegationInbox.ts`；`Review` 只关闭收件箱并打开已有 `DelegationReviewDialog`，通过可选 `initialDelegationId` 预选对应 plan。预选与列表均不创建 dispatch intent、不 retry、不 cancel、不 cleanup、不 merge、不 apply、不 execute；没有新增服务端路由或执行能力。
- UI/测试：`web/test/delegation-inbox.test.ts`（4 项）覆盖 terminal 过滤、排序、失败/差异字段与空投影；`scripts/smoke-delegation-inbox.mjs` 使用隔离 Hub，经现有 fixture executor 生成一个 `completed_with_diff` 和一个持久化 `failed`，验证空态、排序、Failed/Diff 行、预选 Review 跳转、零委派写请求及 1440px/390px 无横向溢出。
- 验证：`npm run typecheck`、`npm test`（171/171）、`npm run build`、`npm run smoke:delegation-inbox`、`git diff --check`。
- 未完成/风险：WP5.3 总项仍未完成；WP5.3c 的会话/turn 失败与 Host 恢复历史依赖 WP6.3 持久状态/事件模型；收件箱不重试、清理、合并或应用，真实 Provider 执行仍未启用。GitHub #6 保持进行中。

### 2026-11-29 · realpath test fixture isolation

- 根因：多个 Node test 文件并行运行时各自编译到共享 `server/dist`；TypeScript 输出短暂截断期间，realpath 测试可能读到不完整模块。
- 修复：`server/test/host-path-realpath.test.ts` 编译至独立的 `server/dist/realpath-test` 子目录，并从该 fixture 导入模块；新增隔离与 `HostPathError` 导出回归断言。
- 验证：realpath 定向测试 8/8，通过并发复现组 50/50；当前工作区全量 `npm test` 167/167。其他旧测试 fixture 仍有共享输出目录，若再次观察到同类竞态，应继续隔离。

### 2026-11-29 · WP3.1 same-runtime Provider approval replay

- 前置：smoke 现在在创建 workspace-scoped SSH session 前，先通过真实 Gateway API 调用 Workspace `verify` 并要求 `verified`；不绕过产品的路径授权边界。
- 隔离：使用临时 Hub 数据、SSH key/known_hosts、WSL sshd、Workspace、`CODEX_HOME` 与 loopback 合成模型端点。Windows 与 Linux Codex CLI 均为 `0.172.0`；approval replay 阶段保持同一个远端 app-server PID。
- 正例：observer A 收到 pending command approval 并断开 WebSocket；observer B `thread/resume` 同一 thread 后收到相同 `turnId`/`itemId` 的 request 与完整 payload，并使用 B 连接实际收到的 request ID，在确认 `availableDecisions` 含 `cancel` 后取消。turn terminal、thread idle、marker 不存在。
- 负例：独立 observer A 创建并持有 pending approval，断开后由 observer B resume 并取消；observer C 后续 resume，在固定 2 秒窗口内没有收到已解决审批的重放。两次运行观察到相同原生 JSON-RPC ID 是 Codex `0.172.0` 的版本特定结果，不声称所有版本都必须保留 ID。
- 验证：完整 `scripts/smoke-codex-ssh-approval.mjs`（Windows-to-WSL）通过；`npm run typecheck`、`npm test`（156/156）、`npm run build`、`node --check scripts/smoke-codex-ssh-approval.mjs`、`git diff --check` 通过。
- 范围：只验证同一存活 app-server 内的客户端 observer 断连/恢复与 command approval replay；不覆盖 Gateway 重启或 Provider runtime 重启、其他 server-request 类型、owner/queue/handoff 竞态、本机 TUI attach 到 SSH Host，也不启用 SSH PTY。

### 2026-11-29 · WP10.1a–WP10.3a read-only Markdown memory scope

- 契约：新增纯 `server/src/memoryScope.ts`，固定三类 descriptor：`AGENTS.md` 为 `rules/instruction`（优先级 1），`PROJECT_MEMORY.md` 为 `project_memory/fact_and_decision`（优先级 2），用户级 `MEMORY.md` 为 `user_memory_index/index` 但 `scope: "user"`、`readable: false`、`status: "unresolved"`。所有文档 `writable: false`、`automaticWrite: false`、`requiresHumanConfirmation: true`。
- 索引：`GET /api/workspaces/:id/memory` 只接受当前用户、当前 Host 且 `PathMapping` 为 `verified` 的 Workspace；返回 descriptor 与 `memory-index-v1` 投影。`PROJECT_MEMORY.md` 只解析 `##` 条目；`source`/`date`/`applies-to` 必需，`status: stale` 与 `stale-reason` 可标记过期；缺字段、非法日期或非法状态进入 `diagnostics`，不进入 `entries`。代码围栏内的标题忽略。
- 读取：新增 `server/src/memoryRead.ts`，本地 fs 与 SSH `sh` 均只读 `AGENTS.md`/`PROJECT_MEMORY.md`，每份最多 64 KiB；拒绝符号链接、非文件与 realpath 越界。WS/Agent Host 保持 `platform_unsupported`；`index.boundaries` 明确无跨项目、跨 Host、用户 home 读取、文件写入和 Provider 调用。
- 写入边界：`POST /api/workspaces/:id/memory/diff-intent` 只返回 `memory-diff-intent-v1` 行 diff 与 `409 memory_write_blocked`，`apply: "blocked"`、`writeAuthority: "none"`；不创建、覆盖、改名或删除文件。
- 测试：新增 `server/test/memory-scope.test.ts`（7 项）覆盖 descriptor 分离、条目 provenance/stale/diagnostics、路径名限制、缺失文档、本地与 SSH 有界读取、截断和 blocked diff；`server/test/api.test.ts` 增加真实 HTTP fixture，覆盖 descriptor/index、`Cache-Control: no-store`、非法文档 400、diff intent 409 与源文件未改写。
- 验证：`npx tsc -p server/tsconfig.json --noEmit`、`node --import tsx --test server/test/memory-scope.test.ts`（7/7）、`node --import tsx --test server/test/api.test.ts`（1/1）。
- 范围与限制：没有用户级 `MEMORY.md` 解析/链接生成、真实人工确认写入、回滚、UI、数据库条目存储或跨项目汇总；本切片不 commit，由主线程统一验证。

### 2026-11-29 · WP8.6b dispatch intent 审查与显式决定

- 投影：新增纯 `describeDelegationDispatchIntent`，把缺省、queued、blocked、confirmed、canceled 转为稳定视图；`doesNotDispatch: true` 与 `dispatchAuthority: "none"` 为字面常量；只有 `currentState === "queued_for_confirmation"` 且非终态时才派生 `canConfirm`，blocked/unknown 不产生确认入口。
- API：`web/src/lib/api.ts` 增加 `delegationDispatchIntent`、`createDelegationDispatchIntent`、`confirmDelegationDispatchIntent`、`cancelDelegationDispatchIntent`，复用现有 `request` 与 404/ApiError 语义；未新增服务端路由或写权限。
- UI：`DelegationReviewDialog` 在现有计划/执行/Diff 审查中新增 Dispatch intent 区，显示持久状态、重算 `currentState`、checks（pass/fail/unknown）、unknown 与 blockers。显式操作仅创建待确认意图、取消意图，以及带二次确认的 `Confirm decision`；二次确认写明只记录决定、不启动任务、不联系 Provider，终态不再显示操作按钮。
- 测试：`web/test/delegation-review.test.ts` 新增 4 组投影测试与 1 组 typed 路径测试（GET/create/confirm/cancel 的 URL 与 method），13/13 通过。`scripts/smoke-delegation-review.mjs` 在 1440px 创建并取消 blocked 意图、创建并二次确认 queued 意图，在 390px 验证 canceled/confirmed 终态与无操作按钮；水平溢出检查保留。
- 验证：`npx tsc -p web/tsconfig.json --noEmit`、`node --import tsx --test web/test/delegation-review.test.ts`（13/13）、`npm run build:web`、`node scripts/smoke-delegation-review.mjs`（1440px/390px）通过。仓库级 `npm run typecheck` / `npm run build:server` 当前被并发新增的 `server/src/memoryScope.ts` 类型错误阻塞，非本切片文件；本切片未改 server。
- 边界：不自动调度、不 execute、不 merge/apply、不运行 acceptance；intent confirmed 仍只是人工决定记录。未 commit。

### 2026-11-29 · WP3.4/WP3.5 provider capability labels and input pass-through

- 契约：新增纯 `web/src/lib/providerCapability.ts`，把 `CapabilitySupport` 统一映射为 `Supported | Unknown | Not supported` 与 `ok | warn | muted` tone；`availability` 也有稳定标签。缺失 descriptor 一律报告 `unknown`，不从 Provider 名称推断。
- Composer：`send`/`interrupt` 仅由 capability 决定可用性，`unknown` 与 `unsupported` 都关闭写路径，并在输入区上方显示 `Send · Unknown` / `Native / · Not supported` 等 chip，不再只用笼统的 “Sending is unavailable”。
- 原生输入：`slash: unsupported` 才拦截 slash 形草稿并给出原因；descriptor 存在且为 `supported`/`unknown` 时草稿原样透传，不重写、不伪装本地命令。工作台 `@file` picker 仅在 `mention: unsupported` 时接管 `@`；`supported`/`unknown` 时保持 CLI 输入原样。descriptor 读取失败保留原有保守拦截/兼容行为。
- 测试：新增 `web/test/provider-capability.test.ts`（6 项），覆盖标签/tone、缺失 descriptor、chip 过滤、slash 拦截/透传、mention picker 边界和未知写路径关闭；已加入 `package.json` 测试清单。
- 浏览器 smoke：`scripts/smoke-provider-ui.mjs` 增加 Composer capability chip 断言，在 1440px/390px 确认 Codex 的 `Native / · Not supported` 与 `Native @ · Not supported` 可见，并沿用 slash 拦截、`@file` 选择和水平溢出检查。
- 验证：`npm run typecheck`、`node --import tsx --test web/test/provider-capability.test.ts`（6/6）、`node --import tsx --test server/test/unit.test.ts`（18/18）、`npm run build:web`、`npm run smoke:providers`（1440px/390px）、`git diff --check`。
- 范围与限制：未触碰 `delegation*` / `remoteEntry*`，未执行真实 CLI、未读取真实会话、未提交。AGY 的 `slash`/`mention: unknown` 现在原样透传而非由工作台拦截；该通道是否真的由 AGY 原生解释仍需 Provider 验收，不能据此声明原生 `/`、`@` 已接入。

### 2026-11-29 · WP5.2/WP5.6 device pairing intent boundary

- 入口：`GET /api/auth/device-pairing` 与 `POST /api/auth/device-pairing` 挂到现有 `authRouter`，未改 `server/src/index.ts`；两者均使用 `requireUser`，未认证返回 401，响应带 `Cache-Control: no-store`。
- 契约：新增纯 `server/src/devicePairing.ts`，固定 `revision: "device-pairing-v1"`、`readOnly: true`、`autoAuthorize: false`、`authorization.status: "not_granted"`、`grantsSession: false`、`grantsHostAccess: false`。`sessionBoundary` 明确当前用户必须已登录、沿用 `ch_session`、不创建会话、不修改 Cookie；`exposure.publicBindCreated: false`、`entrypoint: "none"`、`relay: "not_configured"`。
- 状态：没有 pending intent 时返回显式 `blocked` 与 `no_pending_pairing_intent`；`POST` 生成 10 分钟、单次使用的 pending code 并返回 `pending_confirmation`，同一用户在有效期内再次 `POST` 返回 409 `pairing_intent_active`。任意入口都不会自动授权，也不会发放或刷新会话 Cookie。
- 边界：pending intent 仅存进程内 Map，不落库；没有公网暴露、真实 Relay、长期密钥、设备记录、设备撤销、CSRF/CSP/ Cookie 策略变更，也没有把 code 消费接入任何登录或 Host 授权路径。`consumePairingIntent` 只退休意图并返回布尔值，供后续安全切片使用。
- 测试：新增 `server/test/device-pairing.test.ts`（4 项）覆盖 blocked、pending 元数据、单次消费与过期、有效期内的 code churn 阻断；`server/test/api.test.ts` 覆盖匿名与认证 GET、POST 201、无 Set-Cookie、pending 读取、重复 POST 409。已加入 `package.json` 测试清单。
- 验证：`npx tsc -p server/tsconfig.json --noEmit`、`node --import tsx --test server/test/device-pairing.test.ts`、`node --import tsx --test server/test/api.test.ts`、`git diff --check`。
- 范围与限制：未实现真实设备确认、扫码/配对 UI、设备会话、撤销或远程写操作；本次不 commit，由主线程统一验证。

### 2026-11-29 · WP6.4b/WP9.4b manual merge/apply read-only preflight

- 契约：新增 `GET /api/delegations/:id/apply-preflight` 与 `server/src/delegationApply.ts`。响应固定 `revision: "delegation-apply-preflight-v1"`、`applyMode: "manual_confirmation_only"`、`executionAuthority: "none"`、`requiresHumanConfirmation: true`；`state` 为 `ready_for_human_confirmation | blocked | outcome_unknown`，`blockers` 汇总所有非 `pass` 的稳定 check ID，`source` 与 `execution` 给出本次读取的分支/commit/clean 与 receipt 摘要。
- 再校验：每次 GET 重新读取 `readonly` 权限、Host 存在/启用/local、Workspace current `verified` mapping 与计划 root 一致、canonical Git repository root、source checkout branch/HEAD/clean、receipt branch 的 `aiaw/delegation-*` 归属与存在性、worktree 是否位于 `CODEX_HUB_DATA/delegation-worktrees`（含 symlink/canonical 检查）且已注册到该 branch、worktree HEAD 是否等于 branch tip、branch 是否仍以 receipt base commit 为祖先、cleanup 是否已记录。任何失败或无法读取的路径/Git 观察都进入 `checks`，不会被当作可合并。
- 幂等与 unknown：GET 不写数据库、不持久化确认状态；重复读取只重算，仅 `evaluatedAt` 变化。queued/running、Gateway 重启后的 `operation_outcome_unknown`、或 Git 读取不确定都会使 state 为 `outcome_unknown`，优先于确定失败；`operation_outcome_unknown` 不会被重放或当作 ready。
- 边界：不 merge/apply、不 checkout/reset/advance/push、不清理 worktree、不运行 acceptance profile、不打开真实 runner；未修改队列前端 UI、`db.ts` 或 `index.ts`。真正的人工确认/放弃状态、merge/apply 执行和操作日志仍待后续安全切片。
- 测试：新增 `server/test/delegation-apply.test.ts`（5 项）覆盖 ready/只读幂等、queued 与 outcome-unknown、篡改 worktree/外部 branch、dirty source 与 readonly 计划、cleanup 后阻断；纳入 `package.json`。
- 验证：`npm run typecheck`、`node --import tsx --test server/test/delegation-apply.test.ts`（5/5）。

### 2026-11-29 · WP5.6a remote entry capability inventory

- 入口：`GET /api/auth/remote-entry` 挂到现有 `authRouter`，未改 `server/src/index.ts` 的共享路由表；`requireUser` 保证未认证返回 401，响应带 `Cache-Control: no-store`。
- 契约：新增纯 `server/src/remoteEntry.ts`，固定 `revision: "remote-entry-v1"`、`readOnly: true`、same-SPA/响应式手机入口标记。`gateway.exposure` 分类 `loopback` / `all_interfaces` / `specific_address`；明确记录 Cookie `ch_session`、`HttpOnly`、`SameSite=Lax`、当前 `Secure=false`、TTL；记录 CSRF `not_enforced`、CSP `not_set`、Relay `not_configured`，并列出可读 warnings。
- 边界：本切片只声明现状，不改变 HOST/PORT、Cookie、CSRF、CSP、CSP header 或 Relay；没有公网默认暴露、配对流程、远程写操作或真实 Relay。手机入口仍复用同一 React SPA 的现有响应式布局。
- 前端：`web/src/lib/api.ts` 增加 typed `api.remoteEntry()`；`web/src/lib/remoteEntry.ts` 生成只读行与 tone；`SettingsDrawer` 增加 “Remote entry” 区块，显示 Bind、Exposure、Session、CSRF、CSP、Relay 和 warnings，无操作按钮。新增 wrapping 样式避免窄屏溢出。
- 测试：新增 `server/test/remote-entry.test.ts`（3 项）覆盖 bind 分类、descriptor 与非 loopback warning；`server/test/api.test.ts` 增加未认证 401、认证 200、`no-store`、响应形状断言；新增 `web/test/remote-entry.test.ts`（2 项）覆盖视图标签/tone 与 `/api/auth/remote-entry` HubClient 路径。三份测试已加入 `package.json` 清单。
- 验证：`npx tsc -p server/tsconfig.json --noEmit`、`npx tsc -p web/tsconfig.json --noEmit`、`node --import tsx --test server/test/remote-entry.test.ts web/test/remote-entry.test.ts`（5/5）、`node --import tsx --test server/test/api.test.ts`（1/1）、`git diff --check`。
- 范围与限制：未实现远程登录配对、CSP/CSRF 强制、Secure Cookie 开关、子域名/隧道入口、PWA、设备撤销或真实 Relay；本次不 commit，由主线程统一验证。

### 2026-11-29 · WP8.6a bounded delegation plan review contract

- 契约：新增 `GET /api/delegation-reviews`、`GET /api/delegation-reviews/:id`、`POST /api/delegation-reviews`、`POST /api/delegation-reviews/:id/confirm`、`POST /api/delegation-reviews/:id/cancel`。创建接受 1–20 个唯一 `planIds`、`maxRounds`（1–3，默认 1）和可选 `aggregationAgentId`；未知计划 404、重复 400、已取消/过期计划 409 `review_plan_terminal`。
- 投影：`review` 仅暴露 `pending_confirmation | confirmed | canceled`、声明轮次上限、`rounds.execution: "blocked"`、`aggregation.mode: "main-agent"` 与 `summaryStatus: "not_generated"`。`graph` 在读取时由当前计划和 execution 行计算节点、`dependsOn` 边、未解析计划 ID 和队列计数，不写回状态。
- 确认：`confirm` 仅在 `pending_confirmation` 执行一次，重新读取计划并拒绝后来取消/过期的计划；重复确认或取消已确认评审返回 409 `conflict`。`cancel` 同样只接受 pending。所有路由不建立 Provider 连接、不启动 turn、不生成汇总、不执行验收命令、不接受自由聊天轮次。
- 数据库：新增 `delegation_reviews` 表，`plan_ids` 为 JSON 文本，读取时非法 JSON 回退空数组；旧数据目录通过 `CREATE TABLE IF NOT EXISTS` 补表。确认/取消为单次 SQL 转换，不覆盖已确认时间。
- 测试：新增 `server/test/delegation-review-contract.test.ts`（3 项）覆盖用户隔离、单次确认/取消、畸形 `plan_ids`、依赖图投影与无写入；`server/test/api.test.ts` 覆盖创建/列表/详情、投影字段、参数与终态校验、确认/取消竞态、过期后确认拒绝，并断言全程零 Provider RPC。
- 验证：`npm run typecheck`、`node --import tsx --test server/test/delegation-review-contract.test.ts`（3/3）、`node --import tsx --test server/test/api.test.ts`（1/1）。
- 范围与限制：本切片没有多 Agent 轮次执行器、Provider 汇总、自由群聊、计划草案编辑、评审结果回注、队列自动启动、merge/apply 或 UI；`confirm` 只是用户决定记录，不启动任何任务。本次不 commit。

### 2026-11-29 · WP8.5c delegation queue read-only UI projection

- 入口：`DelegationReviewDialog` 打开时并行读取 `GET /api/delegations/queue`；`web/src/lib/api.ts` 新增 typed `api.delegationQueue()` 与 `DelegationQueueResponse`，只读 GET，不新增执行、取消、清理或 merge/apply 路径。
- 列表：每个 plan 的状态 chip 优先显示 `queueState`（`blocked_by_dependencies`/`ready`/`active`/`terminal`）；队列找不到该 plan 时显示 `unknown`，同时用 `title` 保留 plan/execution 状态提示。队列读取失败只显示不可用说明，不覆盖 delegation 列表或详情错误。
- 详情：Plan 区域显示 Queue state、Queue execution status、Depends on 与 Blocked by；依赖使用稳定 ID 的前 8 位短 ID，空依赖显示 `none`，队列缺失时 Blocked by 明确为 `unknown`。Plan 区域标注 “Read-only scheduling projection. Plans are not started automatically.”，不自动排队、不启动 runner、不运行验收命令。
- 测试：`web/test/delegation-review.test.ts` 增至 8 项，覆盖 blocked 投影、缺失队列显式 unknown、持久化 `dependsOn` 回退、短 ID 与 HubClient `/api/delegations/queue` 路径；`scripts/smoke-delegation-review.mjs` 使用隔离 Hub 创建 terminal/ready/blocked 三个 plan，在 1440px 与 390px 断言三种 chip、依赖短 ID、只读语义、无写按钮和页面无横向溢出。
- 验证：`npm run typecheck`、`node --import tsx --test web/test/delegation-review.test.ts`（8/8）、`npm run build`、`npm run smoke:delegation-review`、`git diff --check`。
- 范围与限制：未实现依赖编辑、队列持久化、自动启动、并行调度、真实 executor、merge/apply 或 SSH executor；本次只改 web、smoke 与进度文档，不 commit，由主线程统一验证。

### 2026-11-29 · WP8.5b acceptance profile metadata and blocked semantics

- 契约：`POST /api/delegations` 接受可选 `acceptanceProfiles`，注册表为 `lint`/`unit`（版本 `1`）。最多 4 个；非字符串、未知 ID、重复 ID 或超量返回 400 `validation_failed`，空数组允许。`acceptanceCommands` 变为可选旧字段，仍按 1-8 条校验并兼容读取/展示，但不具备任何执行权限。计划可以只带 profiles、只带旧 commands、两者都带或都不带。
- 类型分层：`DelegationPlan` 为公开契约，`acceptanceProfiles` 是 `[{ id, version, status }]` 且包含常量 `acceptanceExecution: "blocked"`；`DelegationRow` 单独保存 `acceptanceProfileIds`，队列与依赖校验只消费窄化的持久字段，避免客户端与服务端类型混用。已知 profile 为 `recorded`，遗留/未来未知 ID 为 `unsupported`，两者都不表示执行或通过。语义引用 [ADR 0010](adr/0010-acceptance-execution-boundary.md)。
- 数据库：`delegations.acceptance_profiles` 为 JSON 文本，新库默认 `'[]'`；旧数据目录通过 `PRAGMA table_info` 守卫幂等执行 `ALTER TABLE ... ADD COLUMN`。读取时非法 JSON 回退空数组，非字符串/空 ID 被丢弃；`insertDelegation` 省略字段时仍写空数组。旧行 `acceptanceCommands` 继续可读。
- blocked 分支：`POST /api/delegations/:id/execute` 对任何非 `fixture` executor，或任何 `acceptanceProfiles`/`acceptanceCommands`/`runAcceptance`/`command`/`profile`/`runner` 等验收执行参数返回 409 `acceptance_execution_blocked`，且在创建 run、推进状态或启动进程之前结束。合法 `fixture` 请求语义不变，仍只创建本地 Worktree、写确定性 marker；marker 记录 `Acceptance profiles: ...` 与 `Acceptance execution: blocked (recorded, not run)`，从不把 profiles/commands 传给 shell 或子进程。
- 测试：新增 `server/test/delegation-acceptance.test.ts`（2 项）覆盖旧 `delegations` 表幂等补列与 profile 描述符；`delegation-executor.test.ts` 新增 2 项，验证 profiles/commands 持久化、marker 标注、验收命令对应 sentinel 未被创建、旧计划无 profile 仍可读。API fixture 覆盖重复/未知/非字符串/超量 400、空数组、profile-only 计划、旧 commands 兼容、真实 runner 与验收参数 409 `acceptance_execution_blocked`、零 Provider RPC 且无 execution 记录。测试文件加入 `package.json` 清单。
- 验证：`npm run typecheck`、`npm test`（110/110）、`npm run build`、`git diff --check`。
- 范围与限制：未实现 shell runner、spawn、ACP、SSH executor、merge/apply，未改 UI；acceptance profile 只是可审查元数据，不是沙盒或执行授权。本次不 commit，由主线程统一验证提交。

### 2026-11-29 · WP8.5a/WP9.5a delegation dependency and queue projection

- 契约：`POST /api/delegations` 接受可选 `dependsOn`（最多 20 个当前用户计划）。重复 ID 返回 400 `validation_failed`，未知或跨用户 ID 返回 404 `not_found`，自身依赖与直接/间接循环返回稳定 409 `dependency_cycle`。`GET /api/delegations/queue` 返回 `computedAt`、`entries` 和四态 `counts`；每个 entry 包含 `dependsOn`、`blockedByDependencies`、`queueState`、`planStatus`、`executionStatus` 和 `expiresAt`。
- 数据库：`delegations.depends_on` 为 JSON 文本，新库默认 `'[]'`；旧数据目录通过 `PRAGMA table_info` 守卫幂等执行 `ALTER TABLE ... ADD COLUMN`。读取时非法 JSON 回退空数组，非字符串条目被丢弃；`insertDelegation` 省略字段时仍写空数组，不要求迁移后补数据。
- 语义：plan 的 `canceled`/`expired`、`expiresAt <= computedAt`，或 run 的 `failed`/`canceled`/`completed_with_diff` 视为 terminal；run 的 `queued`/`running` 视为 active；未 terminal 的直接依赖使 plan 进入 `blocked_by_dependencies`，其余为 `ready`。queue GET 不调用 `expireDelegationPlans`，不写数据库、不启动 executor、不运行 acceptance command、不创建 Worktree、不做 merge/apply；`preview_only` 与 fixture executor 语义未改。
- 测试：新增 `server/test/delegation-queue.test.ts`（3 项）覆盖跨用户/自身/直接与预置间接循环、四态投影及无写入、旧行空依赖与畸形 JSON；API fixture 覆盖依赖持久化、未知 404、重复 400、队列 blocked→ready 投影、预置环 409 与全程零 RPC。测试文件已加入 `package.json` 清单。
- 验证：`npm run typecheck`、`npm test`（106/106）、`git diff --check`。
- 范围与限制：本切片没有依赖编辑路由，因此正常 API 创建只能引用已有计划；间接环检测覆盖预置/遗留/未来更新产生的图。WP9.5 的实际串行调度、队列持久化、自动启动、并行执行和 acceptance command 仍未实现，本次不 commit，由主线程统一验证。

### 2026-11-29 · WP6.4a/WP9.3a read-only delegation Diff review

- 入口：Settings 新增 `Delegations · Execution diffs · Review`，打开 `DelegationReviewDialog`；桌面和手机抽屉使用同一入口，未重构 Console 工作台。
- 契约：复用既有 `GET /api/delegations`、`GET /api/delegations/:id` 和 `GET /api/delegations/:id/execution`。`web/src/lib/api.ts` 新增 typed `delegations()`、`delegation()`、`delegationExecution()`；receipt 字段仍来自 `execution.receipt`，不新增重复协议，GET 不返回 operation token。
- 审查视图：左侧选择 delegation plan，右侧显示 plan/execution 状态、permission、source agent、Provider、Host 名称与状态、Workspace cwd/branch、target root、acceptance commands（标记为 recorded、not run）、receipt 的 base branch/commit、branch、worktree、stat、changed files 与 bounded patch，以及 cleanup 状态、请求/完成时间、worktree/branch 删除标记和错误。Host/Workspace 缺失时显示稳定 ID。
- 只读边界：视图只有刷新、选择和关闭，没有 execute、cancel、cleanup、merge 或 apply 按钮，也不调用任何写路由；`describeDelegationReview()` 固定返回 `readOnly: true`。
- 响应式：`<=760px` 时切换单列布局，列表高度有界；patch 使用 `white-space: pre-wrap` 与 `overflow-wrap: anywhere`，长路径、文件和 diff 行不撑出页面。
- 测试：新增 `web/test/delegation-review.test.ts`（5 项）覆盖成功 receipt/cleanup、失败现场、缺失 Host/Workspace 回退、HubClient execution GET 路径与 404；纳入 `npm test`。
- 浏览器 smoke：新增 `scripts/smoke-delegation-review.mjs` 和 `npm run smoke:delegation-review`，使用隔离 Hub、临时 Git repo、verified local Workspace、fixture execution；在 1440px 与 390px 打开 Settings → Delegations → Review，断言 receipt/stat/patch、无 apply/merge/execute/cleanup 按钮、document/body/dialog 均无横向溢出、无页面错误。
- 验证：`npm run typecheck`、`node --import tsx --test web/test/delegation-review.test.ts`（5/5）、`npm test`（103/103）、`npm run build`、`npm run smoke:delegation-review`、`git diff --check`。
- 范围：未实现真实模型 executor、acceptance command 执行、merge/apply、SSH executor 或 ACP；人工确认后的合并/应用与 WP9.3 独立 lint/unit 编排仍待后续切片。

### 2026-11-29 · WP4.5b NewSession Host recommendation UI

- API 类型：`web/src/lib/api.ts` 增加 `HostRecommendation`、排除项和 `api.hostRecommendations()`，与 Gateway 的 freshness/score 契约一致。
- 选择行为：`NewSessionDialog` 打开时异步读取建议；未指定 Host 且未手动改选时预选第一名。Provider 能力过滤仍是最终约束，不支持当前 Provider 的推荐 Host 会被现有逻辑替换。
- 展示：Host 下拉选项显示 headroom 分；当前选中第一名时显示“推荐但可改选”提示。建议接口失败只显示提示，不阻塞手动创建。
- 边界：没有自动派发、任务迁移或强制选择；WS/Agent、过期和离线 Host 不会由 recommendation API 返回为候选。
- 验证：`npm run typecheck`、`npm run build`、`npm test`（96/96）、`git diff --check`。

### 2026-11-29 · WP4.5a read-only Host recommendation

- 契约：新增 `HostRecommendation`、`HostRecommendationExclusion`、`HostRecommendations` 与稳定的 exclusion/reason 词汇；`HostStatus`/`TelemetryStatus` 仅以 `import type` 引入 `contracts.ts`，避免运行时循环依赖。
- 路由：`GET /api/hosts/recommendation` 复用 `listHosts`、Host 描述和既有 15 秒 `sampleHostTelemetry` 缓存；只对 enabled local/SSH Host 采样，调用前不建 Provider 会话，不写数据库，不改变任务路由。
- 评分：纯函数 `server/src/hostRecommendation.ts` 按 CPU 0.5、内存 0.3、磁盘 0.2 计算 0–100 余量分；Windows CPU 未知时内存/磁盘权重改为 0.6/0.4 并标记 `cpu_unknown`；无任何指标时 `score: null` 排在最后；同分按 Host 名与 ID 确定性排序。
- 排除：disabled、WS/Agent、telemetry `stale`/`offline`/`unsupported`/`error` 均进入 `excluded` 并带稳定 `code`；`status: fresh` 但 `expiresAt` 已过的样本同样按 stale 排除，避免把过期资源当健康容量。
- 测试：新增 `server/test/host-recommendation.test.ts` 覆盖排序、权重、过期样本、stale/offline/error/unsupported、缺失样本、null score 与确定性同分；API fixture 覆盖 local 建议、disabled 排除与 WS 排除，均断言 `telemetry: null` 的“未采样即不评分”路径。
- 范围：本切片只提供建议，不实现 UI 选择、自动调度、跨机迁移、Provider 配额感知或历史资源趋势；SSH 采样仍受既有 20 秒命令上限约束。

### 2026-11-29 · WP7.5 Codex citation context end-to-end

- 快照：`MentionCitation` 增加 Gateway 生成的 `snapshotId`；成功 resolve 后同时按用户与 snapshot 记录到内存缓存，仍最多 200 份。`ownedMentionSnapshot` 只返回当前用户显式捕获的快照，跨用户或未知 ID 不授予访问。
- 协议：Codex 消息路由接受 `context.citationSnapshotIds`，1–4 个显式 ID。Gateway 用已有快照构造总量上限 16,000 字符的只读 frozen context text item，前置到本条用户消息；不重读源 transcript、不包含工具输出、不向源会话写状态。
- 边界：AGY 发送入口在调用 Agent 前返回 `409 conflict`，带 `capability: "citation_context"` 和 `support: "unsupported"`。原生 `@file` 与 slash 命令路径未改动。
- 队列：带 citation context 的消息不再走仅传纯文本的 legacy CLI queue 分支，避免静默丢弃上下文；失败时不假报成功。
- 测试：API 覆盖 snapshotId 格式、Codex context input 顺序与内容、工具输出排除、未知 snapshot 404 且零 RPC、AGY unsupported；unit 覆盖当前用户快照归属、跨用户拒绝和 frozen 标记。
- 前端：Composer 将 chip 中的 `snapshotId` 放入 Codex 的发送、排队和 steer 草稿；发送前不拼接 transcript 文本。AGY 继续在调用 Agent 前返回 capability unsupported。
- 范围：快照仍为 Gateway 内存缓存，重启即失效；没有跨 Provider 通用 context 协议或持久 citation 表。
- 验证：`npm run typecheck`、`npm test`（89/89）、`npm run build`、`git diff --check`。

### 2026-11-29 · WP8.7a/WP9.1a delegation fixture executor

- API：新增 `POST /api/delegations/:id/execute`、`GET /api/delegations/:id/execution`、`POST /api/delegations/:id/execution/cancel`。execute 仅接受 `executor: "fixture"`，真实模型/Provider executor 未开放。
- 执行前授权：重新读取 source Agent、Host、disabled 状态、Workspace 归属与 current `verified` PathMapping；要求 mapping root 与计划记录一致、Host 为 local、verified root 为 Git repository root。`readonly` 返回 403 `permission_denied`，且不会创建 run。
- Worktree：成功路径创建独立 `aiaw/delegation-<id>-<token>` branch 和 `CODEX_HUB_DATA/delegation-worktrees/<id>` worktree，在 worktree 写确定性 marker，`git add -A` 后生成 bounded patch、stat、changed files receipt。不 merge、不推进 source checkout、不执行 acceptance commands、不调用模型。
- 状态与恢复：`delegation_runs` 支持 `queued | running | failed | canceled | completed_with_diff`。每个 delegation 只允许一个 run；Gateway 启动把遗留 queued/running 终止为 `failed/operation_outcome_unknown`，不恢复或重放。`Idempotency-Key` 仍由通用 middleware 处理，与单次 run guard 分离。
- Token：execute 返回短期 operation token；DB 仅保存 SHA-256 与过期时间。token 不参与路径授权，也不出现在 GET execution/receipt 中。`workspace` 与 `full` 当前共享同一 worktree 边界，未扩大为任意写权限。
- 测试：新增 `server/test/delegation-executor.test.ts`（4 项），使用真实临时 Git repo 和隔离 SQLite 覆盖 branch/worktree/receipt、source checkout 不变、token 哈希、二次执行拒绝、readonly 拒绝、mapping 变更拒绝、重启 unknown 恢复与 canceled run。API fixture 覆盖缺省 execution 404、非 fixture executor 400、WS Host 409 `platform_unsupported` 且零 Provider RPC。验证：`npm run typecheck`、`npm test`（89/89）、`npm run build`。
- 边界：未支持 SSH/WS/Agent Host、真实 Provider executor、queue/并行依赖调度、acceptance command 执行、人工 merge/apply/cleanup 和 UI。Worktree 创建后保留现场，失败不自动清理。

### 2026-11-29 · WP9.4a delegation execution cleanup

- API：新增 `POST /api/delegations/:id/execution/cleanup`，要求已存在 execution 记录，只接受 `completed_with_diff | failed | canceled`；`queued/running` 返回 409 `execution_active`，不存在 execution 返回 404。
- 安全：清理前重新校验 stored/default worktree 路径仍在 canonical `CODEX_HUB_DATA/delegation-worktrees` 内，拒绝 symlink、根目录本身、与 source checkout 重叠的路径和不属于该 delegation 的 branch；只删除已向 source repository 注册的 worktree 与 `aiaw/delegation-<id>-*` branch。不执行 checkout/reset/merge，不推进 source HEAD，不调用 Provider。
- 幂等与记录：`delegation_runs` 增加 `cleanup_status`（`not_requested | cleaned | partial | failed`）、请求/完成时间、worktree/branch 是否实际删除和错误文本；第一次清理后重复 POST 直接返回同一 stored outcome，不再运行 Git 命令。`GET execution` 和 delegation 详情都显示 `execution.cleanup`。
- 失败现场：worktree 路径存在但未注册、Git 删除失败或 branch 删除失败会记录 `failed`/`partial` 和错误，不把清理报告为成功；partial/failed API 返回 409 并附带 execution 记录。
- 测试：`server/test/delegation-executor.test.ts` 增加到 6 项，覆盖成功删除 worktree/branch、source HEAD 不变、重复清理稳定、queued 拒绝、canceled 空清理、路径越界拒绝且 branch/目录保留、failed 遗留 worktree 经 Git 注册发现后清理；API fixture 覆盖无 execution 404、canceled execution cleanup 和稳定重放。验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。
- 边界：未实现人工 Diff 审查、merge/apply、放弃、自动清理、失败现场人工保留开关、cleanup 重试或 UI；cleanup 是显式手动操作。

### 2026-11-29 · WP8/WP9 delegation preview contract

- 数据：新增 SQLite `delegations` 表，保存 source Agent、target Provider/Host/Workspace、创建时 verified Host root、权限、验收命令、状态、超时、取消时间和时间戳；`CREATE TABLE IF NOT EXISTS` 作为最小迁移，旧数据目录启动即补表。
- API：新增 `GET /api/delegations`、`GET /api/delegations/:id`、`POST /api/delegations`、`POST /api/delegations/:id/cancel`。创建要求 source Agent 属于当前用户、target Host 存在且启用、target Workspace 通过 current `verified` PathMapping；跨 Host 返回 `403 path_outside_scope`，未验证返回 `409 path_unverified`。
- 合同：`permission` 仅 `readonly|workspace|full`，验收命令 1–8 条，超时 1–86400 秒；状态仅 `planned|canceled|expired`。响应固定 `executionMode: "preview_only"`、`worktreeCreation: false`，创建不调用 Provider、不启动 turn、不排队、不写文件、不执行验收命令、不创建 Worktree。
- 生命周期：列表/读取/取消时把过期 `planned` 更新为 `expired`；取消只作用于仍有效 `planned`，重复取消返回 `409 conflict`。`Idempotency-Key` 覆盖委派创建和取消。
- 测试：API fixture 覆盖 verified root 保存、源 Agent 归属、未验证/跨 Host 拒绝、未知 Provider 与空验收命令拒绝、零 RPC 创建、幂等重放、列表/读取、取消、重复取消和过期状态。
- 范围：没有执行器、写令牌、队列/恢复、Provider 能力探测、验收命令运行或 Worktree 创建；该记录只是声明式请求，不表示任务已开始或成功。
- 验证：`npm run typecheck`、`npm test`（85/85）、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.6a approval dispatch unknown 与不重放

- 边界：`HostConnection.respond` 从布尔值改为 `accepted | stale | outcome_unknown`。`accepted` 只表示 frame 写入当时仍存活的原始 transport，不表示 Provider 已执行、接受或拒绝。
- API：session approval 与 Host 级 request 回执在 transport 抛错或写入期间关闭时返回 `409 { code: "operation_outcome_unknown" }`。pending handle 仍会在同一次操作中消费，因此后续回执返回 404，不存在自动重放或重复消费。stale/错误 thread/旧 transport 仍返回 404。
- 状态机：没有新增 approval 持久状态，也没有把 approval 混入结构化输入 CAS。现有 `outcome_unknown` 仅描述 Codex 输入写操作；approval delivery unknown 是终止性的 transport 结果，避免错误阻塞仍在等待的人工审批。
- 测试：扩展 SSH HostConnection fixture，区分 wrong-thread 与已 resolve/disconnect 的 `stale`、正常 `accepted`，以及 transport send 抛错时 `outcome_unknown` 后 pending 立即消失、二次回执为 `stale`。既有 reconnect 测试继续证明相同原生 ID 不复用旧 Hub ID，Provider resolved 后旧 ID 不能响应。
- 未解决协议边界：现有 fixture 无法判定真实 Codex app-server 在 endpoint 重连或 Gateway 重启后是否会重放同一原生 approval request，也无法从 transport write 推断 Provider 是否收到。该问题标记为需 Astra High 协议分析，不在本切片假设或实现 replay。
- Astra High 分析结论：当前切片可以完成“transport outcome 分类、旧 Hub handle 失效、未知结果不自动重放”，不能宣称完成真实 Provider replay。后续最小验收需要保持同一 app-server PID/runtime 的跨连接 observer fixture、记录原生 request/resolve/连接代次和回执时序，并单独覆盖 Gateway 重启但 Provider 保活；若增加持久记录，应使用独立 approval delivery ledger，`dispatching` 在恢复时转为 `outcome_unknown`，不得仅凭原生 JSON-RPC ID 自动重放。
- 验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP7.4 Composer citation chip

- 入口：Composer 增加独立的 `Link2` 会话引用按钮，打开专用搜索面板；与原生 `@file` picker、slash command 检测和输入框文本完全分离，不伪造 Provider mention/slash。
- 选择：面板调用 `GET /api/sessions/mentions`，按文本搜索全部用户可发现的 Host/Provider；点击结果后调用 `POST /api/sessions/mentions/resolve`，以 `turns: 3` 获取只读 citation。重复 identity 不会添加第二份副本。
- 草稿：citation 以不可编辑 chip 保存在 Composer 状态，显示标题、Provider/Host、live/frozen、truncated 标记和受限预览；每份 chip 有独立移除按钮，不把 citation 文本写入 textarea，也不改动源会话。
- 发送边界：Gateway `POST /sessions/:sid/messages` 仍只接收 text 与媒体。带 chip 时发送、排队和 steer 都会被阻止并提示先移除；没有安全 context 协议时不静默丢弃、不把引用拼成普通文本、不向源会话发起写操作。
- 测试：新增前端纯规则 unit fixture，覆盖 chip 标题/来源/预览折叠、frozen 状态、长预览截断和发送阻止文案；既有 API fixture 继续覆盖 mention 索引、resolve、非文本拒绝、未知 source 与只读 RPC 断言。
- 范围：后端 citation context 发送协议待定；本切片未实现引用发送、源会话写入、Provider 原生 mention 或群聊。
- 验证：`npm run typecheck`、`npm test`（85/85）、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2f-1 Tier-2 SSH named profiles

- 入口：新增 `--profile <alias>` 与 `CODEX_SSH_TIER2_PROFILE`，从 `scripts/tier2-profiles/<alias>.env` 读取显式隔离合同；同目录 `zgca_pro6000.env.example` 是模板，本机 `*.env` 被 `.gitignore` 忽略。显式 `CODEX_SSH_TIER2_*` 环境变量覆盖 profile 值；profile 缺失、别名含路径、未知/重复键、空值或引号未闭合都在 SSH 前失败。
- 安全门控：profile 不能设置 `PROFILE`、`RUN_ID` 或 `ALLOW_NETWORK`；环境里未知的 `CODEX_SSH_TIER2_*` 键和宽松的 network gate 值也被拒绝。`{runId}` 只由显式 8-32 位小写十六进制 `CODEX_SSH_TIER2_RUN_ID` 展开，不随机生成；未提供 run id 时 dry-run 失败，避免无法预先准备 key/known_hosts/远端 fixture。design 记录在 ADR 0011。
- 范围：仍只支持 dry-run 与一次 20 秒上限的只读 preflight；没有连接 `zgca_pro6000`，没有读取 `~/.ssh/config`、默认用户会话或真实 `~/.codex`，没有启动 Gateway、创建会话/审批或写远端文件。
- 测试：`scripts/tier2-ssh-config.test.mjs` 增至 11 项，新增 profile 解析、未知/重复/门控键、别名穿越、缺失 profile、显式环境覆盖和 `{runId}` 有效/缺失/非法用例；模板 dry-run 输出 profile、run id 与隔离合同，缺失/非法 profile 与未开网络门均退出 1。验证：`node --check`、`node --test scripts/tier2-ssh-config.test.mjs`（11/11）、临时 profile dry-run。`npm run typecheck` / `npm test` 当前被并行工作包未完成的 `server/src/memoryScope.ts` 类型错误阻塞，与本切片无关。

### 2026-11-29 · WP4.2f Tier-2 SSH harness safety skeleton

- 入口：新增 `scripts/smoke-codex-ssh-tier2.mjs`、纯配置模块 `scripts/tier2-ssh-config.mjs` 和 `npm run smoke:ssh-tier2`。默认 dry-run，只解析并打印隔离合同；缺少配置时退出 1。只有同时传 `--preflight` 与 `CODEX_SSH_TIER2_ALLOW_NETWORK=1` 才允许一次 20 秒上限的单次 SSH 调用。
- 隔离合同：专用非 root 账号；本地 artifact root 必须带 `ai-agent-workspace-tier2-` 前缀；远端根必须是 `/.../ai-agent-workspace-tier2-<8-32 hex>`；`CODEX_HOME` 与 workspace 必须位于该根内；branch 必须带 `tier2-`/`tier2/` 前缀并拒绝 `main`/`master`/`HEAD`；SSH key 与 known_hosts 必须位于本地 root，不得使用 `~/.ssh`；默认 app-server 模式为 `managed-websocket`，也可显式 `proxy`/`none`。
- 凭据与模型：默认 `CODEX_SSH_TIER2_MODEL_MODE=none`；`synthetic-loopback` 必须提供 `http://127.0.0.1:<port>` endpoint。preflight 只执行 `id -un`、`uname -n`、`pwd -P`、`git rev-parse --abbrev-ref HEAD`、Codex 版本查询，不读默认会话、不选中真实项目、不写远端文件、不启动 Gateway。
- 文档：README 增加新开发机接入步骤和 dry-run 环境变量；ADR 0009 的 WSL Tier-1 + 真实机 Tier-2 取舍不变。本切片未连接 `zgca_pro6000`，也未实现完整 Gateway Host/会话/审批闭环。
- 测试：新增 `scripts/tier2-ssh-config.test.mjs`（6 项），覆盖有效合同、root/默认 home/受保护 branch、root 外 key/workspace、合成模型 endpoint 限制、严格 SSH 参数/只读脚本和 canonical 路径逃逸。验证：`node --check`、`node --test scripts/tier2-ssh-config.test.mjs`、dry-run 有效/缺失配置、`npm run typecheck`、`npm test`（85/85）。

### 2026-11-29 · WP4.2e-11 Workspace verification 设置界面

- 展示：`ProjectWorkspaceSettings` 逐条显示 Host 类型与状态、Workspace 登记路径、`localRoot`、`hostRoot`、verification state、`verifiedAt` 和 `error`/`errorCode`；列表数据来自 `GET /api/workspaces` 已返回的 `verification`，不新增服务端读取形状。
- 操作：新增 `HubClient.verifyWorkspace(id)`，按钮只提交 Workspace ID 到 `POST /api/workspaces/:id/verify`。浏览器没有 `localRoot`/`hostRoot` 输入或伪造路径协议；失败响应已持久化 `failed` 映射，UI 刷新后同时保留 adapter 原因。
- 状态：WS/Agent 显示 `Unsupported` 且禁用按钮；Workspace 指向缺失 Host 显示 `Host missing`；禁用 Host 显示 `Host disabled`；SSH 保持可验证，离线/认证失败显示明确原因，`failed` 映射显示稳定 `errorCode`。
- 测试：新增 `web/src/lib/workspaceVerification.ts` 和 `web/test/workspace-verification.test.ts`（6 项），覆盖缺失 Host、WS/Agent unsupported、禁用 Host、SSH offline、verified 与 failed；`npm test` 纳入该文件。
- 文档/范围：更新开发计划与进度；未提交。`localRoot` 持久写入、写委派和跨机器 `@` 仍未实现；未触碰 Composer、Provider probe 或后端核心。
- 验证：`npm run typecheck`、`npm test`（85/85）、`npm run build` 通过。

### 2026-11-29 · WP7.1–WP7.3 read-only mentions

- 索引：新增 `GET /api/sessions/mentions`，复用 `/api/sessions` 的用户/Host/Provider/Project/status/文本发现路径；只返回稳定 identity、来源、Workspace/Project 和最近活动，不读取 transcript。
- 引用：新增 `POST /api/sessions/mentions/resolve`。解析前用同一发现器确认当前用户、Host、Provider 确实能看到该 native ID；未知 ID 在 transcript 读取前返回 404。Codex 使用 `readSession` 的 1–8 bounded turns；AGY 只调用 Agent `history`；Claude 明确返回 409。引用包只抽取 user/assistant 文本，排除工具输出、reasoning、审批和媒体，并限制最多 32 条 item / 16,000 字符。
- 冻结快照：成功引用最多缓存 200 份，按用户与 identity 隔离。后续 Host 不可达或来源退出索引时返回 `snapshotState: "frozen"`，保留原 `capturedAt` 并补 `frozenAt`；不从未授权 ID 伪造快照，Gateway 重启后缓存清空。
- 只读边界：解析要求显式 Provider/Host/native ID 与匹配 `identityKey`；路径上没有 send、start、queue、resume、fork、exec 或源会话状态写入。原 Composer `@file` 逻辑未改动。
- 测试：API fixture 覆盖 Codex 搜索与引用、工具输出排除、显式 item 选择、非文本 item 拒绝、identity mismatch、未知 native ID 404 且无 timeline/read、Claude 不可读，以及 AGY 搜索/引用；unit fixture 覆盖 live 引用、工具文本排除、跨用户冻结 miss 与 frozen 时间戳；只读断言检查解析期间没有写入类 RPC。
- 范围：本切片未包含跨会话引用 UI chip；WP7.4 已在后续切片完成。写委派和群聊未实现。
- 验证：`npm run typecheck`、`npm test`（72/72）、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-10 PTY cwd scope

- 授权：移除 `codexTerminal.ts` 里用 Gateway `fs.statSync` 接受任意绝对目录的旧检查。新增 `authorizedTerminalCwd`，把 Provider 的 `thread/read.cwd` 作为查找键交给 `verifiedWorkspaceScopeForRoot`，要求精确匹配当前用户与本 Host 的 `verified` `PathMapping.hostRoot`；再经 `verifyScopedHostRealPath` 做 Host 侧真实路径 containment，通过的 canonical 根才是 PTY `cwd`。
- 顺序：新增 `prepareTerminalLaunch`，集中完成 PTY 目标获取、thread 可用性检查与 cwd 授权；`pty.spawn` 只在它返回之后发生。恢复已退出的 PTY 时重新授权，Workspace 删除或映射撤销返回 `409 path_unverified`，不 relaunch。
- Host 边界：非 local Host 在 `ensureHostEnabled` 之后立即拒绝，不建立连接；local Host 的 realpath 由 Gateway 自身 adapter 执行，SSH 走远端只读脚本，WS/Agent 返回 `platform_unsupported`，不借用 Gateway 文件系统。
- 行为变化：没有 `workspaceId`、因而 cwd 为 Provider 默认目录的会话不再能打开原生终端，需要先登记并验证对应 Workspace；这是从“任意已存在目录”收紧到“已验证工作区”的直接结果。
- 测试：新增 `server/test/terminal-cwd.test.ts`（8 项），覆盖 verified 根、未注册 cwd、失败/缺失映射、目录删除、跨 Host、WS 不借用 Gateway fs、`prepareTerminalLaunch` 在 spawn 前拒绝，以及非 local Host 早拒绝。
- 范围：未实现 SSH PTY 生命周期；未改动写委派与跨机器 `@`。
- 验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-9 fork target scope

- 授权：`buildForkPreview` 对 target Workspace 先校验当前用户与 target Host 归属（跨 Host/不存在 `404 not_found`），再调用 `verifiedWorkspaceScope`；未验证映射返回 `409 path_unverified`，语义不足返回 `409 platform_unknown`/`platform_unsupported`。拒绝发生在读取 source、写入 fork 记录和任何 Provider 调用之前。
- canonical root：`ForkPreview` 新增 `targetWorkspaceRoot`。native `thread/fork`、context `thread/start`、AGY conversation create 和返回 session cwd 统一使用该根；Workspace 表的 `cwd` 不再进入 Provider。
- 兼容：无 `workspaceId` 的 fork 保持 Provider 默认目录；已有 cross-Host 404 契约不变。
- 测试：API fixture 为 WS target Host 写入 verified PathMapping，并故意让 canonical root 与 Workspace.cwd 不同以证明映射优先；覆盖未验证 preview/POST 409 `path_unverified`、RPC 计数不增长，以及跨 Host preview 404 `not_found`。
- 范围：PTY cwd、写委派与跨机器 `@` 仍未接入。
- 验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-8 exec cwd scope

- 授权路径：新增 `verifiedWorkspaceScopeForRoot`，按当前用户与 Host 查找 `verified` PathMapping，并要求请求 cwd 与映射 `hostRoot` 精确一致（遵循 Host 大小写语义）。缓存 `session.cwd` 只作为查找键，实际执行目录取映射根。
- exec 规则：显式 `workspaceId` 通过 `verifiedWorkspaceScope` 解析；旧 Terminal 的裸 `cwd` 通过精确根匹配；无显式 cwd 时仅对缓存 cwd 做同一精确根匹配。无 cwd 且无缓存 cwd 保持 Provider 默认目录。所有通过的路径再交给 `verifyScopedHostRealPath`。
- 拒绝顺序：跨 Host Workspace 返回 403 `path_outside_scope`；无匹配 verified 根返回 409 `path_unverified`；WS/Agent 无 Host realpath 能力返回 409 `platform_unsupported`。这些分支都发生在 `connectionFor`、Agent exec 与 Provider `command/exec` 之前。
- 测试：API fixture 覆盖裸 cwd 未匹配、跨 Host、已验证根在 WS 上无法完成 realpath、缓存 session cwd 重新授权，以及无 cwd 请求正常执行；拒绝分支断言 RPC 计数不增长。
- 范围：fork、PTY 与写委派仍未接入；未改变 Terminal UI 的 `{command,cwd}` 请求形状。
- 验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-7 session cwd scope

- 授权：`POST /api/hosts/:id/sessions` 带 `workspaceId` 时必须先通过 `verifiedWorkspaceScope`。Workspace 不属于当前用户或 Host 返回 `404 not_found`；没有 `verified` PathMapping 返回 `409 path_unverified`；语义不足返回 `409 platform_unknown`/`platform_unsupported`。
- cwd：只使用映射中的 canonical `hostRoot`。Codex 传给 `thread/start`，AGY 传给 conversation create，响应 `session.cwd` 同步使用该值；Workspace 表里的 `cwd` 不再直接成为 Provider cwd。不带 `workspaceId` 的会话保持 Provider 默认 cwd。
- 边界：WS/Agent 无法获得 verified path report，因此不能创建 Workspace-scoped session，也不借用 Gateway 文件系统。所有拒绝发生在 `connectionFor`/Provider 调用之前。
- 测试：API fixture 将不带 Workspace 的 Codex 创建作为默认 cwd 基线，并覆盖跨 Host 404、未验证 Workspace 409 `path_unverified` 且 `thread/start` 调用数不增长。
- 范围：exec cwd 已在 WP4.2e-8 接入；fork、PTY cwd、写委派与跨机器 `@` 继续待办。
- 验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-6 symlink realpath containment

- 防线：新增 `server/src/hostPathRealPath.ts`。workspace-scoped token 在词法范围检查后再让 Host 解析真实根和目标；真实根必须仍等于 `PathMapping.hostRoot`，真实目标必须仍在真实根内。
- Local：`fs.realpathSync.native`（可用时）解析根和目标。symlink 指向根外返回 `403 path_outside_scope`，目标缺失或根变化返回 `409 path_unverified`。
- SSH：参数化、有界、只读脚本，按序尝试 `realpath`、`readlink -f`、`python3 os.path.realpath`；无可用工具返回 `platform_unsupported`，传输失败返回 `host_offline`。WS/Agent 不借用 Gateway `fs`。
- 接入：`POST /api/hosts/:id/media/ref`、`GET /media`、`GET /file` 和 `localImage` 解析共用该检查。上传 scope 保持 Hub 自己写入的 trust 语义，不受 workspace realpath 限制。
- 测试：新增 `server/test/host-path-realpath.test.ts`（7 项）覆盖 local 正常文件、Workspace 内 junction/symlink 逃逸、缺失目标、SSH 正常/逃逸/缺失/工具不支持/离线/根变化、WS/Agent unsupported；API 覆盖 `/media/ref` 逃逸与缺失目标，以及直接插入 token 后 `GET /media` 的逃逸拒绝。
- 范围：session cwd 已由 WP4.2e-7 接入；fork、exec/PTY 与写委派仍未接入；`legacy=1` 裸路径仍是 Host 级兼容通道。
- 验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-5 media scope enforcement

- 授权核心：新增 `server/src/hostPathScope.ts`。`verifiedWorkspaceScope` 要求 Workspace 属于当前用户与 Host、存在 `verified` PathMapping，并使用映射里的平台/大小写语义。`resolveScopedHostPath` 接受 `workspace:<id>/<rel>`、verified 根内绝对路径和相对路径；`..`、外根路径、跨 Workspace 与 Host 不匹配统一拒绝。
- 存储：`media_refs` 增加 `scope = upload | workspace` 与 `workspace_id`；旧库启动时 ALTER 迁移，无法归类旧 token 时撤销句柄但不删文件。同一路径的 token 只在 scope/Workspace 一致时复用。
- 媒体 API：上传保持 `upload` scope，不需要 Workspace；`POST /api/hosts/:id/media/ref` 必须带 `workspaceId` 并铸造 `workspace` token；`GET /media`/`/file` 每次读取复核 Workspace 归属、映射状态与路径范围。Workspace 删除、失败重验、换根和 Host 身份变化撤销 scoped token。
- Session 输入：`localImage.media` 由 Hub 复核 scope 后解析回 Host 路径；`localImage.path` 必须显式带 `workspaceId`，裸路径返回 `400 path_mapping_missing`。前端 `openLocalFile` 按 Host + session cwd 匹配已登记 Workspace。
- 范围：未接入 session cwd、fork、exec/PTY 与写委派；`legacy=1` 裸路径仍是 Host 级兼容读取，不受 Workspace scope 约束；未做 symlink realpath 二次防线。
- 测试：API 覆盖无 workspaceId 拒绝、verified 相对/绝对路径铸造与读取、外根/穿越/跨 Host 拒绝、未验证 Workspace 拒绝、Workspace 删除后 token 404、session 裸路径附件在 Provider 调用前拒绝；验证：`npm run typecheck`、`npm test`、`npm run build`、`git diff --check`。

### 2026-11-29 · WP4.2e-4 verified workspace root

- 契约与存储：新增 `PathMapping`、`PathMappingState` 与 `path_mappings` SQLite 表，按用户/Host/Workspace 持久化 adapter 报告；`GET /api/workspaces`/`GET /api/projects` 的 Workspace 增加 `verification`。Workspace 删除级联清理，Host PATCH 连接身份变化或禁用时清理该 Host 全部映射。
- Adapter report：新增 `server/src/hostPathReport.ts`。local Host 由 Gateway 自身 adapter 执行 `stat`/`realpath`，报告平台与 home；SSH Host 执行有界只读 `pwd -P`、`uname -s`、`$HOME`，用 Host 自己报告的平台与 home；WS/Agent 固定 `platform_unsupported`，不从 Gateway 猜测。
- 验证路由：`POST /api/workspaces/:id/verify` 只做一次有界、只读检查。disabled Host 在 adapter 前返回 409 `conflict/disabled`，不写入映射；成功写 `verified` 并回写 Host 语义，失败写 `failed` 与稳定 code。路由排除 `Idempotency-Key` 重放。
- 范围：未把 verified mapping 接入媒体、会话、fork、exec 或 PTY；未实现 `localRoot` ↔ `hostRoot` 映射 UI、写委派或跨机器 `@` 授权；未改动 Provider probe。
- 测试：新增 `server/test/host-path-report.test.ts`（7 项）覆盖 local 真实目录/缺失目录、SSH Linux/Darwin/missing/offline fixture、空 home 与 WS/Agent unsupported；API fixture 覆盖 verify 成功、重复 verify、缺失目录 failed、WS unsupported、disabled Host 零映射写入。验证：`npm run typecheck`、`node --import tsx --test server/test/host-path-report.test.ts`、`node --import tsx --test server/test/api.test.ts`。

### 2026-11-29 · WP4.2e-3 opaque media refs

- 持久化：新增 `media_refs` SQLite 表，保存随机 token、用户/Host 作用域、Host 路径、媒体类型和 TTL；同一用户/Host/path 在有效期内复用 token，Gateway 重启后仍可读取。
- API：上传与显式 `POST /media/ref` 返回 `media=<token>`，不把原始 Host 路径放入响应；`GET /media` 支持二进制/Range，`GET /file` 支持文本文件；未知、过期、跨用户和跨 Host token 统一 404。
- 兼容：默认拒绝裸 `path`，只有 `legacy=1` 或环境开关启用旧读取；app-server 输入保留 `localImage.path`，新增 `localImage.media` 并在 Hub 内校验后解析；transcript 扫描不批量铸造持久 ref。
- 生命周期：Host 连接身份改变时清理旧 refs，避免同一 Host ID 改指向另一台机器后复用旧路径。该切片不把 ref 误标成 Workspace 授权，verified `PathMapping` 和写委派仍未完成。
- 验证：`npm run typecheck`、`npm test`（49/49）、`npm run build`、`git diff --check` 通过；待提交后同步 WP4.2 Issue #5 与 Project。

### 2026-11-29 · WP4.2e-2 Host 语义暴露与媒体只读安全切片

- 语义：`HostConfig` 增加内部可选 `platform`、`caseSensitivity`、`homePath`；`GET /api/hosts` 描述固定附带语义，缺省为 `unknown`/`unknown`/`null`。不使用 Gateway `process.platform`、`os.homedir()` 或字符串前缀推断；这些字段不进入浏览器可写的 `HostInput`，显式 POST/PATCH 值被忽略。
- 解析器：`hostPath.ts` 新增 `hostPathSemanticsFrom` 与 `expandHostHomePath`。`~` 只用 Host 上报的 `homePath` 展开；平台未知或 home 缺失时拒绝，不读取 Gateway home。
- 媒体：`GET /api/hosts/:id/media` 与 `/file` 继续经 Host app-server 读取；SSH 保留有界 `base64` 回退，local 保留 Gateway 自身读取；WS/Agent 传输失败不再回退 `readLocalFile`，统一 `502 { error: "file is not readable through this Host" }`，避免泄露 URL/路径/凭据。上传和 legacy 裸绝对路径保持兼容；仅 Host 已报告平台时做词法校验（错误平台、`..`、设备路径、无 Host home 的 `~`），`unknown` 不猜测分隔符、大小写或 home。
- 范围：未改动 Workspace CRUD、Provider probe、disabled guard；未新增 `PathMapping` 持久化、verified mapping、设置 UI 或写委派。
- 测试：API 覆盖浏览器语义字段被忽略、描述默认 `unknown`、直写 DB 的 posix Host 拒绝 Windows 形状/`..`/无 home 的 `~`，以及不可达 WS 与 Agent Host 读取 Gateway-only 文件时返回 502；`host-path.test.ts` 增加语义默认与 `~` 展开用例（9 项）。
- 验证：`npm run typecheck`、`npm test`、`npm run build` 通过。提交：`e2443fd`；WP4.2 Issue #5 保持 Open / In Progress。

### 2026-11-29 · WP4.2e-1 Host 路径语义与 Workspace 相对解析

- 契约：`contracts.ts` 新增 `HostPlatform`、`HostCaseSensitivity`、`HostPathSemantics` 与 ADR 0009 的稳定 `HostPathErrorCode` 词汇。语义由 Host adapter 显式传入，不从 Gateway OS、字符串前缀或 `os.homedir()` 推断。
- 解析器：新增 `server/src/hostPath.ts`。`parseWorkspaceRef` 只接受 `workspace:<workspaceId>/<relative>`，bare path 无权访问；`resolveWorkspaceRef` 将 relative 与已登记 Workspace root 词法拼接；`normalizeHostAbsolutePath` 支持 posix、win32 drive 与 UNC；`isHostPathWithinScope` 按 Host 大小写语义检查目录边界（`repo` 与 `repo-other` 不混同）。
- 拒绝语义：NUL 字节、`..` 任意层级、相对引用内嵌绝对路径或盘符、posix 反斜杠、win32 单斜杠根、设备路径（`\\?\`、`\\.\`、`/dev/*`）、跨 Workspace 引用和超长路径均抛 `HostPathError`。`platform: unknown` 拒绝一切绝对路径；`caseSensitivity: unknown` 按敏感比较，只收紧范围。
- 范围：没有新增 HTTP 路由、数据库 `PathMapping`、verified mapping、设置 UI、文件复制或写委派；未改动 Workspace CRUD、Provider probe 和 disabled guard。`docs/API.md` 仅记录模块级契约，明确当前无路由消费。
- 测试：新增 `server/test/host-path.test.ts`（7 项），覆盖 POSIX、win32 drive/UNC 归一化、unknown 语义、bare path/NUL/绝对路径混入/`..` 越界、错误平台/设备路径、跨 Workspace、大小写边界与 `repo`/`repo-other` 目录边界。
- 验证：`npm run typecheck`、`npm test`（47/47）、`npm run build` 通过。提交：`b17abbc`；WP4.2 Issue #5 保持 Open / In Progress。

### 2026-11-29 · WP4.2d disabled Host P0 guard

- 契约：新增单一 `HostDisabledError`（HTTP 409、`code: "conflict"`、`kind: "disabled"`）。所有入口对 `enabled === false` 返回同一 `{ error: "host is disabled", code: "conflict", kind: "disabled" }`，不再把连接拒绝误报为 502。
- 中心守卫：`hub.connectionFor` 在创建/复用缓存前拒绝；`HostConnection.ensureConnected`、`open` 与 `managedCodexTerminalTarget` 在清理、SSH、WS、RPC 或 PTY 启动前拒绝；`runRemote`、`runRemoteAsync`、`runRemoteInput` 在构造 `spawnSync`/`spawn` 前拒绝。
- 适配器守卫：Agent 的 `agentExec/Queue/Service/Tail/WindowForConfig`、AGY 的列表/打开/发送/打断、Claude Code 元数据发现均在持有 Host 配置时先检查 `enabled`，避免向 Agent socket 发送帧或读取本地/远端元数据。
- 路由守卫：sessions 通过统一 `hostOr404`、media 的读取/上传/文本、services 的 API 与代理、AGY 路由、Codex terminal 的创建与 WebSocket upgrade 都显式返回 disabled 语义；API 错误处理兜底捕获任何未拦截的 `HostDisabledError`。终端 DELETE 仍可释放 PTY，但禁用时不建立新连接。
- 测试：新增 `server/test/disabled-host.test.ts`，用 fake runtime 断言禁用 ssh Host 的 `runRemote*` 与 `HostConnection.ensureConnected` 零 `spawn`/零 `fetch`/零 transport，并覆盖 hub 不缓存连接、Agent/AGY/Claude 适配器拒绝。API fixture 扩展到禁用 Host 的 sessions、media、services、local terminal 创建均返回 409 `conflict/disabled`，且 `initialize` 计数与 WS client 数不增长；原有禁用→启用→probe 成功回归保持通过。
- 验证：`npm run typecheck`、`npm test`（40/40）、`npm run build`。提交：`e552d59`；未修改 Provider probe 代码。
- 边界：仍缺禁用期间对既有 `HostConnection` 的强制拆除（PATCH 已 `dropConnection`，但外部直接持有旧 connection 的调用方需在后续切片处理）；真实 SSH Host 的断连/清理验收仍留给 zgca_pro6000 Tier-2。

### 2026-11-29 · WP4.2c Provider CLI 能力探测

- 契约：新增显式 `POST /api/hosts/:id/providers/:provider/probe`，只对 local/SSH Host 执行一次固定、有界、只读的 `<cli> --version`；GET 描述保持被动，只附带缓存的可选 `probe`（显式探测前为 `null`），不触发探测，也不改变 `availability` 或能力声明。该诊断路由明确排除 `Idempotency-Key` 操作回放；禁用 Host 返回 `409 conflict/disabled`，WS/Agent Host 返回 `409 conflict/unsupported`。
- 实现：复用 `runRemoteAsync`（8 秒命令上限、5 秒 SSH 连接上限），返回 `available | missing | unsupported | unknown` 与解析出的版本。Codex 使用 Host `codexBin` 或 `CODEX_HUB_CODEX_BIN`；Claude Code/AGY 没有已验收的 CLI 契约，仅在显式配置 `claudeBin`/`agyBin` 时探测，否则返回 `unsupported`，不伪造可执行名。
- 安全与缓存：固定命令不写远端；原始 stderr 和绝对路径不返回客户端；missing/timeout/SSH 不可达/未分类退出映射为稳定摘要。结果按用户/Host/Provider 缓存 60 秒，同键并发共享一次探测；Host 修改或删除清除缓存。
- 测试：新增 fake CLI fixture 覆盖 found/missing/timeout、缓存复用、强制刷新、unsupported Host kind 与描述符被动读取；API fixture 覆盖 missing、found（`node --version` 合成 CLI）、未配置 Claude 的 `unsupported`、禁用 Host 的 `409 conflict/disabled`、WS Host 的 `409 conflict/unsupported` 以及禁用描述符 `probe: null`；契约测试断言新路由不进入幂等流程。验证命令：`npm run typecheck`、`npm test`、`npm run build`。
- 边界：WP4.2 主任务仍未完成；路径映射、自动重连策略与更完整的 SSH 错误详情待继续实现。

### 2026-11-29 · WP4.2b Host 状态真实性

- 已完成切片：`HostState` 与 `GET /api/hosts` 增加 `lastAttemptAt`、`lastErrorAt`、`errorKind`。`ensureConnected` 在启动新连接时记录 `lastAttemptAt`，失败时记录 `lastErrorAt` 与稳定 `errorKind`；已建立 transport 关闭时同样记录；成功握手清除 `error`/`errorKind` 并设置 `lastSeenAt`。连接仍按需建立，不引入后台自动重试。
- 错误分类：复用 `server/src/probe.ts` 的 `classifyHostError`，与 probe 共用 `auth-required`、`unreachable`、`timeout`、`cli-missing`、`protocol-error`、`internal` 词汇表；transport 关闭且无显式 error 时按已存的 “connection closed” 文案分类，避免落到 `internal`。列表中的 `error` 继续做绝对路径脱敏。
- Agent 心跳：Agent Host 的 `lastSeenAt` 改为 Agent 表持久化的 heartbeat，不再每次列表请求伪造 `Date.now()`；离线 Agent 显示真实最近心跳时间。
- 禁用 Host：公开描述同样包含 `lastAttemptAt`、`lastErrorAt`、`errorKind` 并固定为 `null`，保持 WP4.2a 语义不变。
- 测试：API fixture 覆盖 never-connected（新字段为 `null`）、成功连接后的 `lastAttemptAt <= lastSeenAt` 且无错误、`auth-required`/`unreachable` 的 `lastErrorAt` + `errorKind`，以及 Agent 心跳时间来源；禁用路径的零连接断言继续保留。验证命令：`npm run typecheck`、`npm test`（32/32）、`npm run build`、`git diff --check`。
- 边界：WP4.2 主任务仍未完成；Provider 能力探测、路径映射、自动重连策略仍需继续实现。WP4 Issue #5 保持 Open / Project `In Progress`。

### 2026-11-29 · WP4.2a disabled Host 生命周期

- 已完成切片：`HostInput.enabled` 默认 `true`。禁用 Host 的公开状态为 `status: "disabled"`，`lastSeenAt`、`error`、`serverVersion` 均为 `null`；`GET /api/hosts` 的描述路径不创建 `HostConnection`。
- 拒绝语义：`POST /api/hosts/:id/probe` 在禁用时返回 `409 { ok: false, disabled: true, detail, latencyMs: 0, code: "conflict", kind: "disabled" }`；`GET /api/hosts/:id/telemetry` 在调用采样器前返回 `409 { error: "host is disabled", code: "conflict", kind: "disabled" }`。两条路径均不启动 SSH/WS 连接，也不执行遥测采样。
- 恢复与失败分类：重新启用后恢复正常 probe/telemetry；probe 上游失败保留 `ok`、`detail`、`latencyMs`，新增 `code: "upstream_failed"` 与 `kind: "auth-required" | "offline"`。
- 测试：API fixture 以 `initialize` 计数与 WS client 数证明禁用路径零连接，覆盖禁用遥测/probe、启用后成功 probe、再次禁用拒绝，以及 auth failure 的 `code/kind` 契约。验证命令：`npm run typecheck`、`npm test`（31/31）、`npm run build`、`npm run smoke:providers`（1440px/390px）。
- 边界：WP4.2 主任务仍未完成；Provider 能力、路径映射、重连状态和更完整的错误详情仍需继续实现。WP4 Issue #5 保持 Open / Project `In Progress`。

### 2026-11-29 · WP4.4/WP4.4a 三台真实开发机 Tier-2 验收

- 结果：`node scripts/smoke-host-telemetry.mjs zgca_pro6000 zgca tencent`（等价 `npm run smoke:host-telemetry -- zgca_pro6000 zgca tencent`）三台全部通过，均为 `status=fresh`，第二次读取均命中同一 15 秒缓存。当次采样：
  - `zgca_pro6000`：`aibox-r0555892b569-7c644b5979-z6vqt` / `root`，load1=8.35、cpu=4.6%、内存=10.8%、磁盘=97.7%。
  - `zgca`：`di-20261111042220-hgh85` / `root`，load1=12.79、cpu=49.2%、内存=4.3%、磁盘=64.6%。
  - `tencent`：`VM-0-16-ubuntu` / `ubuntu`，load1=0.05、cpu=1.3%、内存=49.8%、磁盘=75.1%。
- 数据来源：主机名与登录用户由 `ssh <target> 'hostname; id -un'` 只读确认；指标由 telemetry 的只读 `/proc/loadavg`、`/proc/meminfo`、`getconf _NPROCESSORS_ONLN`（回退 `nproc`）和 `df -Pk "$HOME"` 采样。未创建远端文件、未启动 Codex、未访问默认会话或真实项目。
- 缓存：每条样本 `sampledAt`/`expiresAt` 相差 15000ms；第二次 GET 的 `sampledAt`、`expiresAt` 和全部指标与首次完全一致。
- 下一步：WP4.4/WP4.4a 三台参数化验收完成，转入 WP4.2 Host 管理增强（添加、探测、启停、Provider 能力、路径映射、重连状态与错误详情）。
- GitHub：本切片仅更新文档；建议 WP4 Issue #5 保持 Open / In Progress，WP4.4/WP4.4a 标记完成；GPU vendor adapter 与 WS/Agent telemetry 仍为后续可选能力。

### 2026-11-29 · WP4.4/WP4.4a Host telemetry 可信遥测与真实 SSH Tier-2 验收

- 实现：Windows 本机不再用不支持的 `loadavg` 伪造 0% CPU；SSH 采样改为异步并按用户/Host 去重在途请求，固定 `sh -c`、`LC_ALL=C`、受限 `PATH`，错误映射为不含服务端密钥路径的稳定摘要，非 Linux 返回 `unsupported`。Resources 面板始终显示状态和 expiresAt，新增过期文案。
- 验证：新增 `scripts/smoke-host-telemetry.mjs` 并登记 `npm run smoke:host-telemetry`。以 `npm run smoke:host-telemetry -- zgca_pro6000` 对真实 SSH alias 通过：隔离 Gateway 完成认证并创建 SSH Host 后读取 `GET /api/hosts/:id/telemetry`，确认 `status=fresh`，CPU/load、内存、磁盘读数有效，`sampledAt`/`expiresAt` 为数值且相差 15000ms；第二次读取复用同一采样，`sampledAt`、`expiresAt` 与全部指标一致，证明 15 秒缓存命中。不存在的主机名返回 `offline` 并以退出码 1 报告 Gateway 尾部日志。缓存复用、过期重采、首次 offline、已有样本 stale、unsupported 主机和过期文案均有确定性测试。
- 只读边界：smoke 仅通过远端 `/proc`、`getconf`、`df` 采集指标，不创建远端文件、不启动 Codex、不读取默认会话或真实项目；Gateway 数据目录、认证用户和 Host 记录均位于临时隔离目录，成功退出后删除。
- 边界：本轮只验收一台真实 SSH 开发机；三台并发/参数化、GPU vendor adapter、WS/Agent telemetry、Host 探测与错误分类尚未覆盖。
- 下一步：将同一命令扩展为三台开发机多 target 验收，随后进入 WP4.2 Host 管理增强（添加、探测、启停、Provider 能力、路径映射、重连状态与错误详情）。
- GitHub：本切片待提交；建议 WP4 Issue #5 保持 Open / In Progress，待三台验收后再勾选 WP4.4/WP4.4a。

### 2026-11-29 · WP4.4 Host 资源遥测最小闭环

- 实现：新增 `server/src/telemetry.ts` 和 `GET /api/hosts/:id/telemetry`。本机 Host 读取 Gateway OS 的 CPU/load、内存和磁盘；SSH Host 通过只读 `/proc`、`getconf`、`df` 采集远端 Linux 指标。响应固定包含 `status`、`sampledAt`、`expiresAt`、CPU、内存、磁盘和 GPU 保留字段。
- 状态语义：Gateway 按用户/Host 缓存 15 秒；首次失败返回 `offline`，已有成功样本刷新失败返回 `stale`，WS/Agent 返回 `unsupported`。Host 配置变更或删除会清除缓存。SSH key 和远程路径只在 Gateway 侧使用。
- UI：HostDialog 增加 Resources 操作和响应式资源面板，显示 CPU、内存、磁盘、采样时间与不可用状态；手机宽度下指标改为单列。
- 验证：`npm run typecheck`、`npm test`（27/27）、`npm run build`、`npm run smoke:providers`（1440px/390px）、`git diff --check` 通过；API fixture 覆盖本机 telemetry fresh 样本。SSH 三台真实开发机、GPU vendor adapter、WS/Agent telemetry 尚未验收。
- GitHub：WP4 Issue #5 开始进入实现，但保持 Open / Backlog 之外的细分状态需在 Project 中单独更新；WP3 Issue #4 继续 Open / In Progress。

### 2026-11-29 · Gateway stale approval 失效与 pending runtime 强制清理

- 实现：扩展 `scripts/smoke-codex-ssh-approval.mjs`，为产品 Gateway 建立远端模型转发和隔离 Codex wrapper，通过真实 Gateway API 启动 pending command approval；断开唯一 SSH local-forward 后，SSE 收到 `request-invalidated`，旧 Hub approval ID 回执返回 404，Host 重连后的 `/api/hosts/:id/requests` 与 session SSE `request-state` 均为空。
- 清理：发现 pending approval 会让远端 app-server 忽略/延迟 `SIGTERM`，补充受 PID/token hash 精确校验保护的 TERM、5 秒有界等待和同一 token 进程 KILL 回退；不使用宽泛 `pkill`。
- 边界：这是 Gateway 层 stale approval/no-replay 和 runtime cleanup 验收，不是同一 Provider app-server 实例的 approval replay。managed disconnect 会销毁旧远端 runtime；真正 replay 需要独立持久 app-server fixture。SSH PTY 继续保持关闭。
- 验证：product-only Windows-to-WSL smoke 通过；`npm run typecheck`、`npm test`（27/27）、`npm run build`、`node --check scripts/smoke-codex-ssh-approval.mjs`、`git diff --check` 通过。完整 TUI smoke 本轮未复跑，原因是当前可用 Windows Codex `0.171.0-alpha.13.2` 与 Linux fixture `0.172.0` 不匹配。
- GitHub：WP3 Issue #4 与 M1 Project 卡继续保持 Open / In Progress；真实 Provider replay 和 Gateway 强杀/重启仍为后续任务。

### 2026-11-28 · 受管 SSH approval 生命周期夹具

- 覆盖：扩展 `HostConnection` 确定性测试，验证 command 与 file-change approval 使用同一 SSH managed WebSocket transport、保留原生 request ID 并按 thread ID 绑定回执；同时覆盖 Provider `serverRequest/resolved`、transport disconnect 后 pending request 失效，以及 reconnect 后相同原生 ID 不复用旧 Hub request ID。
- 行为：错误 thread 的回执不消费请求；Provider 已 resolve 或原 transport 已断开时，旧 Hub request ID 均不能再响应。重连后不会自动重放旧 pending approval。
- 验证：`npm run typecheck`、`npm test`（27/27）、`git diff --check` 通过。
- 边界：这是合成 HostConnection lifecycle fixture，不是实际 Codex 对 file-change approval 或 reconnect replay 的 SSH 端到端证明。真实 SSH smoke 仍只覆盖一类 command approval；owner/queue/handoff 断连行为、Gateway 强杀/重启和 SSH PTY 继续待验收。
- GitHub：WP3 Issue #4 与 M1 Project 卡保持 Open / In Progress；不启用 SSH PTY。

### 2026-11-29 · SSH managed approval 真实端到端验收

- 结果：完整 Windows-to-WSL smoke 通过。真实 Gateway 经 HTTP API 创建并读取 managed SSH Codex thread；终止唯一 SSH local-forward 后 Host 变为 offline，旧远端 app-server 与 listener 被清理；下一次 Provider 请求自动重连并读取同一 thread/cwd，Host 恢复 online 且只保留一个 runtime。随后停止隔离 sshd，确认 Host offline、远端 runtime 清理；重启 sshd 后再次触发连接，读回同一 thread/cwd 且仅有一个 runtime。正常 `shutdown` 退出码为 0。
- 审批：匹配版本的 Windows/Linux Codex CLI `0.172.0` 在同一远端 loopback app-server 上验证 TUI-originated command approval 与 observer-originated file-change approval。command request 确认 `availableDecisions` 包含 `cancel` 后回执；file-change request 按 `0.172.0` 协议校验 `itemId`、`turnId`、`threadId`、`startedAtMs`，发送 `cancel`。两个 turn 均回到 idle，command/file marker 在回执后和 app-server 停止后均不存在。
- Fixture 修正：模型 catalog 增加必需的 `base_instructions`，避免 Codex 0.172.0 将模型降级为 unknown metadata 而不注册 `apply_patch`。file-change approval 不携带 command approval 的 `availableDecisions`，验收按其独立 response schema 执行。
- 文件：更新 `scripts/smoke-codex-ssh-approval.mjs`、`scripts/codex-pty-smoke/README.md`、`README.md`、`docs/development-plan.md`、ADR 0006 和本文件。
- 边界：这证明 managed SSH observer/approval transport、local-forward 断连重连及 sshd 离线恢复，不证明产品 SSH PTY 已可用；Gateway 强杀/重启、approval replay、owner/queue/handoff 并发换手、远端 PTY cwd/生命周期仍待验收。SSH PTY 继续关闭。
- 验证：`node --check scripts/smoke-codex-ssh-approval.mjs`、product-only 与完整 SSH smoke、`npm run typecheck`、`npm test`（27/27）、`npm run build`、Cargo fmt、Clippy `-D warnings`、Tauri `cargo check --locked`、`git diff --check` 通过。
- GitHub：WP3 Issue #4 与 M1 Project 卡继续保持 Open / In Progress。

### 2026-11-28 · SSH HostConnection 共享 app-server transport

- 实现：SSH Host 可显式选择 managed shared app-server transport；默认仍使用原有 `codex app-server proxy`，不改变既有 SSH Host 行为。启用 managed transport 后，Gateway 启动远端仅绑定 loopback 的 app-server、建立专用 SSH local forward，并把转发后的 WebSocket 作为该 Host 的唯一 canonical `Transport`。Structured RPC、queue/thread inspection、approval request/reply 都走该 transport；SSH observer 声明 `requiredHumanApproval`。
- 生命周期与凭据：每次 runtime 使用独立随机远端端口、随机 token 与 PID 文件标识。远端命令只接收 token 的 SHA-256；原 token 留在 Gateway 内存并经 bearer header 提供给 observer。关闭/断连/启动失败时先回收本机 tunnel/server SSH 子进程，再通过远端 PID 和进程参数中的 token hash 精确核验后清理；不使用宽泛 `pkill`。同一 Host 替换配置时，新连接等待旧 runtime 清理结束。
- Gateway shutdown：新增 Host registry 全局清理；关闭开始后拒绝新 HostConnection，并等待现有清理与 HTTP server close。HTTP client/WebSocket 最多等 2 秒后强制关闭，Gateway 7 秒仍未完成会以失败退出；Tauri sidecar 等待 9 秒后才强制停止。
- 测试：注入 runtime 验证远端命令参数、loopback bind、SSH forward、token 不经 SSH 命令传递、observer capability、pending approval 在 transport close 后失效、远端精确清理命令及 tunnel 未 ready 时的部分资源回收。
- 验证：`npm run typecheck`、`npm test`（27/27）、`npm run build`、Tauri `cargo check --locked`、smoke 脚本语法检查和 `git diff --check` 通过。Rust 格式检查报告 `gateway.rs` 的既有格式差异。Windows-to-WSL 产品 Gateway smoke 启动真实 `server/dist/index.js`，登录态创建 SSH Host、Workspace 和 Codex thread；终止产品 Gateway 唯一 local-forward 后，Host 离线、旧 app-server 及 listener 消失。下一次 Provider 请求重连后，`fresh=1` 读取到同一 thread ID/cwd，Host 在线且只有一个 runtime；正常 stdin `shutdown` 退出码 0 并清理新 runtime。完整 smoke 还通过一个 TUI command approval `cancel` 闭环。命令与依赖见 README “隔离 SSH smoke”。
- 边界：真实验证覆盖转发进程断开/自动重连与正常 Gateway shutdown，不覆盖 Gateway 强杀/重启或 SSH server 主机离线。SSH native PTY 仍不可用；`managedCodexTerminalTarget()` 仍拒绝非本机 Host。TUI attach、file-change/其他审批、owner/queue handoff 集成、并发换手和远端 PTY cwd 仍待验收。
- 文档：实现边界与启用门槛见 [ADR 0006](adr/0006-remote-codex-pty-shared-transport.md)。
- GitHub：WP3 Issue #4 与 M1 Project 卡保持 Open / In Progress。

### 2026-11-28 · PTY 恢复前重新核对输入 owner

- 修复：Gateway 发现已有 Codex PTY session 但子进程已退出时，不再直接重启 CLI。先确认会话仍由受管 `pty` channel 持有，再通过 SQLite CAS 将 owner 暂时锁为 `switching`，并从该 Host 的 canonical connection 重新检查 thread 状态、完整队列和 pending requests；仅确认 idle 后恢复 PTY 输入状态并启动新进程。
- 失败行为：owner 不存在、channel 已变化、状态为 unknown/busy、thread 活动、存在审批/用户输入/排队项，或 observer 检查失败时均不启动终端。该检查不切换 channel，也不重放终端输入；验证期间并发写入被 owner fence 拒绝。
- 测试：新增服务级覆盖活动 turn、审批 flag、queue、pending request、observer 断连的拒绝，以及 CAS 检查期间并发 PTY 输入被拒和 idle 后重新允许。
- 验证：`npm run typecheck`、`npm test`（25/25）、`npm run build`、`git diff --check` 通过。
- 边界：这是本机 PTY 退出后的恢复加固，不实现 SSH shared app-server/tunnel 或远端 PTY。远端 transport 仍需由 HostConnection 持有，并完成 SSH disconnect/reconnect 与 owner/approval 集成验收后才能开放。
- GitHub：WP3 Issue #4 与 M1 Project 卡继续 Open / In Progress；本切片不满足 WP3.1 或 WP3 完成条件。

### 2026-11-28 · SSH TUI command approval cancel 闭环

- 结果：新增 `scripts/smoke-codex-ssh-approval.mjs`，在独立 WSL sshd、远端 loopback Linux Codex app-server、SSH local forward、Windows 原生 TUI 和结构化 observer 上验证共享会话路径。observer 收到 TUI 的 `item/commandExecution/requestApproval` 后，先确认 `availableDecisions` 公布 `cancel`，再用原 JSON-RPC request ID 回执。
- 安全验收：隔离 turn 到达终态、thread 回到 idle；合成 shell 命令的 marker 在回执后及 app-server 停止后均不存在。整个测试仅使用临时 CODEX_HOME/Workspace、一次性密钥及回环合成 Responses endpoint；不读取真实认证、不触碰现有 SSH Host 或会话。成功后自动清理已验证的 fixture。
- 兼容性：通过组合为 Windows 与 Linux Codex CLI `0.172.0`。Windows app 内置 `0.171.0-alpha.13.2` 与 Linux `0.172.0` 混用时，在 TUI attach 前报 `No saved session found`；不能把该结果误判为 SSH 或审批失败。
- 历史结果：此前旧隔离运行向审批请求发送未公布的 `decline` 后出现 command item started，仍按未知结果记录；marker 缺失不构成未执行证明。此次使用全新 fixture 与 provider 明确公布的 `cancel` 完成独立安全验收，不追认或改写旧请求结果。
- 未验证：file-change approval、其他 approval/elicitation/user-input 类型、审批与重连 replay 的组合、Gateway 输入 owner/PTY 生命周期集成、SSH 断连/并发换手/Gateway 重启。因此本结果只验证候选 transport 上一个 command approval 类型，不启用产品 SSH PTY。
- 验证：`node --check scripts/smoke-codex-ssh-approval.mjs`、SSH 端到端 smoke、`npm run typecheck`、`npm test`（24/24）、`npm run build`、Cargo fmt、Clippy `-D warnings`、`git diff --check` 均通过。GitHub 同步与提交推送待本轮完成；WP3 Issue 保持 Open / In Progress。

### 2026-11-28 · SSH PTY 共享传输边界

- 调查结论：现有 SSH Host 的结构化读写经 `codex app-server proxy`；Gateway 本机 TUI 则连接 Gateway 管理的 WebSocket app-server。直接在 SSH 远端再启动普通 `codex resume` 没有证据证明会共享 Hub observer 的 turn、queue 和 approval 状态。
- 安全决定：不保留简单的 `ssh -tt codex resume` PTY 草案。若它运行在独立 app-server 上，Gateway 可能看不到活动 turn/审批，破坏显式输入 owner 与换手守卫。SSH Host 继续拒绝 native PTY；本机已验收路径不变。决策记录见 ADR 0006。
- 候选拓扑：远端 app-server 只绑定 loopback；Gateway 通过 SSH 本地端口转发建立 observer WebSocket，PTY TUI 再连同一 app-server 实例。当前 `app-server proxy` stdio stream 本身不是 TUI attach endpoint。已用 WSL Linux Codex CLI `0.172.0` 实测 loopback app-server 经 SSH local forward 可达：隔离 observer 收到 `/readyz` 200、完成 WebSocket `initialize`，并成功 `thread/start`；握手返回远端 Linux host 信息。
- 本机审批 fixture：第二个 observer 声明 `requiredHumanApproval` 后可收到 TUI 发起的 `item/commandExecution/requestApproval`。fixture 现在先断言 `availableDecisions` 包含 `cancel`，再用原 JSON-RPC request ID 发送该决策；Codex CLI `0.171.0-alpha.13.2` 隔离 smoke 通过，turn 结束且合成命令 marker 不存在。脚本见 [`scripts/codex-pty-smoke/README.md`](../scripts/codex-pty-smoke/README.md)。
- SSH 实测补充：远端 TUI attach 后，observer 曾收到同 thread 的用户输入、turn 完成事件和 command approval。第一次回执错误使用未出现在 `availableDecisions` 中的 `decline`；随后日志出现 `serverRequest/resolved`、`item/started` 及新的 pending approval。尽管隔离 workspace 未发现 marker 文件，执行结果仍按未知处理，不能声称命令未执行或审批已安全取消。已停止专用 app-server 与临时 sshd；未触碰其他 Codex SSH 连接。重新验证必须使用全新隔离会话并只提交请求公布的 `cancel`。
- 未验证：SSH 上正确 cancel 的闭环、file-change approval、其他 approval/elicitation/user-input 类型、重连 replay、生产 UI 在 PTY owner 下的审批策略，以及 SSH 断连/并发换手/Gateway 重启。
- 本轮验证：修订后的本机 shared-session approval smoke 通过；Rust smoke `fmt`、`clippy --locked -- -D warnings`、build 通过；`node --check scripts/smoke-codex-shared-session.mjs`、`npm run typecheck`、`npm test`（24/24）、`npm run build`、`git diff --check` 通过。SSH 的基本 loopback observer transport 已单独通过，但有 TUI/审批的端到端验证仍未通过验收。
- GitHub：WP3 Issue #4 保持 Open / In Progress。没有 SSH Host 端到端验收，不把该能力标记完成。

### 2026-11-28 · WP3.1 Gateway 重启后的 PTY 恢复

- 结果：受管 Codex PTY 进程不会跨 Gateway 进程存活；Gateway 退出会关闭旧 PTY。SQLite owner 的 `channel=pty/state=ready` 持久保留。重启后用户重新打开终端时，新 Gateway 以新的 terminal ID 启动 `codex resume --remote`，恢复同一原生 thread，不把输入权静默转给 structured channel。
- 验收：扩展 `scripts/smoke-codex-managed-terminal.mjs`：使用真实 Windows ConPTY 和 Codex CLI `0.172.0`、loopback 合成 Responses endpoint、隔离数据库/CODEX_HOME/Workspace。实测创建终端并执行 `/status`、关闭 Gateway、重启复用数据库、核对 PTY owner、新终端恢复同一 session、再次执行 `/status`、显式归还 structured owner；完整 smoke 通过。单测增加 Gateway startup recovery 保留 PTY channel 的断言。
- 安全边界：这是用户重新打开终端触发的 session 恢复，不是自动重放任何 PTY 字节；WS 未确认输入仍不重发。运行中的模型请求、审批或排队项仍由换手实时检查拒绝。此次未读取真实认证或触达外部模型。
- 验证：`npm run typecheck`、`npm test`（24/24）、`npm run build`、真实隔离 Gateway restart ConPTY smoke 和 `git diff --check` 均通过。
- 未完成：SSH/Agent Host PTY、SSH 断线恢复及 SSH Host 的 PTY 权限/路径验收。WP3 Issue #4 保持 Open / In Progress。

### 2026-11-28 · WP3.1 unknown 输入人工核对

- 结果：终端在写入回执未知或恢复发现未决 operation 时显示 operation ID 与风险提示；用户明确确认“可能已送达且不重发”后，调用受登录保护的 reconcile API。
- 服务端：仅接受精确匹配的 operation ID；CAS 将对应行锁为带 operation ID 的 `switching`，实时读取 Codex thread 状态、全部 queue 页和待处理请求。只有明确 idle、无审批、无队列时转回 `ready`，保留当前输入 channel 并递增 owner epoch。读取失败、活动状态、错误 ID、并发核对均保留 unknown；Gateway 在核对期间退出时，启动恢复也转回 unknown。没有任何路径会重放输入。
- 验收：状态机测试覆盖显式确认、错误 ID、活动 turn/审批/队列、Host 离线、核对并发、写操作竞争、Gateway 重启中断核对和成功恢复；API fixture 验证缺少确认时拒绝、错误 ID 不触达 Provider、结构化 idle 状态成功解除。`npm run typecheck`、`npm test`（24/24）、`npm run build`、`git diff --check` 通过。
- 边界：live idle 只说明当前无活动/待处理工作，不证明先前输入已经被 CLI 处理；UI 明确要求用户检查 TUI，且不提供重发。尚未完成 PTY 所有权跨 Gateway 重启和 SSH Host 验收。
- GitHub：WP3 Issue #4 与 M1 Project 卡保持 Open / In Progress；WP3.1 与 WP3 均未完成，不关闭 Issue。

### 2026-11-28 · WP3.1 Gateway 管理 Codex TUI/PTy

- 结果：新增本机 Gateway 受管 Codex 会话的原生 TUI 终端模式；原有命令终端保留。Gateway 通过 `node-pty` 启动 Codex `resume --remote`，共享 Web UI 使用懒加载的 xterm.js，按 ResizeObserver 同步终端尺寸。
- 输入权：受管会话创建时默认 `structured`；用户显式打开 Codex TUI 后先执行线程状态/队列/审批守卫，再转为 `pty`。只有用户显式“Return control to chat”且状态可确认空闲时才转回，并关闭 PTY。关闭面板或 WS 断开只 detach，Gateway 退出才回收所有 PTY。PTY 的 `input-ack` 只确认写入终端，不代表 Codex 已解析或处理。
- 安全与边界：终端启动拒绝无 owner、未知输入结果、busy owner、非 Gateway 本机 Host 及尚无首轮 rollout 的新会话；后者不切换 owner。WS 使用同源 Origin 检查和 `ch_session` 登录 Cookie，不用 URL bearer token；每个会话一次只连接一个 UI 客户端。WS 断线不重放未确认输入。暂不支持 SSH/Agent Host、外部/旧 Codex 会话、AGY 或 Claude PTY，也没有未知输入结果的人工解除 UI。
- 首条消息：真实 CLI 发现新建 thread 在首条用户消息前没有 rollout，Codex 对 `thread/turns/list` 与 `thread/resume` 返回明确的未 materialized/no rollout。结构化消息仅将这两个特定错误解释为“新 thread 尚无历史”，允许通过 `turn/start` 发送首轮；其他协议错误照旧失败关闭。
- 验收：本机 Windows ConPTY、Codex `0.171.0-alpha.13.2` 的隔离 `scripts/smoke-codex-managed-terminal.mjs` 通过：空会话启动被拒且 owner 不变、loopback Responses 首轮、登录态 WS attach、原生 `/` 补全和 `/status` 显示 session ID 与只读权限、显式归还后 owner 为 `structured`。Rust 原生远端 PTY smoke 和共享会话/重连/审批 smoke 亦通过；全流程不读取真实登录、不发外部模型请求。
- 构建检查：`npm run build`、`npm run typecheck`、`npm test`（23/23）、`npm run smoke:providers`（1440px/390px）、`git diff --check` 全通过。
- 文件：新增 `server/src/codexTerminal.ts`、`web/src/components/CodexTuiTerminal.tsx` 和本机隔离 smoke；更新 RPC、Express WS 升级路由、终端 UI、样式、开发计划及 ADR 0005。
- GitHub：WP3 Issue #4 与 M1 Project 卡继续 Open / In Progress；WP3.1 尚有未知写入恢复与 SSH 行为未验收，不关闭 Issue。

### 2026-11-28 · WP3.1 TUI 审批可观测性

- 结果：扩展隔离共享会话 smoke。模拟模型向 Codex TUI 返回需要 `require_escalated` 的合成命令；另一个结构化 app-server 客户端通过 `thread/read` 观察到 `waitingOnApproval`。
- 安全：审批保持待处理并结束隔离 app-server；验证执行命令生成的文件不存在。请求只到回环模型端点，不使用真实认证，不触碰真实会话。
- 验收：真实本机 Codex CLI `0.172.0` + Windows ConPTY 运行 smoke 通过；`cargo build --locked`、`npm test`（21/21）、`npm run typecheck`、`git diff --check` 通过。
- 文件：更新 `scripts/codex-pty-smoke/src/main.rs`、`scripts/smoke-codex-shared-session.mjs`、smoke README、`docs/development-plan.md` 和本文件。
- 边界：这证明 Gateway 的线程状态可观察到 TUI 审批，不等于产品 PTY 已接入。仍需实现 Gateway 管理的 PTY 启动、resize、输入、断连和销毁；用户显式换手与未知输入结果不得自动重放；SSH 尚未验证。WP3 Issue #4 与 Project 仍为 Open / In Progress。

### 2026-11-28 · WP3.1 持久化输入仲裁状态

- 结果：将受管 Codex 输入仲裁从进程内锁升级为 SQLite 状态机和 CAS。写请求预留期间即阻止其他写者；Provider dispatch 前标记 `dispatching`，成功或明确拒绝后释放；未知传输结果保留 operation ID 并拒绝重试。换手检查也持久化为 `switching`，成功时递增 owner epoch。
- 恢复：Gateway 启动时把残留 `dispatching` 转为 `outcome_unknown`，不重放；`reserved` 和 `switching` 没有发起 Provider 写操作，可恢复为 `ready`。旧数据库迁移会把原 `unresolved_operation` 映射为 unknown。
- 验收：新增重启恢复和旧 schema 迁移测试，确认 dispatching 不重放、未 dispatch 的 reservation / handoff 可释放、持久化 switching 期间写操作被拒绝、旧 operation ID 保留为 unknown。`npm run typecheck`、`npm test`（23/23）、`npm run build`、`git diff --check` 通过。
- 边界：这是接入 PTY 前的输入控制底座，不是可用 PTY。暂不提供未知结果人工核对/解除入口；仍需连接 PTY transport、输入回执与断线行为，并在 SSH Host 验证。WP3 Issue #4 与 Project 继续 Open / In Progress。
- 下一步：接入 Gateway 管理的 Codex PTY runtime；未知写入结果仍按 at-most-once 处理。

### 2026-11-28 · WP3.1 Codex 换手状态实测

- 结果：换手守卫不再接受调用方传入的状态断言，改为直接通过 HostConnection 读取 `thread/read`、分页 `thread/queue/list` 和本连接待处理请求。未知/未加载状态、坏响应、队列检查失败或重复/超限游标均失败关闭。
- 实测：隔离 Codex `0.172.0` app-server 会话在重连后可读到活动 turn 与非空队列；模型响应释放后读到 idle 与空队列。被删除的排队项没有执行。仍未证明 TUI 来源的 pending approval 能通过 active flags 被 Gateway 看见。
- 验收：`npm test`（21/21）、`npm run typecheck`、`npm run build`、共享会话 smoke 和 `git diff --check` 通过。
- 边界：没有产品级 PTY runtime/切换入口，不能称为可用换手功能。下一步将 PTY 输入生命周期接入守卫，单独验证原生 TUI 审批可观测性，再做显式切换、未知结果恢复与 SSH 验收。WP3 Issue #4 与 Project 保持 Open / In Progress。

### 2026-11-28 · WP3.1 Gateway 托管 Codex 输入仲裁

- 结果：新建与 fork 的 Codex 会话在 SQLite 登记输入通道，默认 `structured`；旧会话只报告 `unmanaged`，兼容行为不变。托管会话的结构化发送、steer、排队、打断和审批核对通道；排队不降级到外部 CLI。
- 安全边界：内部换手检查阻止活跃 turn、pending 审批、队列与未决写入。写 RPC 断线或超时导致结果未知时，保留 operation ID，拒绝后续写入与换手，不自动重放。尚未开放 PTY 写入口、手动换手、未知结果恢复或外部独占写锁。
- 验收：合成 Provider 覆盖并行写入冲突、回执前断线、重试不发 RPC、PTY 持权时 API 拒绝；服务层测试覆盖跨用户/主机隔离、双向换手与拒绝条件。`npm test`（21/21）、`npm run typecheck`、`npm run build`、`git diff --check` 通过。WP3 Issue #4 和 Project 继续 In Progress。

### 2026-11-28 · WP3.1 Codex 审批连接绑定

- 结果：审批以 Hub 不透明 ID 绑定来源连接与线程。断线或 Provider 标记已处理时失效；SSE 重连只展示当前审批，不重放旧审批。客户端移除主机级降级请求。命令/文件审批按本机 Codex `0.172.0` 生成的协议定义编码。
- 验收：合成 app-server 验证跨会话及主机级拒绝、断线清理、重连复用原生 ID 时旧回执拒绝、新回执正确、普通 SSE 事件仍可重放。实际 Agent 进程在本机合成 app-server 上验证审批双向转发及上游断线失效。
- 检查：`npm test`（20/20）、`npm run typecheck`、`npm run smoke:providers`（Edge 1440px 和 390px）、`git diff --check` 通过。浏览器实测审批失效后移除，以及在新审批中拒绝。
- 边界：旧 Agent 须升级才开放转发审批。未接管既有会话、执行审批中的原生命令或使用真实 SSH；权限申请等其他交互未接入通用审批。Issue #4 和看板保持 In Progress。
- 下一步：实现 Gateway 管理会话的写入通道仲裁与显式切换，继续验证真实 Provider 和 PTY 的审批归属。

### 2026-11-28 · WP3.1 Codex 共享会话写入与重连

- 实测：Windows ConPTY / Codex `0.172.0` 在同一个临时 app-server 上以结构化客户端创建只读会话，原生 TUI 按 ID 恢复。TUI 附着时结构化客户端仍能提交；结构化客户端断开、重新连接并 `thread/resume` 后，TUI 也能提交，新连接收到该会话的 `turn/completed`。
- 结果：两条输入均到达本机合成 Responses 端点，端点固定报错，没有调用外部模型、读取真实认证或接管已有会话。这是连接并存与顺序提交验证，不是抢写或审批重连验收。
- 验收：共享会话 smoke、本地与远程 PTY smoke、Cargo fmt/Clippy 和 `npm test`（20/20）通过。远程 smoke 的后端和 TUI 均从临时工作区启动，等待原生欢迎界面后再输入。
- 决策：[ADR 0005](adr/0005-codex-input-ownership.md) 确定 Gateway 自管会话必须显式仲裁输入权；共享 app-server 的附着/订阅状态不是互斥锁。独立外部客户端不在 Gateway 的互斥保证之内。
- 下一步：先处理审批的连接生命周期和断线后过期回执，再做显式换手与 PTY 集成。未新增产品写入口；WP3 Issue #4 和看板继续 In Progress。

### 2026-11-28 · WP3.1 Codex 原生 PTY 可行性

- 结果：新增独立 Rust smoke。Windows ConPTY 上实测 Codex `0.172.0` 的本地 `--no-daemon` 和 TUI `--remote` 连回环 app-server，均能显示原生 `/` 补全、执行 `/status` 并显示会话/只读/零用量状态、通过 `@` 找到合成文件候选。
- 验收：两条 smoke 复跑通过，`cargo fmt --check`、`cargo clippy --locked -- -D warnings` 通过。测试使用临时 `CODEX_HOME` 和工作区，不读取既有会话或认证、不提交模型请求，也不确认文件选择。
- 边界：当前不是产品能力。未接入 Hub PTY 或改动 Composer，未验证真实 SSH、同会话双客户端的写入/审批归属、断线重连；终端显示不是结构化事件。WP3 Issue #4 保持 Open / In Progress。
- 下一步：先用隔离新会话验证单写者、审批路由及断线恢复；保留现有 app-server 为结构化消息和审批通道。

### 2026-11-28 · WP3.1 Codex 交互契约覆盖（进行中）

- 结果：扩展可控 app-server fixture，集成验证空闲会话发送和 model/effort/readonly 参数、运行中 steer、排队请求、活动 turn interrupt、无活动 turn 冲突、外部 writer 锁冲突后的排队回退、SSE snapshot/增量/重连重放及审批请求回执。
- SSE：事件缓冲重放仍保留原事件 ID；连接断开清理提前注册，覆盖 Provider 尚未完成首个异步 snapshot 时客户端离开的情况。确定性 fixture 不依赖本机真实 Codex 会话。
- 审批：session-scoped 回执现在核对 pending request 的 `threadId`；跨会话 ID 返回 404 且保留 pending，请求所属会话才能向 Provider 回传 decision。测试确认 JSON-RPC request ID 和 decision 均正确。
- 真实 CLI：Codex CLI `0.172.0` 在隔离临时 `CODEX_HOME` 下完成 app-server `initialize` 和空 `thread/list`；没有连接真实 Hub、读取用户 rollout、创建会话或调用模型。
- `/` 边界：app-server `turn/start` 发送用户输入，不调用交互式 TUI slash parser；本机协议检查未发现 TUI 命令目录或 dispatch 方法。移除 Composer 的本地假命令菜单，并对形如 `/command` 的 Codex 草稿在发送/排队/steer 前明确拦截，说明此 Composer 不支持原生命令；多段 Unix 路径（如 `/home/project/file`）不会被拦。此处不声称已支持原生命令。
- `@` 边界：保留工作区 `@file` 选择器，未接管其他 CLI 的原生 mention 语义。
- 文件：更新 `server/src/hub.ts`、`server/src/routes/requests.ts`、`server/test/api.test.ts`、`web/src/components/Composer.tsx`、`web/src/lib/inputSemantics.ts`、`server/test/unit.test.ts`、`docs/development-plan.md` 和本文件。
- 验收/测试：`npm test`（20/20）、`npm run typecheck`、`npm run build`、`git diff --check` 通过；Composer slash 候选识别有纯逻辑测试，覆盖多段 Unix 路径和普通行内 slash 文本。此前 SSE/审批 fixture 仍覆盖实际 JSON-RPC 方法、参数、事件 ID、跨会话拒绝及 Provider 回执。
- 未完成与风险：native `/` 需要交互式 PTY/TUI 或 Provider 明确支持的原生命令 API；当前只避免误投递为普通 prompt。真实会话权限/owner 安全验收未完成；本机 smoke 仅验证隔离环境下真实 app-server 初始化与空会话列表。
- GitHub：WP3 Issue #4 和 Project 卡保持 Open / In Progress；WP2 Issue #3 仍 Open / In Progress，pending-settle 等待 WP8。
- 下一步：评估 PTY/TUI 接入方式，再完成真实会话权限/owner 安全验收；WP3.1 与 Issue #4 保持 In Progress。

### 2026-11-28 · WP3.4 Provider capability descriptors（进行中）

- 结果：增加按 Host 的只读 Provider capability 描述接口：`GET /api/providers` 与 `GET /api/providers/:provider?hostId=...`。能力值统一使用 `supported`、`unsupported`、`unknown`，不把 capability 当作写权限。
- 当前边界：Codex app-server 的结构化会话控制、stream、审批和 fork 标为 supported；native `slash` 与 native `mention` 标为 unsupported。Claude 仅开放 discovery/read；AGY 未由现有契约验证的能力保留 unknown。
- 文件：新增 `server/src/providers.ts`、`server/src/routes/providers.ts`、`docs/adr/0003-provider-capability-and-native-slash-boundary.md`；更新 `server/src/index.ts`、`web/src/lib/api.ts`、`server/test/api.test.ts`、`docs/API.md`、`docs/development-plan.md` 和本文件。
- 验收/测试：`npm run typecheck`、`npm test`（20/20）、`npm run build`、`git diff --check` 通过；API fixture 验证 Codex/Claude descriptor 和未知 Provider 拒绝。
- 未完成与风险：descriptor 当前是保守静态声明，尚未探测真实 CLI 版本/命令目录；其余会话控件尚未完全 capability-driven。WP3.4 与 Issue #4 继续 In Progress。
- 下一步：让只读会话控件也消费 capability descriptor；native slash 仍需 command API 或单写者 PTY/TUI 方案。

### 2026-11-28 · WP3.4 capability-driven UI（进行中）

- 结果：New Session 通过 `/api/providers` 按 Host/Provider capability 过滤可创建目标；Composer 通过当前 Host/Provider descriptor 决定是否拦截命令形输入。descriptor 不可用时保留旧静态兼容判断，Claude 仍不可创建。
- 文件：更新 `web/src/lib/api.ts`、`web/src/views/NewSessionDialog.tsx`、`web/src/components/Composer.tsx`、`docs/development-plan.md` 和本文件。
- 验收/测试：`npm run typecheck`、`npm test`（20/20）、`npm run build`、`git diff --check` 通过。
- 未完成与风险：尚未在浏览器中用真实多 Host capability 数据完成视觉/交互验收；描述仍是保守静态声明，不能替代真实 CLI 版本探测。
- 下一步：补浏览器验收与 Host 探测，之后继续 PTY/TUI 原生 `/` 方案。

### 2026-11-28 · WP3.4 多 Host 浏览器验收

- 修正：批量与按 Host 查询的 descriptor 都在每条记录中携带 `hostId`，避免 Composer 把有效响应当作跨 Host 旧数据。新建会话尊重可用性和发送能力，Composer 分别使用发送/打断能力；原生 `/` 不进入结构化消息接口。Claude 仅开放元数据发现，不声明 transcript 读取。
- 验收：`npm run smoke:providers` 使用隔离的本地 Hub、合成 Codex/AGY Host 和本机 Edge，在 1440px、390px 验证 Provider/Host 筛选、Claude 创建禁用、`/model` 不发请求且保留草稿、Codex `@file`、无水平溢出和无浏览器运行时异常。API 测试覆盖统一描述形状及跨用户 404；没有接触日常会话或发起模型请求。
- 未完成：真实 Host 版本/能力探测、Claude transcript/PTY 和 Codex 原生 `/`；WP3 Issue #4 和 Project 保持进行中。

### 2026-11-28 · WP3.4 Codex 运行状态与真实握手

- 结果：Provider 描述区分配置支持与运行状态；GET 不启动进程、不发起连接。Codex 在线版本来自当前 app-server 握手，AGY 不借用 Codex 版本。New Session 显示已观测状态和版本；未观测时显示 unverified。并发探测等待同一次握手，登录失败状态不会被关闭回调覆盖。
- 验收：隔离 Hub 连到真实 Codex `0.172.0`，验证未探测、握手在线、关闭后离线并清除版本；未使用真实账户、会话或模型。API fixture 覆盖被动查询、并发握手、登录失败和 AGY 未验证状态；Edge smoke 覆盖 1440px 与 390px。
- 未完成：AGY、Claude 独立版本探测，Codex 原生 `/`、`@` 和真实会话权限/owner。GitHub Issue #4 与 Project 继续 In Progress。

### 2026-11-28 · WP2.6 父子归档生命周期（进行中）

- 结果：fork 关系现在作为父子会话边；归档父会话会在 Hub 索引级联隐藏所有 ready 后代。后代可以独立归档；取消父级归档只撤销父级作用，不覆盖后代自己的选择。归档关系与会话状态在 SQLite 事务中更新。
- 离线语义：归档仅修改 Hub 元数据，不调用原生 CLI，Host 离线时仍同步返回有效状态。尚无真实委派任务运行时，因此不创建虚假的 pending-settle；该队列状态由 WP8 实现并验收。
- 文件：新增 `conversation_archive_links` 关系表及递归后代查询；更新会话索引/归档 API、Fork 创建时的归档继承、Console 状态回显、API 文档与集成 fixture。
- 验收/测试：`npm test`（19/19）、`npm run typecheck`、`npm run build` 通过；fixture 覆盖父归档、后代过滤、取消归档、后代独立归档保留和归档祖先下新建孙会话的继承。
- 未完成与风险：多层重复的 fork 图和跨 Provider 实际运行尚无真实 CLI 验收；完整离线委派 pending/恢复需要 WP8 的任务执行器，WP2.6 暂不标记完成。
- 下一步：补足生命周期边界测试与本地检查，然后同步 GitHub；保持 WP2 Issue Open / In Progress。

### 2026-11-28 · WP2.5 原生 fork 与上下文分支

- 结果：会话工具栏可以发起分支；同 Host Codex 走原生 `thread/fork`，其他已支持的 Codex/AGY 组合发送可审查的上下文快照。目标会话显示来源详情并可跳回来源。
- 安全边界：跨 Provider/Host 只传最近用户/助手文本，不复制工具、推理、审批、文件、媒体或工作区状态；创建前重新生成快照并校验 hash，内容变化返回冲突；fork 记录和实际传递内容按用户隔离。Claude transcript 不可读，因此保持不支持。
- 文件：新增 `server/src/conversationForks.ts`、`server/src/routes/forks.ts`、`web/src/views/ForkDialogs.tsx`；更新 SQLite fork 表、统一会话来源索引、Console 工具栏、API client、`docs/API.md` 和本计划。
- 验收/测试：合成集成 fixture 覆盖 Codex 原生 fork、跨 Host 上下文导入、AGY 来源、工具项过滤、过期预览拒绝、目标 Workspace、来源索引、详情与用户隔离。复跑 `npm run typecheck`、`npm test`（19/19）、`npm run build`、`git diff --check` 均通过；新增窄屏样式做了静态检查。本轮未对真实 CLI 做 fork/模型运行验收，也未连接现有本地服务做浏览器视觉 smoke。
- GitHub：WP2 Issue #3、Milestone M1 与 Project 卡继续 Open / In Progress；WP2.6 尚未完成，不关闭 WP2。
- 未完成与风险：本轮使用合成 app-server fixture；真实 Codex app-server 和真实 AGY Agent fork/传递尚未做模型运行验收。Claude Code 继续只读。
- 下一步：WP2.6，统一父子会话和委派任务的归档、离线 pending 与恢复状态。

### 2026-11-28 · WP2.4 统一 Provider 会话索引

- 结果：增加统一 `/api/sessions` 索引与用户隔离的会话已读/归档状态；侧栏统一混排 Codex、AGY、Claude 会话并支持活动/归档视图、搜索、Host/Provider 信息、最近活动、未读和状态标记。
- Claude 边界：本机与 SSH Host 只读扫描 JSONL 元数据；目录项、候选文件与读取尾部均设上限，不保存完整 transcript。状态为 `unknown`；创建、读取 transcript、发送、打断和终端执行均未开放，UI 与 API 均拒绝写操作。SSH 依赖远端 `python3`；真实用户数据兼容性尚未验证。
- 状态约束：归档/已读只写入 Hub 数据库，不修改原生历史；已读水位单调递增。Host 设置可清除自定义 Claude 数据目录。
- 文件：新增 `server/src/claude.ts`、`server/src/routes/conversations.ts`；更新 SQLite、路由、API 客户端、侧栏/Console/Host 设置、API 文档和合成 fixture 测试。
- 验收/测试：`npm run typecheck` 通过；`npm test` 19/19；`npm run build` 通过；`git diff --check` 通过。Edge 使用合成数据检查 1440px 桌面与 390px 手机，混合 Provider 可见、只读会话没有终端/服务控制、无水平溢出或浏览器运行时错误。
- GitHub：WP2 Issue #3、Milestone M1 与 Project 卡继续 Open / In Progress；WP2.5、WP2.6 未完成，故不关闭 WP2。
- 下一步：WP2.5，定义并实现原生 fork 与跨 Provider 上下文分支的来源链路和审计可见内容。

### 2026-11-28 · 完成 GitHub 看板初始化

- 结果：创建 `AI Agent Workspace` Project 与 `开发看板` Board 视图，关联仓库与 WP0–WP13 共 14 个 Issue；状态按本地工作流分列，WP0 已设为 Ready。
- 文件：更新 `docs/development-plan.md`、`docs/github-workflow.md`、`docs/progress.md` 中的看板入口和状态。
- 验收/测试：已验证 Board 视图按 Status 分列、仓库关联成功、14 个 Issue 均已加入并映射到各自 Milestone；状态统计为 1 Ready、13 Backlog；`project` OAuth scope 已生效。
- 未完成与风险：产品代码尚未开始；本地开发代理拓扑仍待 WP0.1/WP0.2 验证。
- 下一步：从 WP0.1 开始建立现有功能回归清单。

### 2026-11-28 · WP0.1 回归基线

- 结果：建立 Hub 回归矩阵，明确 Codex/AGY 会话、SSE、发送、排队、打断、审批、媒体及 HTTP/WS 服务映射的当前覆盖状态与手测边界。
- 文件：新增 `docs/regression-checklist.md`；将 WP0.1 标记完成。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，6/6。该套件不覆盖真实 Provider/Agent 的发送、队列、审批和代理流量，清单已明确注明。
- 未完成与风险：Vite 配置未声明 Hub 代理；需在 WP0.2 运行时验证同源 `/api`、SSE 和两类 WebSocket 路径。
- 下一步：完成 WP0.2 本地开发拓扑。

### 2026-11-28 · WP0.2 本地开发拓扑

- 结果：修复 Vite dev server 未代理 `/api` 和 `/svc` 的缺口，新增 `CODEX_HUB_DEV_TARGET` 覆盖默认 Hub 地址；两条路径都支持 WebSocket upgrade。
- 文件：更新 `web/vite.config.ts`、`docs/regression-checklist.md`、`docs/development-plan.md`。
- 验收/测试：临时 Hub + Vite 实测 HMR WebSocket、同源 health/login、SSE headers、媒体上传下载字节一致、Agent WS 认证拒绝和 `/svc` WS 路由；`npm run typecheck`、`npm test` 6/6、`npm run build` 全通过。
- 未完成与风险：真实 Agent 的服务数据帧及公网 Tunnel 行为未测；不在本轮连接真实 CLI 会话。
- 下一步：开始 WP0.3，整理并冻结兼容 Hub API、owner、错误码与 Provider capability schema。

### 2026-11-28 · WP0.3 API 与 Provider 契约

- 结果：新增共享 Provider/ownership/error vocabulary；SessionSummary 保留 `liveOwner` 并新增 `ownership`；错误响应保留 `error` 并增加稳定 `code`。用户级 JSON mutations 支持 UUID `Idempotency-Key`、同请求响应重放、冲突检测、并行处理中提示及进程中断后的 unknown 结果保护。
- 安全边界：Agent token、service token 和任意命令输出不进入持久化操作缓存；multipart 请求绕过 JSON 幂等层；请求指纹使用服务端密钥。失败结果未知时返回 operation ID，不自动重放写操作。
- 文件：更新 `docs/API.md`、`docs/development-plan.md`、`docs/regression-checklist.md`；新增 `server/src/contracts.ts`、`apiErrors.ts`、`idempotency.ts`，调整 DB/API/session contracts 和 API client。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，9/9。测试覆盖 malformed JSON/未知路由错误码、UUID 校验、重放、同进程并发 202、key 重用冲突、按用户隔离、未决操作 unknown 和凭据/multipart 排除。
- 未完成与风险：能力 descriptors 已形成共享类型，但运行时发现及 Provider-specific 能力仍留给 WP3；native-external/linked-readonly 目前尚无真实执行来源。
- 下一步：开始 WP0.4，定义 Project、Workspace、Conversation、ConversationFork 的稳定 ID 与关联规则。

### 2026-11-28 · WP0.4 稳定实体身份

- 结果：冻结逻辑 Project、Workspace、Conversation 和 ConversationFork 的 ID 与关系规则。Project/Workspace/Fork 使用创建时生成并持久化的 UUID；Conversation 使用 Provider、Provider 实例、Host 与原生 ID 组成的版本化 tuple key。Workspace 的 cwd 是 Host 侧定位键，branch 为可变属性，Worktree 是独立 Workspace。
- 兼容边界：新增 `nativeProjectId`；现有 `projectId` 保持为 Provider-native project ID 的兼容别名，不混作逻辑 Project ID。会话逻辑项目通过 Workspace 关联；WP0.4 不提前创建数据库或伪造历史归属。
- 文件：新增 `docs/adr/0002-stable-entity-identities.md`；更新共享 contracts、Codex/AGY SessionSummary 映射、UI 项目分组、`docs/API.md`、产品设计、开发计划与回归清单。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，10/10。测试覆盖 Conversation key 的 tuple 区分、默认 Provider 实例规范化，以及 `nativeProjectId` 优先级和兼容别名。
- 未完成与风险：Project/Workspace/Fork 尚未持久化，旧会话到逻辑 Project 的匹配规则将在 WP2 实现。
- 下一步：完成 WP0.5 资源基线。

### 2026-11-28 · WP0.5 资源基线

- 结果：新增可重复的 Windows 进程树测量脚本；在隔离 Hub 数据、随机凭据、临时 CODEX_HOME 和合成 app-server 下测量 Hub 空闲、单会话 UI、三个在线 Agent connector。
- 文件：新增 `scripts/measure-resource-baseline.mjs`、`scripts/fixtures/resource-baseline-app-server.mjs`、`docs/resource-baseline.md`；增加 `npm run baseline:resources`；更新设计与开发计划。
- Git：实现与基线报告提交 `2696c28`。
- 实测：Hub 空闲 1 个产品进程，55.8 MiB Working Set / 30.0 MiB Private Bytes；单会话 + 1 connector 汇总 11 个进程，690.1 / 383.4 MiB；单会话 + 3 connectors 汇总 14 个进程，905.8 / 494.5 MiB。均为 8 次、1 秒间隔采样的中位数/众数。
- 限制：Edge headless 约占 252–261 MiB 私有字节；当前不是 Tauri 壳。Agent 没有真实模型推理，未启用两个服务预览，所以 300/600 MiB 目标尚未完成校准。
- 验收/测试：复跑 `npm run baseline:resources`，生产构建和三状态采样通过，临时进程与测试数据已清理；`npm run typecheck` 通过，`npm test` 通过（10/10）。
- 下一步：开始 WP1.2；设计和开发计划已列出 `HubClient` / `DesktopBridge` 的职责边界。

### 2026-11-28 · WP1.1 Windows Tauri 开发壳

- 结果：新增 Tauri 2 Rust 工程与 Windows 桌面配置；共享 `web/` 页面由 Vite 提供，`tauri dev` 的 `beforeDevCommand` 同时启动 Hub 与 Vite。日常 UI 修改不需要重建安装包。
- 文件：新增 `src-tauri/`；安装 `@tauri-apps/cli` 并增加 `tauri:dev` / `tauri:build` 命令；更新 README 与开发计划。
- 本机工具链：Rust `1.100.1` MSVC、Visual Studio Build Tools 2022、Windows SDK `10.0.26100.0`、WebView2 `158.0.4370.45`；这些是开发机依赖，不纳入仓库。
- 验收/测试：`npx tauri info` 识别全部 Windows 依赖；首次 `npm run tauri:dev` 完成原生编译并启动 App。进程窗口标题/句柄/响应状态正常，挂载 1 个 WebView2 子进程；Hub health 与 Vite 页面均返回 HTTP 200。`npm run typecheck` 通过，`npm test` 10/10 通过。
- 限制：Windows 自动屏幕读取权限被拒绝，本轮未能获取桌面截图；已完成进程与本机联通性 smoke test，视觉回归仍可在后续 Tauri dev 验收中补做。
- 下一步：实现 WP1.2 的共享 `HubClient` 与 `DesktopBridge` 边界。

### 2026-11-28 · WP1.2 HubClient 与 DesktopBridge 边界

- 结果：新增可配置 `HubClient`，统一 API、SSE、媒体 URL 和上传请求的 Gateway 地址/凭据策略；新增可配置 `DesktopBridge`，把浏览器存储、剪贴板和外链打开收敛到共享 React UI 的系统能力边界。
- 文件：更新 `web/src/lib/api.ts`、`sse.ts`、`desktop.ts`、偏好存储与相关 UI 组件；新增 `server/test/services.test.ts` 并接入测试命令；更新开发计划。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，14/14；`npm run build` 的 Web 与 Node Server 构建通过；`git diff --check` 无空白错误。搜索确认 UI 中 localStorage、clipboard、window.open 直接调用仅保留在浏览器桥接实现内。
- GitHub：WP1 Issue #2 已勾选 WP1.2；Project 卡片继续保持 In Progress，因为 WP1.3–WP1.5 尚未完成。
- 未完成与风险：Tauri 专用剪贴板/外链/存储适配器在本包只提供可注入接口，计划在真实原生能力或隔离需求出现时实现；本轮未构建安装包，也未做视觉截图验收。
- 下一步：WP1.3 App 管理 Gateway/Node sidecar 生命周期。

### 2026-11-28 · WP1.3 Gateway / Node sidecar 生命周期

- 结果：Tauri App 现在负责本机 Gateway 的启动、健康探测、重启、崩溃状态和显式退出回收；Gateway 默认仅监听 `127.0.0.1:8060`。主窗口关闭只隐藏，托盘 `Quit` 才停止 App 管理的进程。
- 文件：新增 `src-tauri/src/gateway.rs` 的可并发状态管理；补充 Tauri 命令和托盘菜单；新增 `scripts/prepare-tauri-gateway.mjs`；更新 `server/src/index.ts` 的 stdin/信号关闭、WebSocket 清理和健康标识；首次管理员初始化改为 SQLite 原子事务。
- 打包：发布包内置 Node runtime、server dist、web dist 和生产依赖；Tauri 资源目录使用普通 Win32 路径，避免 Node 24 解析 `\\?\` extended path 失败。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，14/14；`npm run build` 通过；`cargo check` 通过；`npm run tauri:dev` 实测 WebView、Vite、Gateway health 200；`npm run tauri:build` 生成 MSI 39.30 MiB、NSIS 25.55 MiB；release exe 实测内置 Gateway health 200。
- 未完成与风险：本轮未做干净环境安装/卸载/升级验收；强制终止 App 时无法 graceful shutdown；单实例和窗口状态持久化留给 WP1.4。
- 下一步：开始 WP1.4，补单实例、托盘恢复和窗口状态；随后进入 WP1.5 安装包验收。

### 2026-11-28 · WP1.4 单实例、托盘与窗口恢复

- 结果：Tauri App 注册单实例插件；重复启动只唤醒已有窗口。托盘左键和菜单可恢复主窗口，关闭窗口继续隐藏到托盘；窗口状态插件负责位置、大小和最大化状态持久化。
- 文件：更新 `src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`、`src-tauri/src/lib.rs`、`src-tauri/capabilities/default.json`；新增窗口状态 capability；同步开发计划。
- 验收/测试：`cargo check`、`npm run typecheck`、`npm test`（14/14）通过；Tauri dev 重复启动实测 App 进程数 1、Gateway listener 数 1。强制 `Ctrl+C` 不作为 graceful shutdown 验收依据，正常托盘 `Quit` 路径留在 WP1.5/安装验收中复核。
- 未完成与风险：尚未在干净 Windows 环境完成 MSI/NSIS 安装、卸载和升级；全局快捷键后置。
- 下一步：WP1.5 干净环境安装/卸载/升级 smoke test。

### 2026-11-28 · WP1.5 Windows 安装、卸载与升级 smoke test

- 结果：版本提升至 `0.1.1`；MSI 与 NSIS 均完成 `0.1.0` 首装、启动健康检查、`0.1.0 → 0.1.1` 覆盖升级及卸载。升级后 Gateway health 报告 `0.1.1`，Hub 数据库保留；卸载清理程序安装目录且不删除用户数据。
- 文件：更新 `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/tauri.conf.json` 和 Gateway health 版本；记录验收计划。
- 验收/测试：`npm run typecheck`、`npm test`（14/14）、`cargo check`、`npm run tauri:build` 通过；MSI/NSIS 两套均验证首装、升级、健康检查和卸载。NSIS 单实例重复启动实测进程数保持 1。
- 限制：测试在本机隔离安装目录执行，未使用独立 Windows VM 或全新 OS 用户配置；程序数据目录保留验证了卸载不误删 Hub 数据。
- GitHub：WP1 Issue #2 更新为完成并关闭；M1 尚未结束，WP2 Issue #3 转为 In Progress。
- 下一步：开始 WP2.1 项目优先导航。

### 2026-11-28 · WP2.1 项目优先导航

- 结果：左侧会话导航改为项目组优先；项目下展示会话，保留 Host/Provider 筛选与标识、状态点、未读标记、搜索、折叠和渐进显示。
- 归组规则：优先使用 Provider 原生项目 ID；否则按最长且有目录边界的 Workspace 根路径匹配。分组键包含 Host ID，不会把跨机器的同名项目错误合并；AGY 也使用相同导航层级。
- 文件：新增 `web/src/lib/projectGroups.ts` 与 `server/test/project-groups.test.ts`；更新 `web/src/components/Rail.tsx`、`web/src/styles/components.css`、`package.json` 和本文件。
- 验收/测试：`npm run typecheck`、`npm test`（17/17）、`npm run build`、`git diff --check` 通过；Edge 桌面 Codex/AGY 会话选择和 390px 移动 AGY 抽屉选择通过，无浏览器运行时错误或横向溢出。
- Git：实现与验收文档已提交并推送至 `main`，提交 `7403014`。
- 限制：当前只做 Host 范围内的导航分组，不创建或持久化跨 Host 逻辑 Project/Workspace 关系；交由 WP2.2 实现。
- GitHub：WP2 Issue #3 保持 Open / In Progress；WP2.1 子任务标记完成，整个 WP2 尚未关闭。
- 下一步：WP2.2 逻辑 Project 与多个 Host Workspace 的稳定关联。

### 2026-11-28 · WP2.2 逻辑项目与多 Host Workspace

- 结果：建立用户隔离的 Project/Workspace 持久化与 API；同一逻辑项目可以明确关联多台 Host 上的路径、branch、checkout 和 Worktree。侧栏只按显式 Workspace 映射跨 Host 合组，并正确保留跨 Host 重复原生会话 ID。
- 文件：新增 `server/src/routes/projects.ts`、`web/src/views/ProjectWorkspaceSettings.tsx`；扩展 SQLite、API client、Settings、Rail 和项目分组逻辑；增加 API 与分组集成测试。
- 关系约束：Host + 路径唯一；Workspace 只能关联当前用户的 Host/Project；Worktree 父节点限定在同 Host，禁止父子循环；删除 Project 后 Workspace 留存并解绑。
- 验收/测试：`npm run typecheck`、`npm test`（18/18）、`npm run build`、`git diff --check` 通过。API 测试覆盖跨 Host 映射、错误路径/重复路径、Worktree、权限隔离、解绑留存；分组测试覆盖同原生 ID 跨 Host 的同项目呈现。Edge 隔离 Hub 浏览器验证 1440px 桌面和 390px 手机 Settings，分别 440px/390px 抽屉，无水平溢出或运行时错误。
- GitHub：WP2 Issue #3 保持 Open / In Progress；WP2.2 完成后 WP2 整体仍有 WP2.3–WP2.6，Project 卡继续保持 In Progress。
- 未完成与风险：服务端仅验证绝对路径格式，不连接远程 Host 验证目录或分支实际存在；后续由 Host/Provider 能力层补充探测。
- 下一步：进入 WP2.3，为新会话显式选择 Provider、Host、Workspace、模型与权限模式。

### 2026-11-28 · WP2.3 新建会话选择流程

- 结果：新建会话时可选择 Provider、Host、已登记 Workspace、模型和权限模式；创建成功后自动切换到新会话。Codex 使用 app-server 原生启动与沙盒/审批参数；AGY 使用现有 Agent 原生启动路径并显示 Provider-managed 模型/权限。
- Provider 边界：Claude Code 新建暂不可用，UI 明确禁用且 API 返回冲突；不把未接入的 CLI 宣称为支持。Claude 只读发现和 PTY 控制留给 WP3。
- 文件：新增 `web/src/views/NewSessionDialog.tsx`；更新会话 API、Rail/Console UI、样式、AGY 启动失败处理和 API 集成测试；同步开发计划。
- 验收/测试：`npm run typecheck` 通过；`npm test` 通过，18/18；`npm run build` 通过；`git diff --check` 通过。API 集成测试覆盖 Codex 权限参数及 Host/Workspace/Provider 校验；浏览器 smoke 覆盖创建请求和 390px AGY 弹窗，无水平溢出或运行时错误。
- GitHub：WP2 Issue #3 的 WP2.3 子项已完成并记录验收；Issue 与 Project 卡继续保持 Open / In Progress，因为 WP2.4–WP2.6 尚未完成。
- 未完成与风险：本轮没有真实 Codex/AGY 模型推理验收；Claude Code 会话创建仍不可用，Provider 级会话索引、搜索与归档归入 WP2.4/WP3。
- 下一步：开始 WP2.4，统一 Provider 会话索引、搜索、活动、状态与归档。
