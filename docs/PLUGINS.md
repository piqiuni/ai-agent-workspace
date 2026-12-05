# Sovrel 声明式插件开发者指南

Sovrel 插件采用 **100% 声明式 JSON 清单**（`sovrel-plugin-v1` / `sovrel-plugin-v2`）：无需打包脚本、不执行任何插件代码、不联网拉取第三方代码，即可安全扩展提示词模板、编排预设、只读态势状态卡、说明面板与受控 HTTPS 外链。

完整的架构决策、HTTP 契约与安全不变量请参阅 [ADR 0025](adr/0025-local-plugin-manifest-and-collab-channel-boundary.md) 与 [ADR 0027](adr/0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md)。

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
> 每个用户的插件**启用 / 禁用**状态仅保存在本机前端存储（`sovrel.prefs.plugins.enabled.v1.<userId>`），停用后不会删除磁盘上的 `plugin.json`。

---

## 2. 完整 `sovrel-plugin-v2` 清单示例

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

---

## 3. 字段与约束速查表

### 3.1 顶层基础字段（严格白名单，未知字段将被拒绝）

| 字段 | 必填 | 版本 | 类型与约束 |
| --- | --- | --- | --- |
| `schemaVersion` | 是 | v1 / v2 | `"sovrel-plugin-v1"` 或 `"sovrel-plugin-v2"` |
| `id` | 是 | v1 / v2 | 正则 `^[a-z0-9][a-z0-9-_]{1,47}$`；不可使用保留字 `sessions` / `orchestrate` / `nodes` / `extensions`；跨目录不可重复 |
| `version` | 是 | v1 / v2 | 合法 semver 字符串（如 `1.0.0`），最长 `32` 字符 |
| `displayName` | 是 | v1 / v2 | 非空字符串，最长 `64` 字符 |
| `description` | 是 | v1 / v2 | 字符串，最长 `240` 字符 |
| `entrySlot` | 是 | v1 / v2 | `"extensions"` 或 `"collab"` |
| `capabilities` | 是 | v1 / v2 | 非空去重数组；v1 仅允许前 3 项，v2 允许全部 7 项 |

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

| 端点 | 方法 | 用途 | 关键状态码 |
| --- | --- | --- | --- |
| `/api/plugins` | `GET` | 发现本地已安装插件、诊断信息与内置 `catalog` | `200`, `401` |
| `/api/plugins/validate` | `POST` | 纯内存 dry-run 校验 `{ manifest }`（不写盘） | `200`, `400`, `401`, `403` |
| `/api/plugins/install` | `POST` | 按 `{ catalogId, overwrite? }` 或 `{ manifest, overwrite? }` 原子写入本地插件目录 | `201`, `400`, `401`, `403`, `404`, `409` |
| `/api/plugins/:id` | `DELETE` | 在 `realpath` 安全围栏内删除指定插件目录 | `200`, `400`, `401`, `403`, `404` |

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
