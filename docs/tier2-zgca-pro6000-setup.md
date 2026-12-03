# Tier-2 `zgca_pro6000` 接入手册

本文是安全接入检查表，不是已执行记录，也不把真实开发机变成默认测试夹具。
WSL 继续作为 Tier-1 确定性回归环境；`zgca_pro6000` 只用于专用账号、专用目录和
一次性 profile 的 Tier-2 验收。主机名、地址、仓库和密钥均由操作者提供，本文不
预置真实凭据。

## 1. 前提与隔离边界

- 使用直接可解析的主机名或 IP，不使用 `~/.ssh/config` 别名或 ProxyJump。
- 使用专用非 root 账号 `aiaw-test`，并由主机管理员批准 sudo/一次性准备操作。
- 专用私钥与 `known_hosts` 只放在本轮本地根内，不复用日常 `~/.ssh`。
- 每轮生成唯一的 8-32 位小写十六进制 `runId`；本地根、远端根和分支同时使用它。
- 不使用 `root`、默认账号 home、默认 `CODEX_HOME`、`main`/`master` 或真实项目。
- 主机需有现有 SSH 通道、`git`、`python3`；`managed-websocket` 还需专用 Codex CLI。
- 不要求开放 app-server、Gateway 或预览服务的公网入站端口。

## 2. 主机一次性准备（管理员审核后执行）

以下命令会创建账号和目录，并克隆测试工作区。**在 `zgca_pro6000` 上以管理员/sudo
执行前先逐条审核**；替换所有 `<...>` 占位符，不要复用日常账号目录。

```sh
runId='<8-32-lowercase-hex>'
test -n "$runId"

sudo useradd --create-home --shell /bin/bash aiaw-test
sudo install -d -o aiaw-test -g aiaw-test -m 0700 \
  "/home/aiaw-test/.cache/ai-agent-workspace-tier2-${runId}" \
  "/home/aiaw-test/.cache/ai-agent-workspace-tier2-${runId}/codex-home"

sudo -u aiaw-test git clone <disposable-repo-url-or-path> \
  "/home/aiaw-test/.cache/ai-agent-workspace-tier2-${runId}/workspace"
sudo -u aiaw-test git -C \
  "/home/aiaw-test/.cache/ai-agent-workspace-tier2-${runId}/workspace" \
  switch -c "tier2/preflight-${runId}"

sudo install -d -o aiaw-test -g aiaw-test -m 0700 /home/aiaw-test/.ssh
sudo install -o aiaw-test -g aiaw-test -m 0600 <operator-staged-authorized_keys> \
  /home/aiaw-test/.ssh/authorized_keys
```

只把本轮专用公钥写入 `aiaw-test` 的 `authorized_keys`。若使用
`CODEX_SSH_TIER2_APP_SERVER=managed-websocket`，由管理员按批准方式为该账号安装
Codex CLI，并把 `CODEX_SSH_TIER2_CODEX_BIN` 设为该绝对路径；不要复用默认账号的
安装、认证或 `CODEX_HOME`。临时不用 CLI 时可设 `APP_SERVER=none`，但这不能作为
真实 runtime 已验收的依据。不要为测试修改全局 sshd、防火墙或开放应用端口。

## 3. 本机 profile

先创建专用私钥和明文 `known_hosts`，再复制模板。私钥已存在时不要覆盖。

```powershell
$runId = '<8-32-lowercase-hex>'
$localRoot = "C:\Temp\ai-agent-workspace-tier2-$runId"
New-Item -ItemType Directory -Force -Path "$localRoot\ssh" | Out-Null
ssh-keygen -t ed25519 -N '' -f "$localRoot\ssh\id_ed25519"
ssh-keyscan -p <ssh-port> <direct-host-or-ip> > "$localRoot\ssh\known_hosts"

Copy-Item scripts\tier2-profiles\zgca_pro6000.env.example `
  scripts\tier2-profiles\zgca_pro6000.env
```

编辑 `scripts\tier2-profiles\zgca_pro6000.env`（不是仓库根 `.env`）。保留
`{runId}` 模板，运行时显式设置环境变量；可写入以下关键项：

```dotenv
CODEX_SSH_TIER2_HOST=<direct-host-or-ip>
CODEX_SSH_TIER2_USER=aiaw-test
CODEX_SSH_TIER2_ROOT=C:\Temp\ai-agent-workspace-tier2-{runId}
CODEX_SSH_TIER2_SSH_KEY=C:\Temp\ai-agent-workspace-tier2-{runId}\ssh\id_ed25519
CODEX_SSH_TIER2_KNOWN_HOSTS=C:\Temp\ai-agent-workspace-tier2-{runId}\ssh\known_hosts
CODEX_SSH_TIER2_REMOTE_ROOT=/home/aiaw-test/.cache/ai-agent-workspace-tier2-{runId}
CODEX_SSH_TIER2_BRANCH=tier2/preflight-{runId}
CODEX_SSH_TIER2_APP_SERVER=managed-websocket
CODEX_SSH_TIER2_MODEL_MODE=none
```

非 22 端口另设 `CODEX_SSH_TIER2_PORT`；CLI 不在 PATH 时另设
`CODEX_SSH_TIER2_CODEX_BIN`。profile 不能设置 `PROFILE`、`RUN_ID` 或
`ALLOW_NETWORK`，也不要写模型 endpoint。然后设置本轮 id：

```powershell
$env:CODEX_SSH_TIER2_RUN_ID = $runId
```

同一 `runId` 必须匹配本地根、远端根、分支、key 和 `known_hosts`；新轮次使用新 id。

## 4. 验证顺序

1. **版本与约定**：确认仓库 HEAD/发布版本、Node `>=22`（`node --version`）、本地
   Codex CLI 版本，以及管理员同意的真实主机、账号、`runId`、分支和写入范围；同时
   保持 WSL Tier-1 通过。远端版本只能在 preflight 后据实记录。
2. **本机安全审计**：

   ```powershell
   pwsh -NoProfile -File scripts\verify-tier2-profile.ps1 -Profile zgca_pro6000
   ```

   证明 profile 位于允许目录、未被 Git 跟踪且被忽略，并通过官方 dry-run 检查隔离
   合同和本地 key/`known_hosts`/根目录。不证明 DNS、SSH 权限、远端目录或 CLI 版本。
3. **官方 dry-run**：

   ```powershell
   npm run preflight:ssh-tier2 -- --profile zgca_pro6000 --dry-run --json
   ```

   证明 profile 解析、`{runId}` 展开、路径边界和 artifact 审计；不打开 socket。
4. **一次只读网络预检**：

   ```powershell
   try {
       $env:CODEX_SSH_TIER2_ALLOW_NETWORK = '1'
       npm run preflight:ssh-tier2 -- --profile zgca_pro6000 --preflight
   } finally {
       Remove-Item Env:CODEX_SSH_TIER2_ALLOW_NETWORK -ErrorAction SilentlyContinue
   }
   ```

   只执行一次有界 SSH 命令，证明账号、主机、workspace/branch、canonical
   `CODEX_HOME` 及（启用时）远端 CLI 版本符合合同。不写远端、不启动 Gateway、
   模型、thread 或 turn，也不证明真实 app-server 协议。
5. **Agent lifecycle smoke**：

   ```powershell
   try {
       $env:CODEX_SSH_TIER2_ALLOW_NETWORK = '1'
       npm run smoke:agent-lifecycle -- --profile zgca_pro6000
   } finally {
       Remove-Item Env:CODEX_SSH_TIER2_ALLOW_NETWORK -ErrorAction SilentlyContinue
   }
   ```

   这是首个在远端本轮根内安装 fixture 的步骤；它会启动隔离 Hub、SSH connector 和
   无模型 fake app-server，验证只读 RPC、断线时 pending RPC 收敛、旧 approval
   失效、重连后新 approval 与子进程清理。它不验证真实 Codex CLI managed-websocket、
   真实 HMR、真实审批 marker 或浏览器 UI。

## 5. 秘密与清理

`scripts/tier2-profiles/*.env` 被 `.gitignore` 忽略；profile、私钥、公钥副本、
`known_hosts` 和两端运行根都只属于本机本轮。禁止提交、粘贴到 Issue/日志或复用。

```powershell
git check-ignore -v scripts\tier2-profiles\zgca_pro6000.env
git ls-files scripts\tier2-profiles\zgca_pro6000.env
```

第二条应无输出。验收后移除测试账号 `authorized_keys` 中的本轮公钥，按组织流程
吊销/轮换专用密钥，并删除本地与远端临时根。profile 可删除或清空敏感路径；
任何时候都不得改用 root 别名重试。

## 6. Preflight 之后仍未验收

真实 managed-websocket app-server、远端 HMR、真实审批 marker 的失效/重放语义、
断线重连与清理，以及 UI capability gate 仍须单独验收。SSH UI 继续只承诺 HTTP
预览；WSL Tier-1 仍是每次 Tier-2 验收的前置回归，不能用真实主机替代。
