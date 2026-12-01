# ADR 0014: Codex SSH PTY 拓扑与失败关闭边界

- Status: Accepted
- Date: 2026-12-02
- Work package: WP3.1

## Context

SSH Host 的默认结构化传输仍是 `codex app-server proxy`。显式配置
`codexSshTransport: "managed-websocket"` 时，Gateway 在远端启动只绑定 loopback 的
Codex app-server，再通过专用 SSH local forward 访问它；这条 WebSocket 是
thread/queue/approval 等结构化操作的唯一 Host transport。ADR 0006 已拒绝用第二个
`ssh -tt codex resume` 进程冒充共享会话。

原生 TUI 仍有独立价值：它保留 Provider 自己的 `/` 补全、审批提示、编辑器和终端
交互。真正的问题不是能否启动一个远端 CLI，而是该 TUI 是否附着 Gateway observer
正在观察的同一 app-server，凭据是否会暴露到远端命令行或文件，以及前置条件未知时
必须如何拒绝启动。

本文批准拓扑和失败关闭边界，不表示产品 SSH PTY 已经启用。启用前必须完成下方
验收，并在 Host/Provider capability descriptor 中显式声明该能力。

## Decision

1. **v1 只接受一种拓扑：远端 loopback app-server + SSH 本地端口转发 + Gateway
   本地 node-pty。** 具体路径为：
   - Gateway 在 SSH Host 上启动 `codex app-server --listen
     ws://127.0.0.1:<remotePort> --ws-auth capability-token --ws-token-sha256 <hash>`，
     远端进程只监听 loopback。
   - Gateway 建立专用 `ssh -N -o ExitOnForwardFailure=yes -L
     127.0.0.1:<localPort>:127.0.0.1:<remotePort>`，转发只在 Gateway loopback 上
     可用。
   - Gateway 用 `node-pty` 启动自己的 Codex CLI：
     `codex resume --remote ws://127.0.0.1:<localPort>
     --remote-auth-token-env CODEX_PTY_REMOTE_TOKEN <threadId>`。
   - Gateway observer 与这个 TUI 是同一远端 app-server 的两个 WebSocket 客户端。
     每个 TUI 不得再启动第二个 app-server，也不得把 TUI 附着到 `app-server proxy`
     的 stdio 上。

2. **明文 capability token 只存在于 Gateway。** token 由 Gateway 生成并只保存在
   Gateway 内存和本地 TUI 子进程的环境变量 `CODEX_PTY_REMOTE_TOKEN` 中；它不进入
   TUI argv、不写入远端文件、不进入 Hub/SSE/HTTP 响应、不写日志。远端 app-server
   只接收由该 token 计算的 SHA-256，通过 `--ws-token-sha256` 传入。远端 PID 文件
   包含唯一 runtime identity；清理时必须同时核对 PID 与进程参数中的 token hash，
   不能按进程名宽泛匹配。

3. **拒绝 `ssh -tt` 远端 TUI 作为 v1。** 该路径有三个无法在 v1 内解决的问题：
   - token 必须通过远端 argv、环境或文件出现，暴露面和生命周期都不可审计；
   - `ssh -tt` 没有独立的 resize 通道，浏览器终端尺寸不会传到远端 CLI；
   - 远端进程组回收只有 best-effort，断线、Gateway 强杀和残留子进程无法与共享
     transport 的审批失效绑定。

   Claude SSH PTY 继续作为明确标注的兼容路径，但 Codex 不复制该拓扑。

4. **启动前必须全部通过，任一未知即失败关闭。** 检查顺序固定为：
   - Host 处于 enabled；
   - Host `kind = "ssh"`；
   - Host 显式配置 `codexSshTransport = "managed-websocket"`；
   - `HostConnection` 已完成 `initialize` 且状态为 online，managed target 返回
     非空 `url` 和 `token`；
   - Gateway 侧 `codexBin` 可解析为可执行文件，版本探测成功；
   - 远端 `initialize.userAgent` 解析出的版本与 Gateway 本地 TUI 版本完全一致，
     不做 semver 区间、前缀或"足够接近"的判断；
   - 目标 thread 已经物化 rollout，`thread/turns/list` 至少返回一个 turn；
   - `thread/read` 的 cwd 能解析到该 Host 上仍然 `verified` 的 Workspace。

   配置、版本、thread 或 Workspace 条件不满足时返回 `409 conflict`；连接、
   `initialize` 或 SSH 隧道失败返回 `502`，两种情况都不得先建 PTY 再失败。在版本
   未知或不一致时也不得读取 thread，避免把协议偏移误报成可恢复错误。

5. **本地 cwd 与远端 cwd 语义分离。** Gateway TUI 的 spawn cwd 是 Hub 数据目录下
   专用的空目录，会话结束即删除；它不能是 Gateway 用户 home，也不能直接使用远端
   thread cwd。远端 cwd 只用于校验 Workspace 归属和向用户展示，因为真正的 thread
   cwd 由远端 app-server 持有。所以 TUI 的进程状态是本机的，会话内容仍属于远端
   app-server。

6. **`@` 与 `/` 的能力文案必须说明解释器在 Gateway 本地。** TUI 进程运行在
   Gateway，原生 `@` 文件候选来自 Gateway 本地文件系统，而不是远端 Workspace。
   能力描述和终端提示必须明确这一点，不能暗示可以浏览远端项目文件。v1 不做路径
   桥接、不做远端文件索引、不从屏幕文本推断远端文件是否存在。原生 `/` 命令同样
   由 Gateway 本地 CLI 解释。

7. **生命周期和输入语义保持显式。**
   - 每个会话只允许一个终端连接；WebSocket 断开只 detach，不自动重放未确认输入。
   - SSH transport 断开时本地 TUI 必须退出，不自动重新 launch。
   - Gateway 正常退出会终止受管 PTY 和 SSH 子进程，并按 PID/token hash 回收远端
     runtime；强制终止或机器断电不在正常退出承诺内。
   - PTY `input-ack` 只表示字节已写入终端，不表示 CLI 已处理、turn 已完成或输入
     所有权已转移。
   - 用户显式打开 TUI 才切换输入所有权；归还结构化输入前仍须确认 idle、无审批、
     无排队项。TUI 附着本身不能证明独占 Provider 控制。

## Consequences and Risks

- 断线即终端退出是刻意选择：共享 transport 消失后，残留 TUI 无法可靠回答审批，
  也无法证明输入已被处理。用户需要手动重新打开，期间不重放输入。
- Gateway 被强杀时，只能保证清理本地进程树；远端 app-server 是否收到 HUP、是否
  残留监听器和 PID 文件，目前没有验收。这是已知缺口，不是已解决能力。
- 远端 app-server 的 argv 包含 token hash，同一远端账号下的进程仍可看到该 hash。
  hash 不可逆，但它仍是可关联身份；远端专用账号和 runtime identity 是必要条件。
- 版本完全一致的要求会放大 Windows 内置 CLI 与开发机 Linux CLI 的漂移成本。漂移
  时终端保持关闭，这是预期行为，不应由 UI 提示用户"升级后自动恢复"。
- TUI 的 `@` 和 cwd 来自不同机器，可能让用户误以为终端在远端项目内。必须通过
  能力文案和状态展示降低误解；若产品无法清楚表达，应继续保持 SSH PTY 关闭。
- observer 与 TUI 共享 app-server 只证明连接同一实例，不证明每个 server request
  都会送达每个连接。审批路由、队列和 owner 竞态仍需独立验收。

## Rejected Alternatives

- `ssh -tt codex resume`：token、cmdline、终端尺寸和进程回收都不可控，且无法证明
  与 observer 共享 runtime。
- 为每个 TUI 启动第二个 app-server：会绕过 handoff guard，把活动 turn 误判为
  idle，并产生两条互不相见的审批通道。
- 让浏览器直接连接远端 WebSocket：会把 SSH 凭据、token 和网络暴露边界移到客户端，
  与"SSH 只存在于 Gateway"的约束冲突。
- 把 TUI 附着到 `app-server proxy` 的 stdio：该流是结构化 RPC 传输，不是 TUI
  attach 端点，不能承载终端输入输出。
- 在 v1 自建完整远端 PTY 协议和 resize 通道：可作为后置 spike，但需要独立的
  token 传递、终端尺寸、进程组、断线回收和审计合同，不能混入当前拓扑。

## Required Verification

- Windows/Linux CLI 版本完全一致时，observer 与 TUI 同时连接同一远端
  app-server，TUI 完成一次输入并观察到 turn 终态。
- TUI 附着期间，结构化客户端不能被误判为独占；handoff guard 在活动 turn、审批
  或排队项存在时拒绝换手。
- 关闭唯一 SSH local forward 后，Host 变为 offline，本地 TUI 退出，远端
  app-server 与 listener 被 PID/token hash 精确清理，重连不重放输入。
- Gateway 正常 stdin shutdown 退出码为 0，并清理替换后的远端 runtime；同时记录
  强制终止场景的残留证据，不把它写成已清理。
- 本机 PTY resize 实际改变 TUI 终端尺寸；远端没有第二份 PTY，不得声称远端终端
  尺寸已同步。
- Gateway 重启后旧 terminal/session 不复用、不复活旧审批；用户重新打开时重新
  执行全部前置检查。
- WSL Tier-1 覆盖 transport 断开、清理和 negative assertions；`zgca_pro6000`
  Tier-2 只用 ADR 0011 的隔离 profile 验证真实 SSH 权限、延迟和版本漂移，不接触
  默认用户会话或真实项目。
- capability descriptor、UI 文案和测试固定声明：终端进程在 Gateway、`@` 为
  Gateway 本地文件、`input-ack` 不代表 turn 完成。

## Open Questions

- 远端 app-server 在 TUI 退出、SSH forward 关闭和 Gateway 强杀时的 HUP/TERM
  行为是否稳定，是否需要远端独立 watchdog。
- command/file-change 之外的 server request（elicitation、user-input、tool、auth）
  在 TUI 附着时由谁应答，未应答时如何在不结束线程的情况下保持 fail closed。
- 输入所有权切换与 TUI 输入并发时，owner epoch 是否足以阻止旧终端继续写入。
- 是否需要在 Host 级 capability descriptor 中区分 "managed observer" 与
  "managed native terminal"，避免只读观察者被误认为可开启 PTY。
- 未来是否值得实现独立远端 PTY 代理，以支持远端 resize、远端 cwd 输入和更强
  的进程组回收；该决策不应由当前 smoke 反推。
