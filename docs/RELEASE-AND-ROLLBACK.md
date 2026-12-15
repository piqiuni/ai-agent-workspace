# 跨平台发布、校验与版本回滚手册

本文档规范 Sovrel（`ai-agent-workspace` / Tauri 标识 `com.piqiuni.aiagentworkspace`）的跨平台桌面打包、条件签名降级、SHA-256 只读校验、Windows 平滑覆盖升级及版本回滚 / 崩溃恢复流程，对齐 `ADR 0018`、`ADR 0024` 与 WP13.5 只读更新校验契约（`web/src/lib/pwaUpdate.ts`）。

## 1. 跨平台打包矩阵与触发约束

发布工作流位于 `.github/workflows/release.yml`，**绝不在普通分支 push 或 PR 上执行重型桌面打包**，仅支持以下两类触发：

- **手动试跑（`workflow_dispatch`）**：默认 `dry_run: true`（仅构建安装包、生成清单并上传 Workflow Artifacts，不创建 GitHub Release），支持指定 `version` 与 `channel`（`stable` / `beta` / `rc` / `nightly`）。
- **版本 Tag（`v*`）**：仅当 `v<semver>` 与 `package.json`、`src-tauri/tauri.conf.json` 三方版本一致时通过预检，最终仅创建/更新 **Draft Release**（`--draft`），必须经人工核对后再公开，禁止自动 Publish。

手动试跑的 `version` 也必须匹配源码版本，不能仅用输入值给旧版本安装包改标签。
非 dry-run 必须预先创建版本 tag，且 tag 解析出的提交必须等于本次工作流的
`github.sha`；缺失或不一致时拒绝上传。创建 Release 使用 `--verify-tag`，
并将 `docs/releases/<version>.md`（存在时）附入草稿说明。

| 平台 | GitHub Runner | 产物格式 | 平台标识（Manifest） | 前置质量门禁 |
| --- | --- | --- | --- | --- |
| Windows | `windows-latest` | `.msi`（WiX）+ `-setup.exe`（NSIS） | `windows-x86_64` | Node 24、Rust stable、`npm run typecheck`、`npm run build`、`node scripts/ci-rust-tests.mjs` |
| macOS | `macos-latest` | `.dmg` + `.app.tar.gz` | `macos-aarch64` | Node 24、Rust stable、`npm run typecheck`、`npm run build`、`cargo test --manifest-path src-tauri/Cargo.toml --lib` |
| Linux | `ubuntu-latest` | `.AppImage` + `.deb` | `linux-x86_64` | Linux Tauri 系统依赖 + Node 24、Rust stable、`npm run typecheck`、`npm run build`、`cargo test --manifest-path src-tauri/Cargo.toml --lib` |

## 2. 签名配置密钥清单与显式降级边界

所有签名凭据均通过 GitHub Actions Repository/Environment Secrets 注入步骤 `env:`，**严禁提交真实私钥/证书入库，严禁在 `run:` 脚本中直接插值 `${{ secrets.* }}` 或打印凭据**。

| 平台 | Secret 名称（不含真实值） | 用途 | 缺失时的显式降级行为 |
| --- | --- | --- | --- |
| Windows | `WINDOWS_CERTIFICATE_BASE64`、`WINDOWS_CERTIFICATE_PASSWORD`、`WINDOWS_TIMESTAMP_URL`（可选） | 解码临时 PFX（用后在 `finally` 强制删除），使用 `signtool.exe` SHA-256 + 时间戳签名 MSI/NSIS 并校验 Authenticode | 显式输出降级日志，标记 `signed: false`（Authenticode `NotSigned`） |
| macOS | `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY`；可选公证 `APPLE_ID`、`APPLE_PASSWORD`、`APPLE_TEAM_ID` | Tauri 原生代码签名与 Apple Notarization | 显式清空签名变量并降级为未签名构建，标记 `signed: false` |
| Linux | `LINUX_GPG_PRIVATE_KEY`、`LINUX_GPG_PASSPHRASE`（可选） | 在隔离临时 `GNUPGHOME`（退出 `trap` 清理）内导入密钥，对 `.AppImage`/`.deb` 执行 `gpg --armor --detach-sign` 生成 `.asc` 并即时 `gpg --verify` 验签后随包上传 | 显式降级为未签名构建，标记 `signed: false` |

> **当前验收边界**：在尚未配置正式商用代码签名证书或完成 macOS / Linux 真机验收前，CI 产物默认处于 `signed: false` / `signatureStatus: "unsigned"`（Windows `NotSigned`）降级态；部分平台签名时，清单顶层保持 Fail-Closed（`signed: false`、`signatureStatus: "unverified"`），直至全平台均签名通过。

## 3. 清单生成与客户端只读校验流程

聚合阶段调用 `scripts/generate-release-manifest.mjs` 确定性扫描全部安装包，产出：

- `SHA256SUMS.txt`：按文件名代码点排序的标准 `<64位小写hex>  <fileName>` 校验和清单。
- `release-manifest.json`：含 `schemaVersion`、`version`、`channel`、`publishedAt`、`signed`、`signatureStatus`、`sha256`（对 `SHA256SUMS.txt` 的 SHA-256）、`notesUrl`、`releaseNotesUrl`、`rollbackGuide` 与 `artifacts[]`，不包含任何本机绝对路径或环境变量。

### 3.1 客户端只读校验契约（WP13.5）

`web/src/lib/pwaUpdate.ts` 的 `verifyReleaseManifest(currentVersion, manifest)` 强制执行只读核验：

- 固定返回 `readOnly: true` 与 `autoInstallAllowed: false`，**绝不自动下载或静默执行未验证二进制**。
- 校验严格 SemVer、顶层及逐个产物 64 位十六进制 SHA-256、所有链接必须为 `https://`、签名状态为 `unsigned`/`unverified` 时附加 `release_not_signed` 告警、为 `invalid` 时直接拒收。

### 3.2 运维与用户手工哈希核对命令

```powershell
# Windows (PowerShell)
Get-FileHash -Algorithm SHA256 ".\Sovrel_0.1.30_x64_en-US.msi"
Select-String "Sovrel_0.1.30_x64_en-US.msi" ".\SHA256SUMS.txt"
```

```bash
# macOS / Linux
shasum -a 256 Sovrel_*.dmg        # macOS
sha256sum -c SHA256SUMS.txt       # Linux
gpg --verify Sovrel_*.deb.asc Sovrel_*.deb  # Linux 已签名构建验签
```

## 4. Windows MSI / NSIS 平滑覆盖升级说明

`src-tauri/tauri.conf.json` 已固化 Windows 安装身份，确保后续版本升级不产生双份安装或丢失用户数据：

- **统一安装模式**：`bundle.windows.nsis.installMode = "perMachine"`（系统级目录 `C:\Program Files\Sovrel\` 或历史 `AI Agent Workspace`，与 WiX MSI 一致）。
- **固定 WiX `upgradeCode`**：`2718213F-6992-5E66-8172-10B33FFA5E34`（**严禁随意修改**；升级时 WiX 依赖固定 UpgradeCode 自动替换旧版本 ProductCode，仅更新程序文件而保留 `%LOCALAPPDATA%` 数据目录）。
- 隔离解包与安装态验收步骤见 `docs/windows-install-acceptance.md`（本地执行 `npm run acceptance:windows-install` 必须显式提供 `--package` 与 `--expected-sha256`）。

## 5. 版本回滚与崩溃恢复操作手册

### 5.1 用户数据与凭据位置（回滚前必须保护）

| 平台 | 本地数据目录（SQLite / 配置 / 日志） | 系统密钥库 |
| --- | --- | --- |
| Windows | `%LOCALAPPDATA%\com.piqiuni.aiagentworkspace\` | Windows 凭据管理器（Credential Manager） |
| macOS | `~/Library/Application Support/com.piqiuni.aiagentworkspace/` | macOS Keychain |
| Linux | `${XDG_DATA_HOME:-~/.local/share}/com.piqiuni.aiagentworkspace/` | Secret Service / 本地加密档案 |

> **关键原则**：卸载或覆盖安装包不会主动清空用户数据目录，但新版本若已执行数据库结构迁移，直接降级前**必须完整备份 SQLite 主库及 `-wal` / `-shm` 附属文件**。

### 5.2 标准版本回滚步骤

1. **优雅停止运行中的 Sovrel 与内嵌 Gateway**
   - 在桌面端执行 `Settings -> Diagnostics -> Quit app`（或托盘菜单退出），避免直接强杀导致 SQLite WAL 未刷盘。
   - 确认无残留进程且本地端口 `8060` 已释放：
     ```powershell
     Get-Process | Where-Object { $_.ProcessName -match "Sovrel|ai-agent" }
     Test-NetConnection -ComputerName 127.0.0.1 -Port 8060
     ```
2. **备份本地数据目录（含 SQLite 文件）**
   ```powershell
   $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
   $src = "$env:LOCALAPPDATA\com.piqiuni.aiagentworkspace"
   $dst = "$env:LOCALAPPDATA\com.piqiuni.aiagentworkspace.backup-$stamp"
   Copy-Item -Path $src -Destination $dst -Recurse -Force
   ```
   ```bash
   # macOS
   cp -a "$HOME/Library/Application Support/com.piqiuni.aiagentworkspace" \
     "$HOME/Library/Application Support/com.piqiuni.aiagentworkspace.backup-$(date +%Y%m%d-%H%M%S)"
   # Linux
   DATA_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/com.piqiuni.aiagentworkspace"
   cp -a "$DATA_DIR" "${DATA_DIR}.backup-$(date +%Y%m%d-%H%M%S)"
   ```
3. **获取并核验历史稳定版安装包**
   - 从对应历史 GitHub Release 下载目标版本安装包与 `SHA256SUMS.txt` / `release-manifest.json`。
   - 执行第 3.2 节命令核对 SHA-256 完全一致后，方可执行安装。
4. **卸载故障版本并安装目标回滚版本**
   - **Windows MSI**：WiX 默认阻止低版本直接覆盖高版本。请先通过“系统设置 -> 已安装的应用”或 `msiexec /x <新版本MSI或ProductCode>` 卸载故障版本（**不要删除 `%LOCALAPPDATA%\com.piqiuni.aiagentworkspace\`**），再双击或 `msiexec /i <旧版本MSI>` 安装目标版本。
   - **Windows NSIS**：卸载当前版本后运行已校验的历史 `*-setup.exe`。
   - **macOS**：将 `/Applications/Sovrel.app` 移至废纸篓，挂载历史 `.dmg` 重新拖入 `/Applications`。
   - **Linux**：DEB 执行 `sudo apt install --allow-downgrades ./Sovrel_<old>_amd64.deb`；AppImage 直接替换为历史已校验文件并恢复可执行权限（`chmod +x`）。
5. **回滚后验证**
   - 启动 Sovrel，检查 `http://127.0.0.1:8060/api/health` 返回的 `version` 为目标回滚版本、`ok: true`。
   - 核对已有会话历史、主机配置与系统密钥库凭据可读，无崩溃或异常错误日志。

### 5.3 崩溃或数据库损坏恢复

若升级后出现启动即崩溃或 SQLite 无法读取：

1. 重复第 5.2 节步骤 1，确认进程完全退出且 `8060` 端口释放。
2. 将当前异常目录重命名为 `*.broken-<timestamp>` 留证（便于排查 `gateway.log`）。
3. 将回滚前（或最近可用）的备份目录复制回原数据目录路径（确保 `.db`、`.db-wal`、`.db-shm` 同批次成套恢复，切勿混用不同时间点的 WAL 文件）。
4. 启动已回滚的稳定版本并核验 `/api/health` 与会话列表恢复正常。
