# Sovrel 声明式插件开发者指南

Sovrel 插件采用 **100% 声明式 JSON 清单**（`sovrel-plugin-v1` / `sovrel-plugin-v2` / `sovrel-plugin-v3`）：无需打包脚本、不执行任何插件代码、不联网拉取第三方代码，即可安全扩展提示词模板、编排预设、只读态势状态卡、说明面板、受控 HTTPS 外链，以及项目页、任务字段、成果类型和项目快捷操作。

完整的架构决策、HTTP 契约与安全不变量请参阅 [ADR 0025](adr/0025-local-plugin-manifest-and-collab-channel-boundary.md)、[ADR 0027](adr/0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md) 与 [ADR 0031](adr/0031-project-plugin-extension-points-and-grants.md)。

---

## 1. 本地目录与安装方式

Gateway 仅扫描受控本地目录中的单层子目录清单：

```text
${CODEX_HUB_DATA}/plugins/<plugin-id>/plugin.json
```

- 默认数据目录为环境变量 `CODEX_HUB_DATA` 指向的位置（本地开发通常为仓库下的 `data/`，生产部署见 [DEPLOY.md](DEPLOY.md) 中的 `/opt/codex-hub/data`）。
- 单个 `plugin.json` 上限 **`16 KiB`（16384 字节）**，最多加载 **`64`** 个插件目录。
- 严格禁止符号链接（symlink）与路径穿越（`..`）。

你有两种方式安装插件：

1. **在界面中安装（推荐）**：打开左侧 Activity Bar ④ **Extensions** -> **精选目录 & 创作工作室**，一键安装内置精选模板，或在编辑器中粘贴 `plugin.json` -> 点击 **校验（Validate）** -> **安装（Install）**。
2. **手动落盘安装**：在 `${CODEX_HUB_DATA}/plugins/<plugin-id>/` 下放入经 CLI 校验通过的 `plugin.json`，随后在 ④ Extensions 中点击刷新即可发现。

> [!TIP]
> 每个用户的插件**全局启用 / 禁用**状态仅保存在本机前端存储（`sovrel.prefs.plugins.enabled.v1.<userId>`），停用后不会删除磁盘上的 `plugin.json`。全局启用不等于项目授权：项目扩展点还必须拥有当前不透明 `projectId` 对应的 active `PluginGrant`。

---

## 2. 清单版本与完整 `sovrel-plugin-v2` 示例

版本兼容矩阵：

| 清单版本 | 加载规则 | 项目扩展点 |
| --- | --- | --- |
| `sovrel-plugin-v1` | 原样兼容；字段语义不变 | 不支持；归一化为空数组 |
| `sovrel-plugin-v2` | 原样兼容；7 项 v1/v2 能力语义不变 | 不支持；归一化为空数组 |
| `sovrel-plugin-v3` | 新增项目扩展点、权限和版本协商 | 支持 |

旧清单无需迁移。v1/v2 清单如果声明 `requires`、`permissions`、`projectPages`、`taskFields`、`artifactTypes`、`projectQuickActions` 或任一 v3 能力，整个清单会以 `v3_feature_requires_v3_schema` 拒绝。不存在 v3 到 v2 的静默降级。

以下示例覆盖了全部 7 项声明式能力，可直接保存为 `plugin.json` 并通过 `npm run plugin:validate` 校验：

```json
{
  "schemaVersion": "sovrel-plugin-v2",
  "id": "ops-workbench-starter",
  "version": "1.0.0",
  "displayName": "Ops Workbench Starter",
  "description": "Declarative prompt templates, delegation presets, read-only status widgets, and HTTPS runbook links.",
  "entrySlot": "extensions",
  "capabilities": [
    "readonly-panel",
    "external-link",
    "quick-action",
    "prompt-templates",
    "workflow-presets",
    "status-widgets",
    "links-group"
  ],
  "panelSummary": "Use this workbench for release readiness checks, incident triage drafts, and read-only operational visibility.",
  "externalUrl": "https://status.example.com",
  "externalLabel": "Service Status Page",
  "quickAction": "open-orchestrate",
  "quickActionLabel": "Open Orchestrate",
  "promptTemplates": [
    {
      "id": "triage-regression",
      "title": "Triage Production Regression",
      "description": "Insert a structured root-cause investigation checklist into the Composer draft.",
      "category": "incident",
      "targetProvider": "any",
      "prompt": "Analyze the recent regression without making edits yet:\n1. Identify the smallest reproducing path and affected files.\n2. List candidate root causes ranked by evidence.\n3. Propose a minimal fix and verification commands."
    },
    {
      "id": "codex-security-diff",
      "title": "Security Boundary Diff Audit",
      "description": "Review changed files for auth, CSRF, path traversal, and secret hygiene.",
      "category": "review",
      "targetProvider": "codex",
      "prompt": "Audit the current git diff strictly against auth, CSRF, path-fencing, symlink safety, and output redaction requirements. Report concrete findings with file and line references."
    }
  ],
  "workflowPresets": [
    {
      "id": "pre-release-verify",
      "title": "Pre-Release Verification",
      "description": "Prefill a read-only verification delegation before tagging a release.",
      "role": "release-verifier",
      "instructions": "Run typecheck, unit tests, line-limit audit, and strict i18n audit in an isolated worktree. Summarize pass/fail evidence without pushing or merging.",
      "suggestedChecks": [
        "npm run typecheck",
        "npm test",
        "npm run check:lines",
        "npm run check:i18n"
      ]
    }
  ],
  "statusWidgets": [
    {
      "id": "hub-hosts",
      "title": "Host Fleet Health",
      "source": "host-health",
      "subtitle": "Read-only Hub telemetry summary"
    },
    {
      "id": "hub-approvals",
      "title": "Pending Approvals",
      "source": "pending-approvals",
      "subtitle": "Items waiting for human confirmation"
    }
  ],
  "links": [
    {
      "label": "Runbook Portal",
      "url": "https://runbooks.example.com/sovrel",
      "description": "Standard on-call triage procedures"
    },
    {
      "label": "Release Dashboard",
      "url": "https://releases.example.com/sovrel",
      "description": "Current rollout status and changelogs"
    }
  ]
}
```

### 2.1 最小 `sovrel-plugin-v3` 项目插件示例

该清单只使用项目扩展点；`id` 同时是稳定 namespace。

```json
{
  "schemaVersion": "sovrel-plugin-v3",
  "id": "project-quality",
  "version": "1.0.0",
  "displayName": "Project Quality",
  "description": "Declarative project page, task field, artifact type, and navigation action.",
  "entrySlot": "extensions",
  "requires": {
    "minHostApiVersion": "1.0.0",
    "contracts": {
      "project-management": 2,
      "plugin-contributions": 3
    }
  },
  "capabilities": [
    "project-pages",
    "task-fields",
    "artifact-types",
    "project-quick-actions"
  ],
  "permissions": [
    "project.page.read",
    "project.task-field.declare",
    "project.artifact-type.declare",
    "project.quick-action.invoke"
  ],
  "projectPages": [
    {
      "id": "quality-overview",
      "title": "Quality Overview",
      "description": "Read-only quality evidence summary.",
      "slot": "project-overview"
    }
  ],
  "taskFields": [
    {
      "id": "risk-level",
      "label": "Risk level",
      "description": "Project-owned risk classification.",
      "valueType": "enum",
      "enumOptions": ["low", "medium", "high"]
    }
  ],
  "artifactTypes": [
    {
      "id": "test-report",
      "title": "Test report",
      "description": "Retained test report artifact.",
      "acceptedLocatorKinds": ["file", "report"]
    }
  ],
  "projectQuickActions": [
    {
      "id": "open-quality-tasks",
      "label": "Open quality tasks",
      "action": "open-project-tasks"
    }
  ]
}
```

贡献身份统一为 `plugin:<plugin-id>/<kind>/<contribution-id>`，例如 `plugin:project-quality/task-field/risk-level`。同名贡献在不同 namespace 下仍是不同身份；重复 namespace 等同重复插件 `id`，必须全部拒绝。

---

## 3. 字段与约束速查表

### 3.1 顶层基础字段（严格白名单，未知字段将被拒绝）

| 字段 | 必填 | 版本 | 类型与约束 |
| --- | --- | --- | --- |
| `schemaVersion` | 是 | v1 / v2 / v3 | `"sovrel-plugin-v1"`、`"sovrel-plugin-v2"` 或 `"sovrel-plugin-v3"` |
| `id` | 是 | v1 / v2 / v3 | 正则 `^[a-z0-9][a-z0-9-_]{1,47}$`；同时是稳定 namespace；不可使用保留字 `sessions` / `orchestrate` / `nodes` / `extensions`；跨目录不可重复 |
| `version` | 是 | v1 / v2 / v3 | 合法 semver 字符串（如 `1.0.0`），最长 `32` 字符 |
| `displayName` | 是 | v1 / v2 / v3 | 非空字符串，最长 `64` 字符 |
| `description` | 是 | v1 / v2 / v3 | 字符串，最长 `240` 字符 |
| `entrySlot` | 是 | v1 / v2 / v3 | `"extensions"` 或 `"collab"` |
| `capabilities` | 是 | v1 / v2 / v3 | 非空去重数组；v1 仅允许前 3 项，v2 允许 7 项基础能力，v3 额外允许 4 项项目能力 |

### 3.2 能力与贡献点字段约束

| 能力 | 对应字段 | 约束明细 |
| --- | --- | --- |
| `readonly-panel` | `panelSummary?` | 可选字符串，`<= 400` 字符；纯文本展示 |
| `external-link` | `externalUrl?`, `externalLabel?` | `externalUrl` 仅允许 `https://`（`<= 512` 字符，禁止内嵌凭据）；`externalLabel <= 64` 字符 |
| `quick-action` | `quickAction?`, `quickActionLabel?` | `quickAction` 枚举：`open-sessions` \| `open-orchestrate` \| `open-nodes` \| `open-collab` \| `open-workers` \| `open-inbox` \| `open-settings`；`quickActionLabel <= 64` 字符 |
| `prompt-templates`（v2） | `promptTemplates` | 必填 `1..16` 项；每项 `{ id, title (<=80), description? (<=240), category? (<=32), prompt (<=4000), targetProvider?: 'any' \| 'codex' \| 'claude' \| 'agy' }`；同插件内 `id` 唯一 |
| `workflow-presets`（v2） | `workflowPresets` | 必填 `1..8` 项；每项 `{ id, title (<=80), description? (<=240), role (<=64), instructions (<=4000), suggestedChecks?: string[] (<=6 项, 单项 <=160) }`；同插件内 `id` 唯一 |
| `status-widgets`（v2） | `statusWidgets` | 必填 `1..4` 项；每项 `{ id, title (<=80), source: 'host-health' \| 'swarm-summary' \| 'pending-approvals' \| 'recent-delegations', subtitle? (<=160) }`；同插件内 `id` 唯一 |
| `links-group`（v2） | `links` | 必填 `1..8` 项；每项 `{ label (<=64), url (https://, <=512, 无内嵌凭据), description? (<=160) }` |

> [!NOTE]
> 所有文本字段均拒绝 C0/C1 控制字符（多行 `prompt` 与 `instructions` 允许 `\n`/`\t`），且在输出时经过脱敏防火墙过滤。

### 3.3 `sovrel-plugin-v3` 项目扩展点

| 能力 | 对应字段 | 数量 / 取值范围 | 最低权限 |
| --- | --- | --- | --- |
| `project-pages` | `projectPages` | `1..8`；`slot`: `project-overview` / `task-detail` / `artifact-detail` | `project.page.read` |
| `task-fields` | `taskFields` | `1..16`；`valueType`: `text` / `number` / `date` / `boolean` / `enum`；枚举 `1..16` 个唯一选项 | `project.task-field.declare` |
| `artifact-types` | `artifactTypes` | `1..12`；`acceptedLocatorKinds`: `file` / `url` / `diff` / `report` / `note` | `project.artifact-type.declare` |
| `project-quick-actions` | `projectQuickActions` | `1..8`；只允许固定项目导航枚举 | `project.quick-action.invoke` |

`permissions` 必须恰好覆盖已声明项目能力的最小权限集合。能力缺少权限时拒绝为 `missing_permission`；权限没有对应能力时拒绝为 `invalid_permissions`；未知权限为 `unknown_permission`。不存在 `project.write` 或任意脚本/路由/网络权限。

项目快捷操作仅允许：

```text
open-project-overview | open-project-tasks | open-project-roadmap |
open-project-okr | open-project-artifacts | open-project-settings
```

这些动作只做已认证界面导航，不自动发送、dispatch、审批、merge 或联网。

### 3.4 全局启用、项目授权与最小权限

| 事实 | 所有者 | 作用域 | 效果 |
| --- | --- | --- | --- |
| 全局启用 | 本机用户偏好 | 整个安装 | 关闭后任何项目都不展示该插件贡献 |
| 项目授权 | Hub `PluginGrant` | 单个 opaque `projectId` | active grant 仅授权它列出的权限子集 |
| 兼容性 | Host/contract 协商 | 整个 Host | 不兼容时不加载项目贡献，且不重写清单 |

二者不是同一个布尔值。仅全局启用会得到 `project_grant_missing`；仅有 grant 但全局关闭会得到 `globally_disabled`。同一 Project、插件和 namespace 出现多个 active grant 时 fail closed 为 `project_grant_conflict`，不会合并权限。

grant 的 `projectId` 是 ADR 0030 的不透明 Project UUID，不能使用项目名、目录、仓库 slug 或 Issue 编号代替。插件贡献可用还必须同时满足：清单兼容、全局启用、唯一 active grant、grant 包含贡献所需全部权限。

### 3.5 版本协商

`sovrel-plugin-v3` 的 `requires` 字段：

```json
{
  "minHostApiVersion": "1.0.0",
  "contracts": {
    "project-management": 2,
    "plugin-contributions": 3
  }
}
```

| 条件 | 结果 |
| --- | --- |
| v1/v2 清单没有 `requires` | 兼容，安全回退 |
| 要求的 `minHostApiVersion` 不高于 Host | 兼容 |
| 要求更高的 Host API | `host_version_incompatible` |
| 未知 contract | `unknown_contract` |
| contract 版本与 Host 支持版本不同 | `contract_version_incompatible` |
| `requires` 缺失、畸形或 semver 非法 | `invalid_requires` / `host_version_incompatible` |

Host API 版本是插件宿主契约版本，不是安装包版本号。清单不能携带 semver 范围表达式、依赖解析器或任意执行逻辑。不兼容 v3 不会部分启用，也不会自动降级到 v2。

### 3.6 撤销、禁用与卸载

| 操作 | 立即行为 | 数据规则 | 源文件规则 |
| --- | --- | --- | --- |
| 全局禁用 | 所有项目立即隐藏贡献 | 项目字段、成果和 grant 记录保留 | 不重写 |
| 撤销项目授权 | 立即返回 `project_grant_revoked` | grant 保留 `status: "revoked"`、时间和 revision；项目数据保留 | 不重写 |
| 重新授权 | 必须显式创建新的 active grant | 既有数据仍可读 | 不重写 |
| 卸载插件 | 仅移除受控插件包；贡献暂不可用 | 原始项目字段、成果引用和内容仍可读 | 不重写 |

撤销和卸载不会删除 Markdown 源文件、GitHub Issues、项目元数据、Run 历史或成果内容，也不会自动重写 `.sovrel/project.yaml` / `.sovrel/issues/*.md`。相同 namespace 重装后可重新接续既有贡献身份。

### 3.7 机器可读错误码

| 错误码 | 含义 |
| --- | --- |
| `v3_feature_requires_v3_schema` | v1/v2 使用了 v3 字段或能力 |
| `invalid_requires` | `requires` 缺失或不是对象 |
| `host_version_incompatible` | Host API 版本不足或版本格式非法 |
| `unknown_contract` | contract ID 未知 |
| `contract_version_incompatible` | contract 版本不匹配 |
| `unknown_permission` | 权限不在 v3 白名单 |
| `missing_permission` | 项目能力缺少最低权限 |
| `invalid_permissions` | 权限重复、冗余或格式非法 |
| `invalid_project_pages` | 项目页数量、槽位或字段非法 |
| `invalid_task_fields` | 任务字段数量、类型、枚举或 id 非法 |
| `invalid_artifact_types` | 成果类型数量、定位器或字段非法 |
| `invalid_project_quick_actions` | 快捷操作数量、动作或字段非法 |
| `duplicate_namespace` | 两个安装声明同一 namespace |
| `duplicate_contribution_id` | 两个清单声明同一完整贡献身份 |
| `project_grant_missing` | 当前项目没有 grant |
| `project_grant_revoked` | 当前项目 grant 已撤销 |
| `project_grant_conflict` | 当前项目存在多个 active grant |
| `permission_denied` | active grant 缺少所需权限 |
| `globally_disabled` | 全局启用偏好为关闭 |
| `incompatible` | Host/contract 协商失败 |

### 3.8 MCP、Skills、事件与独立服务边界

| 表面 | 插件清单边界 |
| --- | --- |
| MCP | 不能声明 MCP server、tool、连接、token 或执行能力；继续使用既有认证 MCP 配置与审批路径 |
| Skills | 不能安装、导入或调用 Skill；Skill 继续作为带来源审查的 Agent/仓库资产 |
| 事件 | 不能通过清单订阅 Gateway 事件、Webhook 或 SSE；事件消费走既有认证事件系统 |
| 独立服务 | 不能注册路由、反向代理、Host、服务映射或轮询器；服务访问继续受既有认证/路径边界约束 |
| 代码 | 禁止 `eval`、`new Function`、动态 import、`require`、`child_process`、Web Worker、WASM 或任意脚本 |
| 网络 | 默认禁止联网；仅保留既有 v1/v2 安全 HTTPS 外链展示，安装器从不下载清单 |

插件清单不能借声明绕过 Gateway 登录、项目所有权、CSRF、`fsFence`、Provider capability、人工审批、Worker review/apply 或密钥/凭据边界。

---

## 4. 内置精选插件目录（Starter Catalog）

Sovrel 内置 4 个纯静态 `sovrel-plugin-v2` 模板，零网络依赖，可直接在 ④ Extensions 一键安装或导入工作室二次编辑：

| `id` | `entrySlot` | 能力组合 | 适用场景 |
| --- | --- | --- | --- |
| `incident-runbook` | `extensions` | `readonly-panel`, `links-group`, `quick-action` | 故障排查指引、监控外链组与快速跳转 |
| `pr-review-prompts` | `extensions` | `prompt-templates` | 代码审查、安全检查与测试补齐提示词模板 |
| `release-checklist` | `extensions` | `workflow-presets`, `status-widgets`, `quick-action` | 发布核查委派预设、审批/委派状态卡与编排跳转 |
| `swarm-ops-hud` | `collab` | `status-widgets`, `quick-action`, `readonly-panel` | 协作频道只读 Swarm 与主机健康态势 HUD |

---

## 5. 使用 CLI 校验插件（`npm run plugin:validate`）

在安装或提交 `plugin.json` 前，使用内置校验器进行离线校验（与 Gateway 复用完全一致的规则）：

```bash
# 校验单个 plugin.json 文件
npm run plugin:validate -- ./my-plugin/plugin.json

# 校验包含 plugin.json 的插件目录
npm run plugin:validate -- ./my-plugin

# 输出机器可读 JSON（便于 CI 流水线解析）
npm run plugin:validate -- ./my-plugin/plugin.json --json
```

**退出码说明**：

| 退出码 | 含义 |
| --- | --- |
| `0` | 清单校验通过 |
| `1` | 文件非法（不存在、符号链接、超 `16 KiB`）、JSON 语法错误或 Schema 校验失败 |
| `2` | CLI 参数错误 |

---

## 6. 受控本地生命周期 HTTP API 速览

所有端点均需登录态（`requireUser`）；写操作受全局 CSRF 保护（`remote-secure` 模式下须携带 `x-csrf-token` 与同源 `Origin`），且永不返回本机绝对路径：

`GET /api/plugins` 的发现信封 `schemaVersion` 为 `"sovrel-plugin-v3"`，`supportedSchemas` 同时包含 v1/v2/v3；已安装的 v1/v2 清单仍原样返回。

| 端点 | 方法 | 用途 | 关键状态码 |
| --- | --- | --- | --- |
| `/api/plugins` | `GET` | 发现本地已安装插件、诊断信息与内置 `catalog` | `200`, `401` |
| `/api/plugins/validate` | `POST` | 纯内存 dry-run 校验 `{ manifest }`（不写盘） | `200`, `400`, `401`, `403` |
| `/api/plugins/install` | `POST` | 按 `{ catalogId, overwrite? }` 或 `{ manifest, overwrite? }` 原子写入本地插件目录 | `201`, `400`, `401`, `403`, `404`, `409` |
| `/api/plugins/:id` | `DELETE` | 在 `realpath` 安全围栏内删除指定插件目录 | `200`, `400`, `401`, `403`, `404` |
| `/api/plugins/control` | `GET` | 版本化槽位、能力、已安装插件、启停与项目授权摘要 | `200`, `401`, `404` |
| `/api/plugins/control/preview-install` | `POST` | 只读安装预览、冲突与 manifest digest | `200`, `400`, `401`, `403` |
| `/api/plugins/control/install` | `POST` | 摘要绑定 + 显式确认的受控安装 | `201`, `400`, `401`, `403`, `409` |
| `/api/plugins/control/:id/enable` / `disable` | `POST` | 记录当前用户对已安装插件的启停偏好 | `200`, `400`, `401`, `403`, `404` |
| `/api/plugins/control/prompt` | `GET` | 当前 schema 的 AI 创建提示词与可校验样例 | `200`, `400`, `401` |

详细请求/响应结构与错误码见 [ADR 0027 §4](adr/0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md)。

---

## 7. 安全边界 FAQ

**Q1：插件可以包含 JavaScript、TypeScript、Shell 脚本或 WASM 吗？**
不可以。Sovrel 严禁对插件目录执行 `eval`、`new Function`、动态 `import()`、`require()`、`child_process` 或 WASM 加载。所有插件均为纯 JSON 声明式清单。

**Q2：`prompt-templates` 会自动把消息发给 Agent 吗？`workflow-presets` 会自动派发 Worker 吗？**
都不会。`prompt-templates` 仅把文本填入 `Composer` / Quick Compose 草稿箱；`workflow-presets` 仅预填 `OrchestrateView` 的委派表单。是否发送、是否 dispatch、是否审查应用变更，始终由人工显式确认（[ADR 0017](adr/0017-acp-adapter-and-gateway-worker-dispatch.md)、[ADR 0019](adr/0019-worker-apply-safety.md)）。

**Q3：为什么 `http://`、`javascript:`、`file:` 链接以及目录符号链接会被拒绝？**
为防止 XSS、本地文件泄露与目录逃逸：外链强制要求无内嵌凭据的 `https://`；本地扫描、安装与卸载全部执行 `lstat` + `realpath` 围栏校验，任何符号链接都会以 `symlink_escape` 拒绝。

**Q4：插件能否读取我的密钥库、API Key、SSH 私钥或 `SecretBundle`？**
不能。插件子系统完全隔离于 OS 密钥库、`SecretBundle`（[ADR 0024](adr/0024-profile-v1-and-secret-bundle-v1-crypto.md)）、`secret.key` 与用户凭据之外；`status-widgets` 也只能绑定 4 个既有认证只读 Hub 投影，无法发起任意外部请求。

**Q5：为什么 `id` 不能命名为 `sessions`、`orchestrate`、`nodes` 或 `extensions`？**
这 4 个标识对应 `ActivityRegistry` 中不可变的内建 Activity Bar 域（`builtIn: true`），严禁被任何插件覆写或注销。

**Q6：已有的 `sovrel-plugin-v1` 插件需要立刻升级到 v2 吗？**
不需要。Gateway 100% 向下兼容 `sovrel-plugin-v1`，原有清单无需任何修改即可继续运行；仅当需要使用 `prompt-templates`、`workflow-presets`、`status-widgets` 或 `links-group` 时，才需将 `schemaVersion` 升级为 `"sovrel-plugin-v2"`。

**Q7：全局启用插件后，为什么项目扩展点仍不可见？**
全局启用只决定该安装是否展示插件。项目扩展点还要求当前不透明 Project UUID 对应的唯一 active `PluginGrant`，并且 grant 权限覆盖目标贡献。缺少授权返回 `project_grant_missing`；撤销返回 `project_grant_revoked`。

**Q8：插件清单可以声明 MCP、Skill、事件订阅或独立服务吗？**
不可以。这些表面均保持独立的产品边界与认证流程。插件清单只能声明本指南中的安全扩展点；不能借声明绕过登录、CSRF、项目所有权、路径围栏、审批、Provider capability 或网络边界。

## 8. 项目授权与声明式插槽

项目设置中的扩展管理展示全局开关、权限摘要、项目授权和禁用/卸载预览。全局偏好沿用当前用户的本地设置；项目授权保存于服务端数据库，并按用户与项目隔离。只有兼容的 v3 清单、当前用户全局启用、清单摘要匹配且授权有效时，项目贡献才显示。

| 端点 | 方法 | 请求与响应 |
| --- | --- | --- |
| `/api/projects/:id/pm/extensions` | `GET` | 返回 `projectId`、插件、诊断、冲突、授权和清单摘要；仅项目所有者可读 |
| `/api/projects/:id/pm/extensions/grants` | `POST` | `{ pluginId, permissions, manifestDigest, operationId }`，成功 `201 { grant, operationId }` |
| `/api/projects/:id/pm/extensions/grants/:grantId/revoke` | `POST` | `{ expectedRevision, operationId }`，成功 `200 { grant, operationId }` |

写操作受登录、项目所有权与 CSRF 保护。`operationId` 也可通过 `Idempotency-Key` 发送；它绑定用户、项目和完整请求。同一请求重复提交返回已记录结果，复用标识但改变请求返回 `409`。撤销采用 revision 检查；清单发生变化后必须撤销旧授权，再审阅并授权新清单，新增权限不会继承。

禁用立即隐藏贡献；卸载只移除插件安装目录，撤销记录与业务数据保留。项目视图在授权变更后刷新，执行快捷导航前重新读取授权。恢复安装且清单摘要一致时仍按保存的授权状态判断；插件升级导致摘要改变时停止展示。v1/v2 的原有全局贡献保持兼容，不获得项目插槽权限。

`examples/plugins/project-evidence/plugin.json` 是可移除的通用示例，声明概览只读页面、任务字段、成果类型及成果页导航；不会自动安装。页面只渲染文本声明，任务字段与成果类型展示声明信息，当前不提供插件字段值编辑器。快捷操作仅导航到宿主白名单页面。核心项目管理不依赖此示例，也不加载插件脚本或外部数据源。

## 9. AI 创建提示词与 Agent 控制能力（#364）

扩展页顶部提供 **复制 AI 创建提示词**。提示词由服务端基于当前 schema 常量生成，不会读取或携带本地绝对路径、密钥、Cookie、对话正文或个人配置。它包含：

- v1/v2/v3 的兼容边界、完整 manifest 字段、贡献点与权限矩阵；
- `<PROJECT_ID>` / `<EXTENSION_SLOT>` 安全占位符；
- 文件布局 `${CODEX_HUB_DATA}/plugins/<plugin-id>/plugin.json`；
- 可直接通过 `node scripts/validate-plugin.mjs <file-or-dir> --json` 的 v3 样例；
- 预览、安装、启停、卸载与项目授权生命周期；
- 禁止任意主进程代码、未声明权限、远程拉取和未知写入重放的硬边界。

### 9.1 权限矩阵

| 能力 | manifest 字段 | 最低权限 | 贡献身份 |
| --- | --- | --- | --- |
| `project-pages` | `projectPages` | `project.page.read` | `plugin:<id>/project-page/<contribution-id>` |
| `task-fields` | `taskFields` | `project.task-field.declare` | `plugin:<id>/task-field/<contribution-id>` |
| `artifact-types` | `artifactTypes` | `project.artifact-type.declare` | `plugin:<id>/artifact-type/<contribution-id>` |
| `project-quick-actions` | `projectQuickActions` | `project.quick-action.invoke` | `plugin:<id>/project-quick-action/<contribution-id>` |

基础 v1 能力（`readonly-panel`、`external-link`、`quick-action`）不需要项目权限；v2 的提示词、编排预设、态势卡与外链组也不需要项目权限。项目贡献的权限集合必须与已声明能力的最小并集完全一致。

### 9.2 控制契约

`GET /api/plugins/control[?projectId=<uuid>]` 返回 `sovrel-plugin-control-v1`：

- `slots`：`extensions` / `collab`；
- `capabilities`：能力、manifest 字段、schema、权限与贡献类型；
- `installed`：插件身份、schema/version、能力、权限、启停、digest 与贡献计数；
- `authorization`：项目模式及当前用户的 grant 摘要；
- `conflicts` / `diagnostics` / `scannedAt`。

`POST /api/plugins/control/preview-install` 只接受 `{ manifest }`，不写盘。成功返回 `canInstall`、`requiresOverwrite`、`digest`、规范化插件与冲突列表；manifest 无效时返回 `valid: false` 和结构化校验错误。

`POST /api/plugins/control/install` 只接受 `{ manifest, expectedDigest, confirmed, overwrite? }`。`expectedDigest` 必须等于预览返回的 64 位 SHA-256；`confirmed` 必须为 `true`。摘要变化返回 `409 revision_conflict`，不重放未知写入；同一插件已存在时需显式 `overwrite: true`。

`POST /api/plugins/control/<plugin-id>/enable|disable` 只更新当前登录用户对已安装插件的启停偏好。浏览器仍以本地偏好作为交互入口；加载扩展页时会读取服务端镜像以保持 Agent 查询与 UI 一致。该偏好不含密钥或执行权限。

`DELETE /api/plugins/<plugin-id>` 仍负责卸载。卸载只移除受控插件包，不删除项目字段值、成果引用、Markdown 源文件或授权历史。

### 9.3 错误与安全边界

| 错误码 | 含义 |
| --- | --- |
| `invalid_request` | 请求信封包含未知字段或缺失必填字段 |
| `validation_failed` | 字段类型/范围错误 |
| `plugin_not_found` | 启停/卸载目标未安装 |
| `project_not_found` | 授权摘要请求的项目不存在或不属于当前用户 |
| `plugin_already_exists` | 安装预览发现同名插件，需显式覆盖 |
| `duplicate_namespace` / `duplicate_contribution_id` | 插件身份冲突 |
| `revision_conflict` | 预览摘要已变化，必须重新预览 |
| `confirmation_required` | 安装缺少 `confirmed: true` |
| `enablement_limit` | 启停偏好超过 256 项上限 |

Agent 控制接口不会执行插件代码、不会读取 secret store、不会自动创建项目 grant、不会批准/派发/合并任何内容。所有写操作仍受登录态、全局 CSRF、路径围栏与 ADR 0031 项目所有权约束。
