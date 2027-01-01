# Windows 安装隔离验收

状态：0.1.30 MSI 历史注册式验收保留；2026-12-21 Issue #429 已完成 NSIS 双语配置、hooks 本地化与本地构建，真实简体中文/英文安装、覆盖升级和卸载 GUI 验收仍待受控环境执行。

## 2026-12-21 Issue #429 NSIS 双语界面一致性

- `src-tauri/tauri.conf.json` 显式配置 `languages: ["English", "SimpChinese"]` 与
  `displayLanguageSelector: false`。NSIS 按 Windows 默认 UI 语言在已编译语言中选择，
  无法匹配时回退到首项完整语言 English；简体中文与英文均为完整语言表。
- 自定义模板仅在启用语言选择器时调用 `MUI_LANGDLL_DISPLAY`、
  `MUI_LANGDLL_SAVELANGUAGE` 与 `MUI_UNGETLANGUAGE`。当前系统语言模式下安装器与
  卸载器均不弹出选择器，也不会读取旧注册表语言值。Hook 在 `MUI_LANGUAGE` 与
  Tauri 语言文件之后加载，确保 `LangString` 能使用 `${LANG_*}`。
- `src-tauri/installer/sovrel-nsis-hooks.nsh` 的 10 条 `DetailPrint` 全部提供
  English/SimpChinese 两份文案；`taskkill` 由 `nsExec::ExecToLog` 改为
  `nsExec::Exec`，避免系统本地化的命令输出混入 Details。
- 自动化验证：`node --test scripts/installer-language.test.mjs` 3/3、
  `node --import tsx --test web/test/onboarding-and-title.test.ts` 6/6；
  `npm test` 377 个测试文件、1950 项全部通过，`npm run typecheck`、
  `npm run check:lines`（1233 文件）、`npm run check:i18n`（0 条未迁移）、
  `npm run build` 与 `cargo test --manifest-path src-tauri/Cargo.toml --lib`
  （112 passed / 1 ignored）均通过。
- NSIS 构建：`npx tauri build --bundles nsis` 成功；Tauri 生成的
  `English.nsh` 与 `SimpChinese.nsh` 各有 27 条 Tauri LangString 且键集合完全一致；
  未签名产物 `src-tauri/target/release/bundle/nsis/Sovrel_0.1.73_x64-setup.exe`
  为 36,794,360 B，SHA-256
  `9a90babbdd71c4e5dd8c5da19d693640b3a39928422b144f81f18bf0490ea70d`。
- 未做：在受控简体中文与英文 Windows UI 会话中分别执行真实 GUI 全新安装、
  同版本/升级覆盖安装和卸载，并保存脱敏截图或日志。本机虽为 `zh-CN`，但本地构建
  不运行提权安装器，以免改动现有系统安装态；该现场验收列入 `docs/progress.md`
  的外部验收清单。

## 目的

把 Windows "build-only" 交付推进到可解包、可启动、可探活、可清理的自动化验收。
该切片只验证安装包携带的产品 payload 与自带 Gateway/Web UI，不改变产品逻辑，
也不覆盖用户正在运行的 App/Gateway。

## 为什么不是注册式安装

- 当前安装包为 `NotSigned`，注册式安装需要管理员权限与系统级写入。
- Tauri App 使用固定的 `com.piqiuni.aiagentworkspace` 单实例标识和
  `%LOCALAPPDATA%\com.piqiuni.aiagentworkspace` 数据目录，无法通过环境变量
  重定向；在已有运行的 App 和真实用户数据时直接启动会唤醒用户窗口或写入真实数据。
- 因此默认验收使用 `msiexec /a` 的**无管理员行政解包**到临时目录，然后直接启动
  解包内的 `gateway/runtime/node.exe` + `gateway/server/dist/index.js`，
  使用独立 `CODEX_HUB_DATA` 和隔离端口。这不是注册式安装，也不验证卸载/升级。
- NSIS `setup.exe` 需要提权安装并写注册表，本切片 fail closed，不猜路径也不静默安装。

## 命令

`--package` 必须显式传入；正式隔离验收还必须提供独立核对的
`--expected-sha256`。脚本绝不扫描交付目录或猜测版本。

```powershell
# 只做诊断：哈希、签名、现有进程与 8060 Gateway 观察
npm run acceptance:windows-install -- --package "artifacts/windows-0.1.11-20261201/AI Agent Workspace_0.1.11_x64_en-US.msi" --mode dry-run

# 完整隔离验收：解包、启动 payload Gateway、health、UI、清理
npm run acceptance:windows-install -- --package "artifacts/windows-0.1.11-20261201/AI Agent Workspace_0.1.11_x64_en-US.msi" --expected-sha256 92ab121ac681f2c25495397cedd21d7a655f9ccae5c019e3b444dbcf842288d3

# 其他可控参数
#   --port <1024-65535>   不能是用户 Gateway 8060；默认随机选取空闲端口
#   --timeout <ms>        Gateway health 等待，5000-120000
#   --keep                保留临时目录并打印路径（removed=false，验收必为 FAIL）
#   --json                输出完整 JSON 报告
#   acceptance 模式必须提供 --expected-sha256 <64hex>；dry-run 只诊断，accepted=false
```

## 验收项

1. 安装包 SHA-256 与显式预期值一致；Authenticode 状态有记录；文件名版本与 exe
   `ProductVersion` 和 `FileVersion` 分别一致。
2. 观察现有 App 进程与 8060 Gateway，只记录，不停止、不重启。
3. `msiexec /a` 解包退出码 0，且 `gateway/runtime/node.exe`、
   `gateway/server/dist/index.js`、`gateway/web/index.html`、
   `gateway/node_modules/express` 完整。
4. 在临时 `CODEX_HUB_DATA` 和隔离端口启动自带 Gateway，`/api/health`
   返回 `ok: true`、`product: "ai-agent-workspace"`、`version` 与包名版本一致；
   `/api/auth/setup-status` 返回与运行模式一致的入口契约：受管回环 Gateway 使用
   `localOwnerMode: true` / `required: false`，普通会话模式使用
   `localOwnerMode: false` / `required: true`。
5. 静态资源可加载；Edge 按 API 声明的入口模式渲染（本机所有者为 `.console` 且不出现
   登录墙，普通会话为 `.login-card` 且显示密码输入），运行期间无 pageerror。
6. 通过 stdin `shutdown` 优雅退出 Gateway，端口释放，临时目录删除。

PASS 只在以下 gate 全部为 true 后计算，且计算发生在进程清理与临时目录删除之后：
SHA-256 与显式预期值一致、payload 完整、ProductVersion 与 FileVersion 分别匹配包名版本、
health ok、product 正确、health version 与包名版本一致、API 与浏览器入口模式一致、静态/浏览器 UI、
`termination.graceful=true`、
`portReleased=true`、`cleanup.removed=true`。dry-run 输出 `DIAGNOSTIC` 且
`accepted=false`，不构成验收。

## 安全边界

- 解包、数据目录、日志和 `CODEX_HUB_DATA` 都位于 `%TEMP%\agent-workspace-install-*`。
- 清理前校验目标仍在 `realpath(%TEMP%)` 之内。
- Gateway 子进程只由脚本启动；退出时只写它的 stdin 或 kill 该子进程。
- 不提供 shell 启动模式。Tauri `app_local_data_dir` 固定，无法把真实 App 数据目录
  重定向到临时目录；因此报告中 `shell launch` 恒为 `unsupported`，脚本没有任何
  读取、创建或删除 `%LOCALAPPDATA%` 的代码路径，也不执行 `taskkill`。
- 不读取真实用户数据，不触碰 `target-quick-compose-check/`。

## 2026-12-02 0.1.29 最终验收

- 候选来自 `main` HEAD `f554d01` 的干净 tracked 树，只改 6 处版本元数据到
  `0.1.29`；`prepare:tauri-gateway` 版本一致断言通过（定向测试 5/5），
  `npm test` 648/648、`npm run typecheck` 通过。独立 Cargo target 位于
  `artifacts/windows-0.1.29-20261202/.cargo-target`，`npm run tauri:build`
  成功，exe ProductVersion/FileVersion 均为 `0.1.29`。
- MSI `AI Agent Workspace_0.1.29_x64_en-US.msi`：54,149,352 B，SHA-256
  `1a6d91d2dce2e2256276d9cb8028606622a01e652762c892f979bc842a9331fd`。
  NSIS `…_0.1.29_x64-setup.exe`：33,441,617 B，SHA-256
  `57d891908fa79a37e47b45cb6eecb9332ae79fba7b18fbdfb8d96ab1dcdb1f00`；
  两包 `NotSigned`，NSIS 本轮未运行。
- MSI 行政解包 payload 完整；隔离 Gateway 在端口 `24441` 返回 health 200、
  product 正确、version `0.1.29`；setup required；静态资源与 Edge 首启 UI 通过；
  stdin 优雅退出、端口释放、临时目录删除。14/14 gate 全 true、issues=[]。
- 解包 `gateway/web` 与干净重建的 `web/dist` 24/24 文件字节一致，
  `version.json` 为 `0.1.29`；web 主 chunk 215.97 kB，无 >500 kB 警告。
- T1 生命周期变体 13/13：托盘/热键窗口、单实例转发、强杀清理、端口 `25338`
  释放、8060 用户 Gateway 前后不可达。生产 profile 条目 723 → 723；期间
  已安装的 0.1.28 Daily Driver 正在 8060 运行并写自己的日志，因此 profile
  摘要哈希变化，但测试变体从未写入该目录。
- 会话流循环验收：0.1.28 同一验收的 `gateway.log` 曾对单个会话重复
  `[session] source=rollout` 13,983 次；0.1.29 打开一个 idle 会话后 60 s 内
  0 次 rollout、9 次 `source=timeline`（SSE 自身 8 s 快照节奏），被点击会话
  只有 1 条 SSE 连接；Gateway 0.29 %（单核），内存峰值 83 MB。
  运行中的长会话仍按 2.5 s 节奏重读 rollout（60 s 16 次、38 % 单核、
  1.5 GB private 峰值），这是实时更新设计的残余成本，不是索引刷新重建 SSE。
- UIA：Settings → Diagnostics → Quit app → 确认，两次性能验收均 app exit 0，
  端口释放、无残留。
- 未做：注册式安装/升级/卸载、NSIS 运行态、托盘菜单 Quit、签名包、
  真实外部模型与 Tier-2 SSH。本任务未自行 commit/push；构建期间另一进程
  提交了仅含版本元数据的 `21392b0`（未由本任务推送）。

## 2026-12-03 0.1.30 最终安装态验收

- MSI `AI Agent Workspace_0.1.30_x64_en-US.msi`：54,223,128 B，SHA-256
  `8aa04780f36f647e71ecea0b64fb7fd6468a96d67fc0f038d4f00d201abf13a2`；
  静默覆盖升级 exit 0。ProductCode `{2C974FF5-9577-4745-9133-77E2F2564E73}`，
  UpgradeCode `{2718213F-6992-5E66-8172-10B33FFA5E34}`，旧 0.1.29
  ProductCode State -1；InstallLocation
  `C:\Program Files\AI Agent Workspace`，exe ProductVersion/FileVersion 0.1.30。
- 升级前后生产 profile 均为 633 文件 81,551,733 B，SHA-256
  `f18d6b21e4a46fe84c8be186b165e019625296a93c705ee311c7b90ae443a129`。
  首启、性能、UI 与 Quit 后为 640 文件 82,065,154 B，SHA-256
  `53ef70b15c1b1abd13e0b7c005e8d451de1f0a495fd0ac4f3c35ca890d65332c`，
  增长来自正常日志/缓存，不是卸载或重置。
- `perf-acceptance.json` 三个 60 s 窗口全部完成：idle Gateway 0.130 % 单核 /
  66 MB，managed app-server 7.526 % / 80 MB，WebView 2.708 % / 625 MB；
  idle 会话 Gateway 0.052 % / 68 MB，app-server 0.130 % / 66 MB，WebView
  1.771 % / 628 MB；running fixture Gateway 0.208 % / 69 MB、WebView
  17.395 % / 625 MB。
- idle 会话 60 s 内 rollout reads=0、SSE requests=1。running fixture 只做增量
  追加：readCount=21、fullReparses=0、incrementalAppends=21、maxAppendMs=20，
  `runningIncrementalPassed=true`。全部窗口 pageErrors=[]。
- 安装版直接 60.1 s idle 会话交叉复核：App 0.16 % / 32 MB、Gateway 0.08 % /
  81 MB、managed app-server 0.21 % / 62 MB、WebView 1.69 % / 606 MB；
  gateway.log 为 0 次 rollout、25 次廉价 timeline（5–10 ms）。
- 真实安装版 UI：默认 `zh-CN`；Appearance 有主题“跟随系统/浅色/深色”和语言
  “中文/English”；Projects 默认、Sessions 切换；真实会话显示 35 个“运行了命令”
  卡片；归档/恢复 PATCH 均 200（最终 archived=false）；Terminal 打开且 CWD
  `C:\Projects\AI创作`；SSH 入口“从 SSH 配置导入”可见；pageErrors=[]。
- 1440×900 / 390×844 的中文浅色与深色截图位于
  `artifacts/windows-0.1.30-20261202/screenshots/installed-*.png`；结构化结果
  `artifacts/windows-0.1.30-20261202/installed-acceptance.json`。
- UIA Settings → Diagnostics → Quit app → 确认：app exit 0，Gateway 停止，
  8060 释放约 6.4 s，无 App/Gateway/WebView2 残留。验收结束保持 0.1.30 已安装、
  未运行。

## 2026-12-01 0.1.14 最终验收

- 候选基于已推送的 `main` HEAD `61a3351`，版本升至 `0.1.14`；同步
  `package.json`、`package-lock.json`、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`
  自有 package 块和 `src-tauri/tauri.conf.json`。独立 Cargo target 位于
  `artifacts/windows-0.1.14-20261201/.cargo-target`，`npm run tauri:build` 成功。
- MSI `AI Agent Workspace_0.1.14_x64_en-US.msi`：106,699,799 B，
  SHA-256 `8c4b31749490094a3d65551dfa125213ccb9ce3a68eebe0ba260c20f28a43c72`。
  NSIS `AI Agent Workspace_0.1.14_x64-setup.exe`：51,277,365 B，
  SHA-256 `77a309384c6f32a917f8dd30763bf45c7e52aaa8a5569331a27ce66c6b986eb5`。
  `SHA256SUMS` 与独立哈希复核一致；两包 Authenticode 均为 `NotSigned`。
- MSI 使用显式 `--expected-sha256` 通过全部 14 个 gate（`accepted=true`）：
  payload 完整；exe ProductVersion/FileVersion 均为 `0.1.14`；隔离 Gateway 在临时
  `CODEX_HUB_DATA` 和端口 `23994` 返回 health 200、product 正确、version `0.1.14`；
  setup required；静态资源 2/2 和 Edge 首启 UI 通过且无 pageerror；Gateway 经 stdin
  优雅退出、端口释放、临时目录删除。
- 现有 App PID 7620 与既有 8060 Gateway 未触碰；未启动候选 Tauri App、未注册式安装、
  未测试卸载/升级；NSIS 未运行。shell launch 仍为 `unsupported`，因此这是可试用的
  未签名开发候选，不等同正式 Release 或已验证安装态桌面程序。
- 文件与构建日志在本机忽略目录 `artifacts/windows-0.1.14-20261201/`；JSON 验收报告
  记录了每项 gate 与清理状态。下一步先完成 WP1.5b 首次使用的 Local Host 与 Codex
  readiness 引导，再建设不触碰真实用户数据的 Tauri 桌面验收路径。

## 2026-12-01 0.1.13 最终验收

- 候选来自 `main` HEAD `c758f39` 上的未提交工作区，版本升至稳定 `0.1.13`
  （`package.json`、`package-lock.json` 两处、`src-tauri/Cargo.toml`、
  `src-tauri/Cargo.lock` 自有包块、`src-tauri/tauri.conf.json`）。
  `prepare:tauri-gateway` 在打包前通过版本一致性断言并写入 `gateway/version.json`。
- 包：`AI Agent Workspace_0.1.13_x64_en-US.msi`，103,567,958 B，
  SHA-256 `22bd5f2530e45fe6405b9e0ff974245c00613c93d615867b040df40d5da156e9`，
  与单独传入的 `--expected-sha256` 一致；Authenticode 为 `NotSigned`。
  NSIS `AI Agent Workspace_0.1.13_x64-setup.exe` 50,219,388 B，
  SHA-256 `c7df8a65ec57e07443c775b5ae635b819aed3c4c385aacfa2593aad14838f149`，
  同样未签名且本轮未运行。两包与 `SHA256SUMS` 位于
  `artifacts/windows-0.1.13-20261201/`。
- 验收脚本当前共 14 个布尔 gate，全部为 true。新增的第 13 个 gate
  `gatewayVersionMatchesPackage` 首次在真实构建上通过。
- MSI 行政解包 payload 完整；exe `ProductVersion` 和 `FileVersion` 均为 `0.1.13`。
- 隔离 Gateway 使用临时数据目录和端口 `19940`；health 200、product
  `ai-agent-workspace`、`version=0.1.13`，`/api/auth/setup-status` 返回
  `required=true`。
- 静态资源 2/2 成功；浏览器首启页面渲染成功（`Codex Hub`，2 个密码输入框，
  无 pageerror）。
- Gateway 经 stdin 优雅退出（`termination.graceful=true`、`forced=false`），
  端口释放，临时目录删除（`cleanup.removed=true`）。现有 PID 7620 App 与
  8060 Gateway 保持不变，验收子进程无残留。
- shell launch 仍为 `unsupported`（Tauri 固定数据目录无法隔离），没有启动 App。
- 基线：`npm test` 414/414、`npm run typecheck`、`git diff --check` 通过。
  日志：`artifacts/windows-0.1.13-20261201/tauri-build.log`、
  `acceptance-0.1.13.json.log`。
- 同目录 NSIS `.exe` 未运行；没有做注册式 MSI/NSIS 安装、卸载、升级或真实 Tauri
  WebView/托盘/快捷键运行验收。因此这是通过隔离 payload 验收的**未签名开发候选**，
  不等同正式 Windows Release。

## 2026-12-01 0.1.12 最终验收

- 候选来自 `main` HEAD `c758f39`，版本提升到 `0.1.12`（package/package-lock、
  `src-tauri/Cargo.toml`/自有 `Cargo.lock` package 块、`src-tauri/tauri.conf.json`）。
- 包：`AI Agent Workspace_0.1.12_x64_en-US.msi`，99,168,855 B，
  SHA-256 `414cce38227c254191e045dae38294fe9c74948ddfbc2aa0f3e63b449b4bcbd1`，
  与单独传入的 `--expected-sha256` 一致；Authenticode 为 `NotSigned`。
  NSIS `AI Agent Workspace_0.1.12_x64-setup.exe` 48,719,328 B，
  SHA-256 `e78b7d87def336a48c0f79b833cfc94fbab6cd7cc692d3d64f4b39ed6df405ea`，
  同样未签名且本轮未运行。
- MSI 行政解包 payload 完整；exe `ProductVersion` 和 `FileVersion` 均为 `0.1.12`，
  分别通过版本 gate。
- 隔离 Gateway 使用临时数据目录和端口 `19508`；health 200、product 正确，
  `/api/auth/setup-status` 返回 `required=true`。该产物构建于版本来源修复之前，
  health `version` 仍是旧常量 `0.1.5`；本轮验收当时只有 12 个 gate，未比对版本。
- 静态资源 2/2 成功；Edge 首启页面渲染成功（2 个密码输入框、无 pageerror）。
- Gateway 通过 stdin 优雅退出，端口释放，临时目录删除；PID 7620 与既有 8060
  Gateway 保持不变，验收子进程无残留。
- shell launch 报告为 `unsupported`（Tauri 固定数据目录无法隔离），没有启动 App。
- 定向验收脚本测试 9/9、`npm test` 387/387、`npm run typecheck` 和
  `git diff --check` 通过。`--mode dry-run` 输出 `DIAGNOSTIC`、`accepted=false`。
- 0.1.11 候选（97,873,490 B，SHA-256 `92ab121a…f842288d3`）曾在同一脚本下通过；
  本轮 0.1.12 取代其为最新可试用候选。
- 同目录 NSIS `.exe` 未运行；没有做注册式 MSI/NSIS 安装、卸载、升级或真实 Tauri
  WebView/托盘/快捷键运行验收。因此这是通过隔离 payload 验收的**未签名开发候选**，
  不等同正式 Windows Release。

## 2026-12-01 health.version 来源修复

- Gateway `/api/health` 的 `version` 不再使用硬编码常量。`server/src/productVersion.ts`
  依次读取部署控制的 `CODEX_HUB_VERSION`、打包 Gateway 根目录的 `version.json`
  （由 `prepare:tauri-gateway` 从 `package.json` 生成）和仓库 `package.json`；
  不读取请求、Cookie 或用户提供的路径。无法解析时返回 `unknown`。
- `prepare:tauri-gateway` 在写 `version.json` 前断言 `package.json` 与
  `src-tauri/tauri.conf.json` 的版本经同一语法校验后相等；单侧改版本会在打包前
  失败，不再等到安装包验收才暴露。语法一致性由
  `scripts/prepare-tauri-gateway.test.mjs` 对照 `server/dist/productVersion.js` 校验。
- 验收新增第 13 个 gate `gatewayVersionMatchesPackage`：health `version` 必须等于
  MSI 文件名中的版本。0.1.12 产物构建于本修复之前，health 仍为 `0.1.5`，因此
  该 gate 会在旧产物上失败；这不改写上面的历史 12-gate 记录，需在下一次构建后
  重新验收。
- 验证：`server/test/product-version.test.ts` 4/4、`scripts/prepare-tauri-gateway.test.mjs`
  5/5、`scripts/windows-install-acceptance.test.mjs` 9/9、`npm run typecheck`；
  本轮未重新构建或安装安装包，未启动 App/Gateway。

## 限制与下一步

- 打包链路已由 0.1.13 验证 health `version` 与包名版本一致；后续构建仍需保持该一致性。
- 行政解包不创建注册表卸载项；当前机已完成 0.1.29 → 0.1.30 注册式覆盖升级和
  Quit，但卸载与干净机器上的跨版本升级仍需单独验收。
- 托盘、全局快捷键、单实例与真实桌面 WebView2 仍需未来增加可隔离的实例/数据目录
  设计后另行验收；当前切片不启动 App。
- 建议下一步：签名安装包，在干净受控机器/新用户上执行注册式 MSI、NSIS 运行态、
  首启、卸载与跨版本升级，并把安装态/性能/UI gate 固定为发布后验收。
