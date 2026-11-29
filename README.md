# AI Agent Workspace

面向多 CLI、多项目和多开发机的个人 Agent 工作台。桌面端先行，原生 CLI 继续拥有自己的会话和认证；工作台负责项目、会话索引、Gateway、远程呈现与受控委派。

当前代码基线来自 `codex-hub`，保留现有 Node Hub、Agent、React/Vite 前端和 API 文档。计划中的 Tauri 外壳、项目优先会话模型和调度能力按开发计划逐步加入。

## 当前状态

- 产品与架构方向：已确认。
- Windows 桌面开发壳：WP1.1–WP1.5 已完成，Tauri 原生启动、Gateway sidecar、单实例、托盘、窗口恢复及 MSI/NSIS 安装升级流程已验证。
- 当前进度：WP2.1–WP2.5 已完成；WP3.1 正在验收 Codex 输入所有权及 SSH app-server 共享传输。SSH 正常断连重连、sshd 离线恢复、command/file-change approval、Gateway 层 stale approval 失效和 pending runtime 强制清理已通过隔离 smoke；WP4.4 已开始接入本机/SSH Host 资源遥测。
- 当前下一步：继续验证独立 Provider approval replay、断连期间 owner/queue/handoff 与 Gateway 强杀/重启，并扩展三台开发机遥测验收；SSH PTY 仍关闭。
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

## 隔离 SSH smoke

`scripts/smoke-codex-ssh-approval.mjs` 在指定 WSL 发行版中创建临时 `sshd`、Linux Codex 和工作区，仅监听 loopback，并使用临时 SSH key、known_hosts、Hub 数据库和合成模型端点。脚本启动真实 Gateway，通过 HTTP API 创建会话并触发 pending command approval，验证 SSH local-forward 断开后 Gateway approval handle 被 invalidated、旧回执返回 404、重连后的 API/SSE 不重放旧 approval；同时验证 pending approval 下远端 app-server 仍能按 PID/token 精确 TERM→KILL 回收。随后验证 sshd 停止/恢复后读取同一 thread，再正常退出并确认远端 runtime 被回收。完整模式还会在独立 thread 中验证 Windows 原生 TUI 与 observer 共用 app-server 时的 command 和 file-change approval `cancel`。测试只使用隔离会话和回环模型端点。

前置条件：Windows 安装 Node 22、OpenSSH client、WSL 发行版（默认 `Ubuntu-24.04`，且已安装 `openssh-server`、`python3`、`iproute2`），并准备官方 Linux Codex tarball。当前已验证 Codex `0.172.0`。先运行 `npm run build`，产品 Gateway 生命周期模式只需：

```powershell
$env:CODEX_SSH_SMOKE_PRODUCT_ONLY = "1"
node scripts/smoke-codex-ssh-approval.mjs "$env:TEMP\codex-x86_64-unknown-linux-musl.tar.gz"
Remove-Item Env:CODEX_SSH_SMOKE_PRODUCT_ONLY
```

完整 TUI approval 模式另外需要版本匹配的 Windows Codex 与 Rust PTY fixture：

```powershell
cargo build --manifest-path scripts/codex-pty-smoke/Cargo.toml
node scripts/smoke-codex-ssh-approval.mjs `
  "C:\path\to\codex.exe" `
  "scripts\codex-pty-smoke\target\debug\workspace-codex-pty-smoke.exe" `
  "$env:TEMP\codex-x86_64-unknown-linux-musl.tar.gz"
```

失败时脚本保留隔离目录供诊断；成功时删除临时 fixture。该 smoke 不是 SSH PTY 已可供产品使用的声明。

## SSH service HMR Tier-1 smoke

`npm run smoke:service-ssh-hmr` 在 Windows + WSL 中启动隔离 Gateway、loopback `sshd`、远端标准库 HMR 页面和受限无模型 app-server fixture。真实 Edge 通过 SSH Host 的 `/svc/<id>/` 页面完成 `vite-hmr` 握手，观察 `HMR marker v1 → v2`，并验证浏览器关闭后 SSH service forward 释放、远端 fixture 停止后 WebSocket 断连。

该 smoke 使用临时 `HOME`/`USERPROFILE`/`CODEX_HOME`、SSH key、pinned `known_hosts` 和 WSL 远端根，不读取默认 SSH 配置、默认 Codex 会话或真实凭据。它是 Tier-1 受控验收，当前使用 `codexSshTransport: proxy` 的受限 stdio app-server，只证明服务代理与 SSH WebSocket forward；不代表 managed-websocket、真实开发机、SSH PTY 或 UI capability gate 已开放。失败时保留隔离目录供诊断，成功时清理本地和 WSL fixture。

`npm run smoke:service-ssh-hmr-managed` 使用同一套隔离 WSL fixture，但把 SSH Host 显式配置为 `codexSshTransport: managed-websocket`，由 Gateway 启动受限 fake app-server 并验证 app-server `initialize`/`command/exec`、服务代理和 HMR。它完成的是 WSL Tier-1 transport 验收，不连接 `zgca_pro6000`，也不开放真实 Tier-2 或 UI capability gate。

## Tier-2 SSH 集成安全骨架

`scripts/smoke-codex-ssh-tier2.mjs` 面向真实 SSH 开发机的 Tier-2 验收，默认只做 dry-run，不建立网络连接。WSL smoke 仍是 Tier-1 确定性 fixture；Tier-2 不替换它。

脚本要求一个显式的隔离合同：专用非 root 测试账号、独立的 `CODEX_HOME`、工作区和短期分支、仓库外生成的专用 SSH key/known_hosts、每轮唯一远端目录，以及受管临时 app-server 模式。默认 `CODEX_SSH_TIER2_MODEL_MODE=none`，不发起模型请求；合成模式只接受 `http://127.0.0.1:<port>`。`~/.ssh`、`~/.codex`、`main`/`master` 和任何不在本轮远端根内的 workspace 都会在连接前被拒绝。Tier-2 harness 的每次 SSH 调用都以 `-F NUL`（Windows）或 `-F /dev/null`（其他平台）固定空客户端配置源；`CODEX_SSH_TIER2_HOST` 必须是可直接解析的主机名或 IP，不能依赖用户 SSH 配置中的别名或 ProxyJump。

将一台新开发机接入前，先在该机建立专用账号和一次性目录，例如：

```sh
# 在开发机上执行；不要使用日常登录账号的 home 或 ~/.codex
sudo useradd --create-home aiaw-test
sudo -u aiaw-test install -d -m 700 \
  /home/aiaw-test/.cache/ai-agent-workspace-tier2-0123abcd
sudo -u aiaw-test git clone --branch tier2/preflight-0123abcd \
  <disposable-repository> \
  /home/aiaw-test/.cache/ai-agent-workspace-tier2-0123abcd/workspace
```

把专用 public key 放进该账号的 `authorized_keys`，在 Gateway 本机保存对应 private key 和精确的 `known_hosts`。Gateway 本机使用一个显式 profile 描述隔离运行。仓库提供 `scripts/tier2-profiles/zgca_pro6000.env.example`；复制为同目录的 `zgca_pro6000.env`（被 `.gitignore` 忽略），按本机路径调整 local root：

```powershell
Copy-Item scripts\tier2-profiles\zgca_pro6000.env.example scripts\tier2-profiles\zgca_pro6000.env
$env:CODEX_SSH_TIER2_RUN_ID = "0123abcd"
npm run smoke:ssh-tier2 -- --profile zgca_pro6000
```

`CODEX_SSH_TIER2_RUN_ID` 必须是 8-32 位小写十六进制字符，并替换 profile 中所有 `{runId}`。缺少 run id 时 dry-run 直接失败，不会随机生成一个无法预先准备 fixture 的目录。profile 只接受显式的 Tier-2 隔离键；未知/重复键以及 `PROFILE`、`RUN_ID`、`ALLOW_NETWORK` 会被拒绝。显式环境变量覆盖 profile 值；`CODEX_SSH_TIER2_PROFILE=zgca_pro6000` 也可代替 `--profile`。SSH 参数显式以 `-F` 指向空配置源，因此脚本不会读取 `~/.ssh/config` 或系统 SSH 客户端配置；profile 不存在时直接失败，不回退到其他配置。目标别名如果只存在于 SSH 配置中，不会得到 `HostName`/`User`/`Port` 展开；本切片不支持通过 ProxyJump 到达测试机。

不使用 profile 时仍可直接设置 `CODEX_SSH_TIER2_HOST`、`CODEX_SSH_TIER2_USER`、`CODEX_SSH_TIER2_ROOT`、`CODEX_SSH_TIER2_REMOTE_ROOT`、`CODEX_SSH_TIER2_BRANCH` 和 `CODEX_SSH_TIER2_RUN_ID` 后运行 `npm run smoke:ssh-tier2`。profile 只是这组隔离键的命名入口，不改变下面的网络门。

只有显式同时设置 `CODEX_SSH_TIER2_ALLOW_NETWORK=1` 并传入 `--preflight`，脚本才会执行一次 20 秒上限、只读的 SSH 检查：账号、主机名、workspace/branch、canonical `CODEX_HOME` 和 Codex 版本。它不写远端文件、不启动 Gateway、不创建会话或审批。完整 Gateway 生命周期与审批 smoke 留给后续切片。

需要单独审计本地隔离合同时，可运行 `npm run preflight:ssh-tier2 -- --profile zgca_pro6000 --json`；默认仍是 dry-run，不连接网络。只有再加 `--preflight` 并显式设置 `CODEX_SSH_TIER2_ALLOW_NETWORK=1`，才会执行一次有界只读 SSH 检查。
