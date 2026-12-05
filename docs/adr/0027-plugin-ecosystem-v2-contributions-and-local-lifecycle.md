# ADR 0027: 声明式插件生态 v2（`sovrel-plugin-v2`）、贡献点契约与受控本地生命周期

- Status: Accepted
- Date: 2026-12-05
- Work package: Wave 7（`#85` / `#86` / `#87`）
- Related ADRs: [ADR 0003a](0003a-provider-capability-and-native-slash-boundary.md), [ADR 0009](0009-host-path-mapping.md), [ADR 0015](0015-cli-profile-secret-sync-boundary.md), [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md), [ADR 0019](0019-worker-apply-safety.md), [ADR 0023](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md), [ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md), [ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md)

## Context

[ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md) 确立了第一代本地声明式插件清单 `sovrel-plugin-v1` 与人机协作时间线 `CollabRoom` 的安全边界：Gateway 仅以只读方式扫描 `${CODEX_HUB_DATA}/plugins/*/plugin.json`，支持 `readonly-panel`、`external-link`、`quick-action` 三类基础能力，在零代码执行攻击面下补齐了 Activity Bar ④ `extensions` 槽位。

进入 Wave 7 后，实际工作流暴露出三项高频缺口：

1. **主工作台贡献点不足**：团队需要将常用提示词模板接入会话 `Composer` / Quick Compose、将标准委派流程预设接入 `OrchestrateView`、将只读态势指标卡嵌入 `Extensions` / `CollabRoom`，并在 Runbook 中集中管理多条受控 HTTPS 运维外链。
2. **上手与验证门槛高**：用户目前只能手动在 `${CODEX_HUB_DATA}/plugins/` 下创建目录与编辑 JSON，缺乏开箱即用的内置精选示例、在线 dry-run 校验、受控安装/卸载与 CLI 校验器。
3. **跨栈并行实施需要零歧义契约**：Wave 7 将并行实施服务端/CLI（`#86`）与前端工作台（`#87`），必须先锁死 Schema、目录 ID、HTTP 状态码、错误码与安全围栏，避免前后端契约漂移或静默突破 [ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md) 安全红线。

本 ADR 在**完全延续 ADR 0025 / ADR 0017 / ADR 0019 / ADR 0024 全部安全红线**的前提下，定义 `sovrel-plugin-v2` 贡献点模型、内置静态精选目录、受控本地生命周期 API 与 CLI 校验器契约。

## Decision

### 1. Schema 版本策略与 100% 向下兼容

1. **双版本并存**：
   - `PLUGIN_SCHEMA_V1 = "sovrel-plugin-v1"`
   - `PLUGIN_SCHEMA_V2 = "sovrel-plugin-v2"`
   - `SUPPORTED_PLUGIN_SCHEMAS = ["sovrel-plugin-v1", "sovrel-plugin-v2"] as const`
   - `type PluginSchemaVersion = (typeof SUPPORTED_PLUGIN_SCHEMAS)[number]`
2. **向下兼容承诺**：
   - 任何合法的 `sovrel-plugin-v1` 清单无需修改即可继续加载，保留原 `schemaVersion: "sovrel-plugin-v1"`；
   - 归一化输出 `PluginManifestSummary` 时，v1 清单的 4 个 v2 贡献点数组统一补齐为空数组（`promptTemplates: []`、`workflowPresets: []`、`statusWidgets: []`、`links: []`），前端可直接消费而无需版本分支判空；
   - `sovrel-plugin-v1` 清单中若出现 v2 专属能力或 v2 专属顶层字段，**必须显式拒绝**（错误码 `v2_feature_requires_v2_schema`），确保版本语义严格、fail-closed。
3. **沿用的公共字段与约束（v1 与 v2 共享）**：
   - `id`：必填，匹配 `^[a-z0-9][a-z0-9-_]{1,47}$`；不得与内置保留域 `sessions` / `orchestrate` / `nodes` / `extensions` 冲突（`reserved_id`）；跨目录重复 `id` 时冲突条目全部拒绝加载（`duplicate_id`）；
   - `version`：必填，合法 semver 字符串（`<= 32` 字符）；
   - `displayName`：必填，非空字符串（`<= 64` 字符）；
   - `description`：必填，字符串（`<= 240` 字符）；
   - `entrySlot`：必填，枚举 `'extensions' | 'collab'`；
   - `capabilities`：必填，非空去重字符串数组；
   - 严格白名单校验：顶层对象与所有嵌套数组元素对象均**拒绝未知字段**（`unknown_field`）；
   - 控制字符与输出防火墙：所有文本字段拒绝非空白 C0/C1 控制字符（`[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]`，保留 `\t`/`\n`/`\r` 供多行 `prompt` 与 `instructions` 使用），并通过既有 `redactSwarmText` + `clipSwarmText` 脱敏与长度截断。

---

### 2. `sovrel-plugin-v2` 扩展能力白名单（7 项，100% 声明式）

`sovrel-plugin-v2` 在原有 3 项能力基础上新增 4 项能力，全部严格声明式、零代码执行：

| 能力标识 | 引入版本 | 对应顶层字段 | 数量/长度上限 | 允许用途与交互红线 |
| --- | --- | --- | --- | --- |
| `readonly-panel` | v1 | `panelSummary?` | `<= 400` 字符 | 在 `entrySlot` 渲染纯文本说明卡片（无 HTML/script 注入） |
| `external-link` | v1 | `externalUrl?`, `externalLabel?` | URL `<= 512`，标签 `<= 64` | 单条受控 `https://` 外链（无内嵌凭据，`rel="noopener noreferrer"`） |
| `quick-action` | v1 | `quickAction?`, `quickActionLabel?` | 7 项内置枚举，标签 `<= 64` | 触发白名单内置前端导航动作（见下），不可执行 Shell 或写 API |
| `prompt-templates` | **v2** | `promptTemplates` | `1..16` 项，单条 `prompt <= 4000` | 仅用于 `Composer` / Quick Compose **一键插入草稿**，绝不自动发送 |
| `workflow-presets` | **v2** | `workflowPresets` | `1..8` 项，`suggestedChecks <= 6` | 仅用于 `OrchestrateView` **预填委派表单**，仍须人工确认 dispatch |
| `status-widgets` | **v2** | `statusWidgets` | `1..4` 项 | 仅绑定 4 个既有认证只读 Hub 投影，禁止任意外部请求 |
| `links-group` | **v2** | `links` | `1..8` 项 | 多条受控 `https://` 外链分组，严禁 `javascript:`/`file:`/`data:`/`http:` |

> [!IMPORTANT]
> **能力与字段双向绑定（fail-closed）**：
> - 提供了任意贡献点字段（如 `promptTemplates`）但未在 `capabilities` 中声明对应能力 -> 拒绝；
> - 在 `capabilities` 中声明了任意 v2 能力但未提供对应的非空数组 -> 拒绝；
> - `quickAction` 枚举沿用既有 7 项白名单：`'open-sessions' | 'open-orchestrate' | 'open-nodes' | 'open-collab' | 'open-workers' | 'open-inbox' | 'open-settings'`。

#### 2.1 `prompt-templates` 贡献点契约

```ts
export type PluginTargetProvider = "any" | "codex" | "claude" | "agy";

export interface PluginPromptTemplate {
  id: string; // ^[a-z0-9][a-z0-9-_]{1,47}$ ，同插件内唯一
  title: string; // 非空，<= 80 字符
  description?: string | null; // 可选，<= 240 字符
  category?: string | null; // 可选，<= 32 字符
  prompt: string; // 非空，<= 4000 字符（允许换行）
  targetProvider: PluginTargetProvider; // 输入可选，缺省归一化为 "any"
}
```

- **行为约束**：前端在 `Composer` / Quick Compose 中展示当前已启用插件的模板列表（可按当前会话 Provider 与 `targetProvider === 'any'` 过滤）。用户点击模板**仅将 `prompt` 插入/填入输入框草稿**，绝不自动调用发送接口、绝不跳过人工编辑与确认。

#### 2.2 `workflow-presets` 贡献点契约

```ts
export interface PluginWorkflowPreset {
  id: string; // ^[a-z0-9][a-z0-9-_]{1,47}$ ，同插件内唯一
  title: string; // 非空，<= 80 字符
  description?: string | null; // 可选，<= 240 字符
  role: string; // 非空，<= 64 字符
  instructions: string; // 非空，<= 4000 字符（允许换行）
  suggestedChecks: string[]; // 输入可选，最多 6 项，每项非空且 <= 160 字符
}
```

- **行为约束**：前端在 `OrchestrateView` 中将已启用插件的预设接入委派发起入口。选择预设**仅预填委派表单**（`role`、`instructions`、`suggestedChecks`），仍须用户手动检查目标主机/工作区并点击确认 dispatch，严格遵守 [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md) 与 [ADR 0019](0019-worker-apply-safety.md)（零自动 dispatch、零自动 merge/apply）。

#### 2.3 `status-widgets` 贡献点契约

```ts
export type PluginStatusWidgetSource =
  | "host-health"
  | "swarm-summary"
  | "pending-approvals"
  | "recent-delegations";

export interface PluginStatusWidget {
  id: string; // ^[a-z0-9][a-z0-9-_]{1,47}$ ，同插件内唯一
  title: string; // 非空，<= 80 字符
  source: PluginStatusWidgetSource; // 严格白名单枚举
  subtitle?: string | null; // 可选，<= 160 字符
}
```

- **行为约束**：每个 `source` 仅绑定既有认证只读 Hub 投影：
  - `'host-health'`：主机在线数与只读遥测健康摘要；
  - `'swarm-summary'`：AGY Swarm 只读时间线/活跃度摘要（经既有输出防火墙）；
  - `'pending-approvals'`：当前待处理审批请求数量与只读概览；
  - `'recent-delegations'`：近期委派任务状态计数与只读摘要。
- 严禁配置自定义 URL、GraphQL/SQL 查询、外部 Webhook 或任意轮询目标。

#### 2.4 `links-group` 贡献点契约

```ts
export interface PluginLinkItem {
  label: string; // 非空，<= 64 字符
  url: string; // 仅允许 https://，<= 512 字符，禁止内嵌 username/password
  description?: string | null; // 可选，<= 160 字符
}
```

- **行为约束**：服务端校验与前端 `isSafePluginExternalUrl` 双重校验，严格要求 `parsed.protocol === 'https:'` 且无 `username`/`password` 且存在非空 `hostname`；显式拒绝 `javascript:`、`file:`、`data:`、`http:` 等协议。所有链接强制 `target="_blank" rel="noopener noreferrer"`。

#### 2.5 新增诊断错误码（对齐前后端类型）

在既有 23 个 `PluginDiagnosticCode` 基础上新增 5 个细分错误码（既有错误码名称与语义零改动）：

- `'v2_feature_requires_v2_schema'`：`sovrel-plugin-v1` 使用了 v2 能力或 v2 顶层字段；
- `'invalid_prompt_templates'`：`promptTemplates` 缺失、超 16 项、子项字段非法或 `id` 重复；
- `'invalid_workflow_presets'`：`workflowPresets` 缺失、超 8 项、`suggestedChecks` 超 6 项或子项字段非法；
- `'invalid_status_widgets'`：`statusWidgets` 缺失、超 4 项、`source` 不在白名单或 `id` 重复；
- `'invalid_links_group'`：`links` 缺失、超 8 项或包含非 `https://` URL/非法字段。

---

### 3. 内置精选插件目录（Curated Starter Catalog）

Gateway 内置 **4 个纯静态声明式 `sovrel-plugin-v2` 模板**（编译打包在服务端代码中，例如 `server/src/plugins/starterCatalog.ts`，**零联网拉取**），供用户在 ④ Extensions 工作台浏览预览与受控一键安装：

| # | `id` | `entrySlot` | `capabilities` | 定位与内容要点 |
| --- | --- | --- | --- | --- |
| 1 | `incident-runbook` | `'extensions'` | `['readonly-panel', 'links-group', 'quick-action']` | 故障排查 Runbook 说明面板、受控 HTTPS 状态/监控链接组与快捷跳转（如 `open-nodes`） |
| 2 | `pr-review-prompts` | `'extensions'` | `['prompt-templates']` | 代码审查、安全审计与回归清单提示词模板，供 Composer 一键插入草稿 |
| 3 | `release-checklist` | `'extensions'` | `['workflow-presets', 'status-widgets', 'quick-action']` | 发布前核查委派预设（`OrchestrateView` 表单预填）、待审批/委派状态卡与快捷跳转（`open-orchestrate`） |
| 4 | `swarm-ops-hud` | `'collab'` | `['status-widgets', 'quick-action', 'readonly-panel']` | 协作频道态势 HUD：`swarm-summary` + `host-health` 只读状态卡、运维说明面板与快捷跳转（`open-collab` / `open-workers`） |

契约约束：

1. 4 个内置模板自身必须全部通过同一套 `validatePluginManifestObject` 校验且序列化体积严格 `<= 16 KiB`；
2. 服务端响应 `GET /api/plugins` 时在 `catalog` 字段返回 `PluginCatalogEntry[]`：

```ts
export interface PluginCatalogEntry {
  id: string;
  version: string;
  displayName: string;
  description: string;
  entrySlot: PluginEntrySlot;
  capabilities: PluginCapability[];
  installed: boolean; // 根据当前已发现插件列表实时计算
  manifest: Record<string, unknown>; // 完整合法的 sovrel-plugin-v2 清单 JSON，供前端预览/导入工作室
}
```

3. 内置目录**不会自动落盘安装**，仅在用户主动调用 `POST /api/plugins/install` 时才写入 `${CODEX_HUB_DATA}/plugins/<id>/plugin.json`。

---

### 4. 受控本地插件生命周期 HTTP API 契约

所有 `/api/plugins*` 路由必须满足：

- **强制登录鉴权**：全部挂载 `requireUser`（未登录返回 `401 { error: "unauthenticated" }`）；
- **强制 CSRF 保护**：所有变更路由（`POST` / `DELETE`）走既有全局 `csrfProtection` 中间件（`server/src/csrf.ts`：`remote-secure` 模式下强制同源 `Origin` 与 `ch_csrf` Cookie / `x-csrf-token` 双提交校验）；
- **缓存与路径脱敏**：统一设置 `Cache-Control: no-store`；任何响应体与错误详情**严禁包含本机绝对路径**。

#### 4.1 `GET /api/plugins`（发现 + 精选目录）

- 响应 `200 OK`（100% 向下兼容既有 `plugins` / `diagnostics` / `scannedAt` 字段）：

```ts
export interface PluginsDiscoveryResponse {
  schemaVersion: "sovrel-plugin-v2";
  supportedSchemas: readonly ["sovrel-plugin-v1", "sovrel-plugin-v2"];
  plugins: PluginManifestSummary[];
  diagnostics: PluginDiagnostic[];
  catalog: PluginCatalogEntry[];
  scannedAt: number;
}
```

#### 4.2 `POST /api/plugins/validate`（纯内存 Dry-Run 校验）

- **纯内存执行**：不读盘、不写盘、不创建目录。
- 请求体：`{ manifest: unknown }`（请求信封非法如缺失 `manifest` 属性时返回 `400 { error, code: "invalid_request" }`）。
- 大小检查：对 `manifest` 序列化后的 UTF-8 字节长度执行 `<= 16 KiB`（`16384` 字节）校验；超限时返回 `200` 且 `valid: false`、`code: "manifest_too_large"`。
- 响应 `200 OK`：

```ts
export interface PluginValidationIssue {
  path: string; // 如 "$", "id", "capabilities[0]", "promptTemplates[0].prompt", "links[0].url"
  code: PluginDiagnosticCode;
  message: string; // 脱敏可读提示，不含本机绝对路径
}

export interface PluginValidateResponse {
  valid: boolean;
  plugin?: PluginManifestSummary; // 仅 valid === true 时返回归一化结果
  errors: PluginValidationIssue[]; // valid === true 时为 []
}
```

#### 4.3 `POST /api/plugins/install`（受控本地安装）

- 请求体（二选一，不可同时提供或同时缺省，否则 `400 { error, code: "invalid_request" }`）：
  - `{ catalogId: string, overwrite?: boolean }`：从内置静态 `STARTER_CATALOG` 查找（不存在返回 `404 { error, code: "catalog_not_found" }`）；
  - `{ manifest: unknown, overwrite?: boolean }`：执行与 `/api/plugins/validate` 完全一致的白名单 Schema 与 `<= 16 KiB` 校验（失败返回 `400 { error, code: "invalid_manifest", errors: PluginValidationIssue[] }`）。
- 受控落盘围栏（fail-closed）：
  1. 根目录 `${CODEX_HUB_DATA}/plugins` 若不存在则按受控目录创建（POSIX `0o700`）；若已存在且为符号链接或非普通目录，立即拒绝（`500`/`400`，`code: "plugins_root_invalid"`）；
  2. 解析 `realPluginsRoot = fs.realpathSync(pluginsRoot)`；
  3. 目标目录严格限定为 `path.join(realPluginsRoot, validated.id)`，其中 `validated.id` 已通过 `^[a-z0-9][a-z0-9-_]{1,47}$` 与非保留字检查；
  4. 校验目标目录及 `plugin.json` 不得为符号链接且 `realpath` 严格位于 `realPluginsRoot` 内（越界或符号链接返回 `400 { error, code: "symlink_escape" }`）；
  5. 冲突保护：若目标插件已存在（或存在其他目录声明相同 `id`）且 `overwrite !== true`，返回 `409 { error, code: "plugin_already_exists", id }`；若由不同目录名占用同一 `id`，即使 `overwrite: true` 也拒绝静默跨目录覆盖，防止产生 `duplicate_id`；
  6. 容量上限：新增安装（`!overwritten`）前检查普通子目录数量，若已达 `MAX_PLUGIN_DIRS = 64` 则拒绝并返回 `409 { error, code: "directory_limit_exceeded" }`；
  7. 原子写入：将规范化 JSON（`JSON.stringify(canonicalManifest, null, 2) + "\n"`，再次校验 UTF-8 字节 `<= 16384`）写入同目录下的临时文件（如 `.plugin.json.<random>.tmp`），写毕后 `fs.renameSync` 原子替换 `plugin.json`，异常时清理临时文件。
- 响应 `201 Created`：

```ts
export interface PluginInstallResponse {
  plugin: PluginManifestSummary;
  overwritten: boolean;
}
```

#### 4.4 `DELETE /api/plugins/:id`（受控本地卸载）

- 路径参数校验：`:id` 必须匹配 `^[a-z0-9][a-z0-9-_]{1,47}$` 且不在 `RESERVED_PLUGIN_IDS` 中，否则返回 `400 { error, code: "invalid_id" }`。
- 受控删除围栏（fail-closed）：
  1. 若 `${CODEX_HUB_DATA}/plugins` 不存在，返回 `404 { error, code: "plugin_not_found", id }`；若根目录本身为符号链接或非目录，返回 `400 { error, code: "plugins_root_invalid" }`；
  2. `realPluginsRoot = fs.realpathSync(pluginsRoot)`，定位 `targetDir = path.join(realPluginsRoot, id)`；
  3. 对 `targetDir` 执行 `lstatSync`：不存在返回 `404 { error, code: "plugin_not_found", id }`；为符号链接或非目录返回 `400 { error, code: "symlink_escape" }`；
  4. 校验 `isInsideRoot(realPluginsRoot, fs.realpathSync(targetDir))`，并校验目录内条目不存在符号链接逃逸，否则返回 `400 { error, code: "symlink_escape" }`；
  5. 仅删除经围栏验证的 `targetDir`（禁止跟随符号链接）。
- 响应 `200 OK`：

```ts
export interface PluginDeleteResponse {
  deleted: true;
  id: string;
}
```

---

### 5. 前端工作台与主工作流集成契约（供 `#87` 对齐）

1. **④ `ExtensionsSlotView` 升级为 3 页签**：
   - **已安装插件（`installed`）**：展示已发现插件（含 v1/v2 版本徽章、贡献点摘要、脱敏诊断、内置 `ActivityRegistry` 域），保留按 `userId` 隔离的本地启停开关（`sovrel.prefs.plugins.enabled.v1.<userId>`），新增确认后受控卸载（`DELETE /api/plugins/:id`）；
   - **精选目录 & 创作工作室（`catalog`）**：展示 `catalog` 中 4 个静态精选模板并支持一键安装（`POST /api/plugins/install`）；内置 JSON 清单编辑器，支持先调用 `POST /api/plugins/validate` 展示逐字段 `PluginValidationIssue`，通过后再调用 `POST /api/plugins/install`；
   - **协作与状态组件（`collab`）**：整合既有只读 `CollabRoom` 与已启用插件声明的 `status-widgets` 及 `entrySlot: 'collab'` 只读卡片。
2. **主工作台受控接入**：
   - `Composer` / Quick Compose：读取已启用插件的 `promptTemplates`，仅支持插入草稿；
   - `OrchestrateView`：读取已启用插件的 `workflowPresets`，仅支持预填委派表单；
   - 已停用插件（`enabledPrefs[plugin.id] === false`）的所有贡献点在 `Composer`、`OrchestrateView`、`CollabRoom` 与 `status-widgets` 中必须立即隐藏生效。
3. **`ActivityRegistry` 不变式**：`builtIn: true` 的 4 个内置域（`sessions`、`orchestrate`、`nodes`、`extensions`）永不可被任何插件覆写或注销；所有样式严格遵循 `theme.css` 语义 Token，严禁引入硬编码字面量色值，全部可见文案纳入中英双语 i18n（`npm run check:i18n` 0 findings）。

---

### 6. CLI 校验器契约（`scripts/validate-plugin.mjs`）

- 入口命令：`npm run plugin:validate -- <file-or-dir> [--json]`（对应 `package.json` 脚本 `"plugin:validate": "node scripts/validate-plugin.mjs"`）。
- **单一事实源**：CLI 与服务端必须复用同一份纯 Schema 校验逻辑，禁止在脚本中复制粘贴分叉规则。
- **输入解析**：
  - 传入路径为普通文件时，直接作为清单文件校验；
  - 传入路径为目录时，自动定位 `<dir>/plugin.json`；
  - 执行与服务端一致的 fail-closed 文件检查（拒绝符号链接、非普通文件、`> 16 KiB` 文件与非法 JSON）。
- **输出与退出码**：
  - 默认输出清晰人类可读摘要（成功输出 `id`、`schemaVersion`、`entrySlot`、`capabilities`；失败逐条输出 `path`、`code`、`message`）；
  - 传入 `--json` 时输出单段结构化 JSON：`{ valid: boolean, plugin?: PluginManifestSummary, errors: PluginValidationIssue[] }`；
  - 退出码：`0` 校验通过，`1` 清单或文件校验失败，`2` 参数用法错误。

---

### 7. 不变的安全红线（永久强制）

以下红线在 `sovrel-plugin-v2` 及整个受控本地生命周期中**绝对不可突破**：

1. **零任意代码执行**：服务端、前端与 CLI 均严禁对插件目录或清单内容执行 `eval`、`new Function`、动态 `import()`、`require()`、`child_process`、Web Worker、WASM 或非清洗 HTML/script 渲染。
2. **零远程代码与远程清单拉取**：`POST /api/plugins/install` 仅接受本地提交的 JSON 清单或内置静态 `catalogId`，严禁传入远程 URL 下载插件包或清单；`status-widgets` 仅读取既有认证 Hub 投影。
3. **零密钥库与凭据接触**：插件清单、本地启停偏好、校验器与安装器均严禁读取或写入 OS 密钥库、`SecretBundle`（[ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)）、`secret.key`、SSH 私钥、Cookie、Token 或环境变量。
4. **零自动发送、自动派发与 Agent 自由群聊**：
   - `prompt-templates` 仅插草稿，严禁自动发送；
   - `workflow-presets` 仅填表单，严禁跳过人工 dispatch 确认或触发自动 apply/merge（[ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md)、[ADR 0019](0019-worker-apply-safety.md)）；
   - `CollabRoom` 维持严格只读、人主导（[ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md) §2）。
5. **内置 Activity 域不可覆盖**：`builtIn: true` 域不可被插件替换、劫持或注销。
6. **严禁暴露本机绝对路径**：所有 API 响应、诊断信息与校验错误均须脱敏，仅返回安全目录名或字段路径。

## Non-goals

- 不引入远程插件市场、在线下载安装、第三方注册表或自动更新机制。
- 不引入插件 JavaScript/TypeScript/WASM 沙箱或后端自定义路由注册。
- 不允许插件直接向 Activity Bar 注入自定义顶级内置域（快捷导航统一由 `entrySlot` + 白名单 `quickAction` 承载）。
- 不允许 `status-widgets` 请求任意外部 HTTP API 或自定义脚本数据源。
- 不修改 `CollabRoom` 的只读与禁止自动转发边界。

## Consequences

- **正收益**：
  - 在不引入任何代码执行或远程供应链攻击面的前提下，为 Sovrel 建立了可用的提示词模板、编排预设、态势组件与 Runbook 外链组生态；
  - 服务端（`#86`）与前端（`#87`）共享单一精确契约，可完全并行开发、独立验收；
  - `npm run plugin:validate` 让插件作者在提交或安装前即可获得与 Gateway 100% 一致的本地反馈。
- **权衡**：
  - 所有扩展能力受限于声明式白名单与 `16 KiB` / `64` 插件上限；未来若确需引入可执行插件，仍须另立独立沙箱、权限审批与签名 ADR，不得在 `sovrel-plugin-v2` 上静默扩权。

## Acceptance Gates

1. **Schema 与兼容性单测（`#86`）**：
   - `sovrel-plugin-v1` 清单 100% 原样通过，`v1` 使用 `v2` 字段或能力被拒绝（`v2_feature_requires_v2_schema`）；
   - `sovrel-plugin-v2` 全部 7 项能力及数组/字符/枚举/URL 上限（16/8/4/8、`prompt <= 4000`、`suggestedChecks <= 6`、拒绝 `http:`/`javascript:`/`file:`/`data:`）单测全覆盖；
   - 4 个内置静态精选插件全部通过同一校验器。
2. **受控生命周期 API 与安全围栏单测（`#86`）**：
   - `GET /api/plugins`、`POST /api/plugins/validate`、`POST /api/plugins/install`、`DELETE /api/plugins/:id` 全部验证 `requireUser` 与 `remote-secure` CSRF 拦截；
   - 验证路径穿越、符号链接逃逸、超 `16 KiB`、超 `64` 插件上限、`overwrite` 冲突保护（409）、原子写入与零本机绝对路径泄露。
3. **CLI 校验器验收（`#86`）**：
   - `npm run plugin:validate` 支持文件/目录与 `--json`，合法清单退出码 `0`，非法清单退出码 `1`，参数错误退出码 `2`。
4. **前端工作台与主工作流验收（`#87`）**：
   - ④ Extensions 3 页签（已安装、精选目录 & 创作工作室、协作与状态组件）完整可用；
   - `Composer` 模板仅插草稿不自动发送；`OrchestrateView` 预设仅填表单不自动 dispatch；
   - `npm run typecheck`、`npm test`、`npm run check:lines`、`npm run check:i18n` 全绿。

## References

- [ADR 0025: 本地声明式插件清单与人机协作频道边界](0025-local-plugin-manifest-and-collab-channel-boundary.md)
- [docs/PLUGINS.md](../PLUGINS.md)
- [server/src/plugins/manifestDiscovery.ts](../../server/src/plugins/manifestDiscovery.ts)
- [server/src/routes/plugins.ts](../../server/src/routes/plugins.ts)
- [web/src/lib/api/types/plugins.ts](../../web/src/lib/api/types/plugins.ts)
- [web/src/views/shell/activityRegistry.ts](../../web/src/views/shell/activityRegistry.ts)
