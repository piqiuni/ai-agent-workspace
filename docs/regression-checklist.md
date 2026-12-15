# Hub 现有功能回归清单

- 更新时间：2026-12-01
- 基线提交：`3fe99c3`（建立清单前）
- 范围：WP0.1；本清单区分代码检查、自动测试和需要真实 Provider/Agent 的运行验收，不以路由存在代替功能通过。

## 本地自动检查

在仓库根目录执行：

```powershell
npm run typecheck
npm test
npm run smoke:ssh-observer
npm run smoke:local-observer -- <isolated-codex.exe>
npm run smoke:local-turn-observer -- <isolated-codex.exe>
```

| 检查 | 结果 | 覆盖范围 |
| --- | --- | --- |
| `npm run typecheck` | 通过 | Hub 与 Web TypeScript 类型检查 |
| `npm test` | 通过，349/349 | 包含上述回归，以及 Observer v2 descriptor、HostConnection epoch cursor、200 条有界缓冲、Last-Event-ID 重放/历史缺口 reset、HostConnection 替换 reset 与客户端 cursor/reset 校验 |
| `npm run smoke:host-dialog` | 通过 | Playwright + 隔离 Hub + 禁用 SSH Host fixture：HostDialog 创建/编辑 `sshKnownHostsPath`/`codexSshTransport` 回写、默认 `proxy`、切换到非 SSH 后不提交这两项、390px 无横向溢出 |
| `npm run smoke:device-pairing` | 通过 | Playwright + 隔离 Hub：Settings 显示 blocked → 创建 201 pending → 短码/过期 → 重复创建 409 → 清 Cookie 后 401；1440px/390px 无横向溢出 |
| `npm run smoke:providers` | 通过 | Playwright + 隔离 Hub + Codex/AGY fixture：Provider 能力筛选、原生 `/` 拦截、`@file` 选择；1440px/390px 输入草稿后刷新并重新选择会话，确认本地草稿恢复；无横向溢出 |
| `npm run smoke:approval-inbox` | 通过 | Playwright + 隔离 Hub：审批与委派结果收件箱、Host failures and recovery 与 Session failures 区域、刷新失败清空、会话/Review 跳转、1440px/390px 无横向溢出 |
| `npm run smoke:ssh-observer` | 默认拒绝 | 未设置 `CODEX_SSH_TIER2_OBSERVER_ALLOW=1` 时零网络；显式开启后才进入 Tier-2 隔离 SSH preflight，当前只检查路径/分支/CLI 版本并固定报告 `protocol=unavailable` |
| `npm run smoke:local-observer -- <isolated-codex.exe>` | 通过 | 临时 `CODEX_HOME` 下真实启动 Codex app-server，仅执行 `initialize`、`initialized`、`thread/list`；清除真实凭据/代理，不发模型请求，不调用 `thread/start`/`turn/start`；本机 Codex `0.172.0` Windows 二进制已通过 |
| `npm run smoke:local-turn-observer -- <isolated-codex.exe>` | 通过 | 真实 app-server + loopback synthetic Responses SSE；仅测试 harness 调用 `thread/start`/`turn/start` 生成事件，生产 observer parser 验证 turn/item 通知、bounded projection 和路径脱敏；不调用外部模型、shell、审批或真实会话 |
| Codex Activity observer panel | `npm run smoke:observer-ui` 通过 | Edge 1440px/390px 验证真实 Hub 的只读活动显示与零 POST/PUT/PATCH/DELETE；可控 SSE 序列覆盖活动流结束后 `Last-Event-ID` 重连、buffer-overrun reset、旧活动清空和 history-gap 提示；未知 descriptor/非-Codex 隐藏仍由组件/单测覆盖 |

API smoke test 使用临时数据库、回环本地 Host 和独立测试用户；不调用真实模型，不访问生产数据。每次更新基线时应重新执行并记录提交号和结果。

`server/test/api.test.ts` 固定监听 `127.0.0.1:8899`。同一工作区并行跑两套 `npm test` 会抢占该端口，`/api/auth/setup-status` 可能读到另一实例并误报 `required: false`；全量测试请串行执行，孤立失败先单独重跑该文件确认。

## 本地浏览器开发拓扑

`npm run dev` 并行启动 Hub 与 Vite：

| 进程 | 默认地址 | 用途 |
| --- | --- | --- |
| Express Hub | `http://127.0.0.1:8060` | API、SSE、Agent 与服务映射 |
| Vite | `http://localhost:5173` | React 开发页面与 HMR |

Vite 将 `/api` 和 `/svc` 转发到 Hub，并为两条路径启用 WebSocket upgrade。默认目标是 `http://127.0.0.1:8060`；需要自定义时，在启动 Vite 前设置 `CODEX_HUB_DEV_TARGET`。UI 使用相对路径 `/api`，因此浏览器 API、SSE、媒体与 Agent/service WebSocket 都从 Vite 同源入口进入。

2026-11-28 运行验证：

| 探测 | 结果 |
| --- | --- |
| Vite `/` 返回带 `/@vite/client` 的页面 | 通过 |
| Vite HMR WebSocket 收到 `{"type":"connected"}` | 通过 |
| Vite `/api/health` 返回 Hub JSON，而非 Vite HTML | 通过 |
| 通过 Vite 登录并请求 `/api/me` | 通过 |
| 通过 Vite 建立 SSE 响应，Content-Type 为 `text/event-stream` | 通过 |
| 通过 Vite 上传并下载媒体，字节一致 | 通过 |
| `/api/agent/ws` 无效 token 经 Vite 转发后以 4401 关闭 | 通过 |
| `/svc/...` WebSocket 携带 Hub Cookie 后由 Hub 返回 404 `service not found` | 通过；确认 upgrade 到达 Hub，不代表真实 Agent 服务帧已验证 |

运行时检查使用临时 Hub 数据目录、临时测试账户和不可达的本机 `ws` Host；未连接真实 CLI 会话。真实 Agent 到远程服务的数据帧、Vite HMR 与 `/svc` 在公网 Tunnel 下的行为仍需分别验证。

## 能力回归矩阵

| 能力 | 当前实现入口 | 自动化覆盖 | 真实运行验收 / 当前缺口 |
| --- | --- | --- | --- |
| 稳定 API 错误 | `/api/*` JSON errors | 已覆盖：匿名 401、无效凭据、malformed JSON、未知 API path 的 code | Provider-specific upstream failures 仍需 fixture 覆盖 |
| Ownership / Provider vocabulary | `contracts.ts`、SessionSummary | 已覆盖：稳定枚举、未知 owner 默认值 | `native-external` 与 `linked-readonly` 需要真实多端场景产生 |
| WP0.4 entity identities | `contracts.ts`、SessionSummary | 已覆盖：Conversation tuple key 包含 Provider/实例/Host/native ID；默认实例规范化；旧 `projectId` alias 保持 Provider-native 语义 | Project/Workspace/Fork 尚无持久化，归类与迁移由 WP2 实现并测试 |
| JSON 写操作幂等 | `Idempotency-Key` middleware、`operations` 表 | 已覆盖：UUID 校验、同请求重放、同进程并发 202、不同请求冲突、用户隔离、未决结果不重放 | 多进程并发不属于当前单 Hub 部署模型；真实断连恢复仍需进程级测试 |
| Codex app-server protocol observer | `server/src/codexProtocolObserver.ts`、`server/src/rpc/host-connection.ts`、`server/src/routes/hosts.ts`、`web/src/components/CodexObserverPanel.tsx`、`server/test/codex-protocol-observer.test.ts`、`server/test/host-connection-observer.test.ts`、`server/test/host-connection-native.test.ts`、`server/test/api.test.ts`、`web/test/codex-observer.test.ts`、`scripts/smoke-codex-local-observer.mjs`、`scripts/smoke-codex-local-turn-observer.mjs` | 已覆盖：版本化 read-only descriptor；明确的 turn/item notification 白名单；thread/turn/item 身份与状态校验；绝对路径/错误脱敏；unknown method、unknown status、缺失字段和原始 transcript 不保留；HostConnection 独立观察订阅、unsubscribe、raw subscribe 兼容、listener 隔离和断线重连后的连接代次边界；Host-level SSE v2 descriptor、最多 200 条的脱敏内存 replay、`Last-Event-ID` cursor、threadId 过滤、started/failed 事件、失败脱敏、raw 字段不泄露、连接关闭清理、非法/future/overrun/replaced cursor reset 和 404/409/400/502 边界；测试专用 server-push fixture 固定验证四类通知顺序、ID 关联和 raw/observed 分层；真实本机 Codex `0.172.0` app-server 的 initialize/thread/list 以及 loopback synthetic model 驱动的 turn/item observer smoke；Codex-only UI 活动带的 descriptor/event fail-closed、有界本地投影、历史缺口提示和 Edge 1440px/390px smoke | 尚未接入真实外部模型、真实 SSH Host event stream；Provider 版本漂移及跨 Gateway 重启恢复仍需验收；observer 仍无写权限，不能代替 transcript SSE 或 runtime success |
| 委派运行时合同 | `delegationRuntime.ts`、`delegation_runtime_runs`、`delegation-runtime.test.ts`、`codexNativeAdapter.ts`、`codex-native-adapter.test.ts`、`hostExecutor.ts`、`host-executor.test.ts`、`host-connection-native.test.ts`、`fake_codex_app_server.py`、`structured_host_executor_fixture.py`、`structured-host-executor-wsl.test.mjs`、`api.test.ts`、`DelegationReviewDialog.tsx` | 已覆盖：ProviderAdapter descriptor/start/events/cancel/collect 类型与 fail-closed；HostExecutor v1 拒绝 `command`/`cwd`/`env`、绝对 root 与未知 profile；终端不可变、CAS revision、accepted-and-disconnected、取消竞态与结果收集失败进入 `outcome_unknown`、同 delegation 无 replay、重启回收；WP8.3a 覆盖取消竞态、结果脱敏与序列化边界、跨用户访问校验；Codex adapter 固定 native structured 方法、输入边界、taskPrompt 透传、事件/结果 schema、unsupported/unknown cancel；HostExecutor 在 resolver/runtime/transport 前执行 ownership/user/root/worktree/provider fail-closed，并通过真实 WebSocket HostConnection 覆盖 initialize、native start/events/collect/cancel、method-missing 和 transport disconnect；HTTP fixture 覆盖显式 Codex WS Host 的 dispatch confirmation、runtime start、events/collect、状态查询、latest summary、无 runtime 的 null 语义和终态 cancel 拒绝；WSL Tier-1 通过隔离 JSON-lines 进程再次验证成功、取消、伪造进程字段拒绝和断线 unknown；Review UI 仅展示 runtime summary，不新增执行权限 | 仍无真实 Provider 事件流、ACP、UI 执行入口或 acceptance runner；WebSocket fixture 只提供确定性 native protocol，不执行模型或 shell |
| 敏感响应与非 JSON | Agent/service 创建、命令执行、媒体上传 | 已覆盖：token-bearing 创建、exec 和媒体请求不进入操作缓存；multipart 绕过 JSON 重放 | 未来新增敏感响应路由时须显式加入排除规则 |
| 登录与用户隔离 | `/api/auth/*`、Host 归属检查 | 已覆盖：匿名/错误登录、用户隔离、篡改 Cookie | 增加多用户下 Agent Host/服务访问隔离验证 |
| 设备配对前置 | `/api/auth/device-pairing`、SettingsDrawer | 已覆盖：匿名 GET 401、创建 201、pending 短码/过期、重复创建 409、Settings 原始状态/无授权文案、409/401 可见错误与 1440px/390px 布局 | 尚未消费短码、建立远程登录/会话或授予 Host 权限；无离线恢复 |
| Composer 本地草稿 | `web/src/lib/composerDraft.ts`、Composer | 已覆盖：Host/会话隔离、空白删除、损坏 payload 忽略、32,000 字符上限、存储异常不阻塞；真实 Edge 在 1440px/390px 刷新后重新选择会话恢复草稿 | 草稿只存本设备文本，不含附件/引用；不跨设备同步；恢复不代表消息已发送或排队 |
| Host 列表与探测 | `/api/hosts`、`POST /:id/probe`、`POST /:id/providers/:provider/probe` | 已覆盖：创建、列表、回环 Host probe；Provider found/missing/timeout/unsupported、60 秒缓存、禁用 Host 和幂等排除 | 真实远端 Provider CLI 版本探测、Agent/WS Provider 证据仍未覆盖 |
| Disabled Host P0 守卫 | `hub.connectionFor`、`HostConnection`、`runRemote*`、Agent/AGY/Claude 适配器、sessions/media/services/terminal | 已覆盖：禁用 ssh/local Host 的零 spawn/fetch/transport；hub 不缓存连接；sessions/media/services/terminal 返回 409 conflict/disabled 且 initialize/client 计数不增长 | 禁用后对已持有旧 `HostConnection` 的强制拆除未独立验证；真实 SSH 断连清理留待 Tier-2 |
| Host 配置完整性 | `POST/PATCH /api/hosts`、`HostDialog` | 已覆盖：可选 `sshPort`/`sshKeyPath`/`sshKnownHostsPath`/`codexSshTransport` 以 `null` 或空白显式清除、非 SSH Host 忽略且不回显 SSH 字段、缺少 `codexSshTransport` 的旧 SSH 行保存或切换 transport 仍保留 verified mapping 与 media ref、`sshTarget` 变更才撤销；390px 对话框无横向溢出 | 真实 SSH 主机写入与并发 PATCH 仍未验收 |
| Host 认证失败分类 | `StdioTransport`、`WebSocketTransport`、`classifyProbeFailure` | 已覆盖：SSH proxy 稳定 OpenSSH 认证文本映射为固定 `ssh authentication failed`，原始 stderr 只留在 16 KiB 内存尾部且不出 API；WS HTTP 401 映射为固定 `websocket authentication failed`；403/500/网络失败保持 unreachable；API fixture 断言 401 Host 状态与脱敏错误 | managed-websocket SSH 启动未捕获 stderr，仍保守 unreachable；真实 SSH 认证失败与 remote tunnel 未验收 |
| Agent Host 遥测 | `GET /api/hosts/:id/telemetry`、Agent `exec`/`execResult` | 已覆盖：隔离 Agent fixture 通过 outbound 帧执行只读脚本，返回 fresh CPU/内存/磁盘、采样时间和空错误；WS 继续 unsupported；15 秒缓存与 stale/offline 逻辑未改 | POSIX 非 Linux Agent unsupported；Windows Agent exec 未验收，可能 offline；未接真实开发机 Agent，未验收 exec 超时/断线中途 |
| Agent Host 推荐 | `rankHostRecommendations`、`GET /api/hosts/recommendation`、New Session Host 选择 | 已覆盖：enabled Agent 与 local/SSH 按同一 fresh headroom 排序；API fixture 断言 Agent 进入 recommendations 且未列为 unsupported；WS unsupported、stale/offline/error 排除原因不变；前端仍为人工确认 | 仅资源 headroom，不代表 Provider/模型可用；Windows Agent 遥测未验收，可能 offline 排除 |
| Session/turn 失败历史 | `turn/completed`、`turn_failures`、`GET /api/sessions/failures`、Approval inbox | 已覆盖：仅显式 `turn.status=failed` 写入；completed/interrupted/缺失字段拒绝；路径脱敏、500 字符上限、同 Host/thread/turn 去重、每 Host 200 条、用户/Host 过滤、未知 Host 404；重复通知只保留一条且只读端点不调用 Provider | 外部 desktop 会话若未向 Hub transport 发出 `turn/completed` 仍不可见；未接真实 SSH/远端故障验收 |
| Tier-2 SSH 集成安全骨架 | `scripts/smoke-codex-ssh-tier2.mjs`、`scripts/smoke-codex-cli-observer.mjs`、`scripts/tier2-preflight.mjs`、`scripts/tier2-ssh-config.mjs`、`scripts/tier2-profiles/` | 已覆盖：默认 dry-run 零网络；缺失/不安全配置退出 1；专用非 root 账号、root 内 key/known_hosts、远端唯一根、隔离 `CODEX_HOME`/workspace、受保护 branch、合成模型 endpoint、严格 SSH 参数与只读 preflight 脚本；named profile、显式环境覆盖、未知/重复/门控键拒绝、缺失 profile、`{runId}` 显式展开、known_hosts 目标条目和单次 runner 编排；observer preflight 只读检查隔离路径、分支和 CLI 版本，并明确 `protocol=unavailable` | 未连接真实主机；未启动真实 app-server；Gateway Host/会话/审批生命周期和断连清理仍未实现 |
| Host 路径语义与 Workspace 引用 | `contracts.ts`、`server/src/hostPath.ts` | 已覆盖：POSIX / win32 drive / UNC 词法归一化；显式 Host 语义；`unknown` 拒绝绝对路径；bare path、NUL、`..`、绝对路径混入、错误平台、设备路径、跨 Workspace 和大小写边界拒绝 | 尚无 Host adapter 上报并持久化语义、verified `PathMapping`、HTTP 路由或真实远端路径存在性校验 |
| Codex 会话列表 | `GET /api/hosts/:id/sessions` | 部分覆盖：API smoke test 检查响应形状 | 测试允许空列表；需加入可控 app-server fixture 验证游标、搜索和状态 |
| Codex 会话读取 | `GET /api/hosts/:id/sessions/:sid` | 条件覆盖：只有本机返回至少一条会话时读取 detail | 空环境时跳过；需要确定性 transcript fixture |
| AGY 会话列表与读取 | `/agy/conversations*` | 只覆盖不支持 AGY 的 Host 返回 404 及未认证返回 401 | 需带 `agy` capability 的 Agent fixture 验证列表、详情、归档/过滤和错误 |
| Codex SSE | `GET .../sessions/:sid/stream` | 条件覆盖：存在会话时检查首个 `snapshot` | 需覆盖 `item`、`turn`、`request`、断线重连 `Last-Event-ID` 和事件上限 |
| AGY SSE | `GET .../agy/conversations/:cid/stream` | 未覆盖 | 需验证 `meta`、`snapshot`、增量 `item`、`turn`、关闭清理 |
| Codex 发送与权限模式 | `POST .../sessions/:sid/messages` | 未覆盖 | 用可控 app-server 验证 start、steer、文本/图片附件及 readonly/workspace/full 参数 |
| Codex 排队 | `thread/queue/add`、Agent/CLI queue fallback | 未覆盖 | 需分别验证 Hub-owned、外部 writer、Agent Host 的入队与失败回执 |
| Codex 打断 | `POST .../sessions/:sid/interrupt` | 未覆盖 | 验证活动 turn ID、无活动 turn 的 409、owner 冲突恢复和成功回执 |
| Codex 审批 | `GET /:id/requests`、会话级 approval POST | 未覆盖 | 需产生真实待处理 request，验证允许/拒绝、重复决策和跨会话隔离 |
| AGY 发送与打断 | AGY messages/interrupt routes | 未覆盖 | 需带 AGY 的 Agent；验证运行中重复发送 409、流结束和中断 |
| 媒体上传与读取 | `POST/GET /api/hosts/:id/media` | 已覆盖：上传 1x1 PNG，下载字节一致 | 尚未覆盖媒体 Range、尺寸上限、SSH/Agent 远端读取及跨用户访问 |
| 服务映射管理 | `/api/hosts/:id/services` | 已覆盖：创建、列表、删除；WSL SSH Edge smoke 创建真实 SSH service mapping | 仍需补充多用户授权、重复端口幂等和真实 Host 管理 UI 入口 |
| HTTP 服务代理 | `/svc/:sid/*` | 已覆盖：WSL SSH Host 通过受限 stdio app-server fixture 返回 loopback HMR 页面；既有 local/Agent fixture 继续回归 | 受限 fixture 不代表真实 Codex app-server；仍需覆盖路径、查询、请求体、响应头、重定向、Referer 和未授权矩阵 |
| WebSocket 服务映射 | `/svc/:sid/*` upgrade、SSH `ssh -N -L`、Agent `svcws` | 条件覆盖：proxy 与 managed-websocket 两条 WSL Tier-1 smoke 均由真实 Edge 验证 SSH `/svc/<id>/hmr`、`vite-hmr`、HMR 更新、浏览器关闭释放和远端停止断连；单测覆盖 1011 forward-exit | 仍需真实 Tier-2 Host、双向二进制/队列上限/未授权矩阵和 UI capability gate；SSH UI 继续只承诺 HTTP |

自动覆盖以 `server/test/*.test.ts`、`web/test/*.test.ts` 和纳入 `npm test` 的 fixture/config tests 为准。当前 `npm test` 349/349 通过证明的是上述自动断言通过（包括 WP8.3a 的取消竞态、结果脱敏/序列化、跨用户校验、Codex native structured adapter 合同、HostExecutor fail-closed seam、DB resolver ownership/root/worktree 复核、WSL Tier-1 structured transport fixture、deterministic observer event-stream fixture、Codex observer v2 bounded replay/reset、前端 descriptor/cursor/reset 校验与历史缺口状态、SSH observer preflight contract、HTTP runtime latest summary null/record 语义），不代表上表“未覆盖”路径已经验收。Runtime HTTP 入口的真实 Provider native event stream 仍未接入。

## 真实 Provider 验收约束

- 在独立测试项目和明确选定的 Host/会话中执行；不向用户工作会话发送探测消息。
- Codex 与 AGY 分别记录 Provider、Host、原生会话 ID、owner、测试步骤和结果；认证信息与消息正文不得写入本文件。
- 待处理审批、排队、打断等有副作用的用例必须由专用测试任务触发，确认结果后再清理测试会话。
- Claude Code 在其 PTY adapter 尚未实现前不属于本工作包的可运行验收对象。

## 项目管理跨版本验收

#249–#273 的集成场景、测量口径、原始报告位置和未测项统一记录于
[`acceptance-project-management.md`](acceptance-project-management.md)。
集成自动测试 1777/1777 通过，失败和跳过均为零；原生与外部环境未测项
继续由 #29 跟踪。本节不将历史测试数量或初步基准视为真机通过。

- 软件与科研项目使用临时 Markdown 副本，核对初始化、任务、Run、成果来源、
  人工审查、复盘草稿及插件撤销/卸载后的核心可用性。
- 对比旧项目只读打开、显式迁移和源文件回退前后的字节与规范引用；
  源文件回退不能证明旧版程序或数据库降级兼容。
- 使用真实构建的 UI/Gateway 测量 100 项目、10,000 任务；分别记录冷导航、
  增量刷新、项目切换、进程树内存及源文件摘要。
- 使用合成协议验证 100,000 条历史消息、10 个并发请求、20 个声明式插件、
  多连接断开与未知写入不重放；不据此声称真实 CLI 或远程主机通过。
- 每项证据绑定源码提交、脚本和构建摘要、环境、样本及观察时长。
  保留失败记录，原生快捷窗、安装/卸载、真实手机、TLS 和 Provider 未测项独立列出。

## 后续补测顺序

1. WP1.5：在真实 Tauri/WebView2 桌面壳中重跑空闲和单会话资源测量；方法与当前对照值见 `docs/resource-baseline.md`。
2. 为 Codex app-server 构建可控 fixture，优先补发送、排队、打断、审批和事件恢复契约测试。
3. 接入 Agent/AGY fixture 后，补齐 AGY 列表、详情、SSE、发送和中断测试。
4. 以 loopback HTTP/WS fixture 验证服务映射，不依赖外网开发服务器；Windows + WSL Tier-1 可运行 `npm run smoke:service-ssh-hmr`。
