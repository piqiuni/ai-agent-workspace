# ADR 0025: 本地声明式插件清单（`sovrel-plugin-v1`）与人机协作频道（`CollabRoom`）边界

- Status: Accepted
- Date: 2026-12-04
- Work package: #45
- Related ADRs: [ADR 0003a](0003a-provider-capability-and-native-slash-boundary.md), [ADR 0015](0015-cli-profile-secret-sync-boundary.md), [ADR 0016](0016-device-identity-pairing.md), [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md), [ADR 0019](0019-worker-apply-safety.md), [ADR 0023](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md), [ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)

## Context

[ADR 0023](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md) 在 48px Activity Bar 中预留了 ④ `extensions` 声明式扩展槽位与 `ActivityRegistry`，同时明确规定：**在没有专项 ADR 划定权限模型、隔离边界与消息所有权之前，不得实现插件执行沙箱或跨 Agent 协作聊天室**。

随着 AGY 原生 Swarm 只读观察（`#35`）、Gateway 托管 Codex Worker（WP8.8 / WP9）与多机编排界面逐步完善，用户出现两类合理需求：

1. **受控扩展发现**：希望在本机工作区目录下声明轻量只读扩展卡片、外链或受控快捷入口，并在前端 `ActivityRegistry` 中按本地偏好启用或隐藏，而不需要把任意未受信任代码注入 Hub 或浏览器进程。
2. **多源协作态势汇聚**：当用户同时管理 AGY Swarm 与多个 Codex Worker / 委派任务时，希望在一个统一时间线频道中按时间顺序查看最新动态并快速跳回对应会话，而不是在多个 Tab 与面板之间反复切换。

如果不预先锁死安全与编排红线，这两类需求极易演变为“任意插件 JS/Node 执行漏洞”与“违反 [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md) 的 Agent 自由群聊 / 自动互聊循环”。本 ADR 为 `#45` 确立严格、最小、可验收的架构边界。

## Decision

### 1. 本地声明式插件清单 `sovrel-plugin-v1`

#### 1.1 受控只读发现路径与扫描上限

1. Gateway 仅扫描受控本地目录：`${CODEX_HUB_DATA}/plugins/*/plugin.json`（单层子目录 `<dir>/plugin.json`）。
2. 目录不存在时返回空列表，不报错、不自动创建示例插件。
3. 路径与资源边界（fail-closed）：
   - 拒绝包含 `..`、路径分隔符、符号链接逃逸（`lstat` / `realpath` 越出 `${CODEX_HUB_DATA}/plugins`）或非普通文件的条目；
   - 扫描目录上限为 `64` 个子目录，单个 `plugin.json` 最大 `16 KiB`；超出上限或 JSON 语法/字段校验失败的条目不加载，仅输出脱敏诊断记录（目录名与错误码），绝不向浏览器暴露本机绝对路径。

#### 1.2 声明式 Schema（`sovrel-plugin-v1`）

有效 `plugin.json` 必须满足严格白名单校验（未知顶层字段或未知能力值一律拒绝）：

```json
{
  "schemaVersion": "sovrel-plugin-v1",
  "id": "team-runbook",
  "version": "1.0.0",
  "displayName": "Team Runbook",
  "description": "Read-only incident links and quick workspace jump.",
  "entrySlot": "extensions",
  "capabilities": ["readonly-panel", "external-link", "quick-action"]
}
```

字段约束：

- `schemaVersion`：固定为 `"sovrel-plugin-v1"`；
- `id`：匹配 `^[a-z0-9][a-z0-9-_]{1,47}$`，且不得与内置域 `sessions` / `orchestrate` / `nodes` / `extensions` 冲突；多个目录声明同一 `id` 时全部标记冲突并拒绝加载；
- `version`：非空 semver 字符串（最长 32 字符）；
- `displayName`：非空字符串（最长 64 字符）；
- `description`：字符串（最长 240 字符）；
- `entrySlot`：仅允许 `'extensions' | 'collab'`；
- `capabilities`：非空去重数组，元素仅允许白名单枚举：
  - `'readonly-panel'`：在对应槽位渲染受控纯文本/元数据说明卡片（无 HTML/script 注入）；
  - `'external-link'`：展示受控外链（对应可选 `externalUrl` 仅允许 `https://` 协议，强制 `rel="noopener noreferrer"`，拒绝 `javascript:` / `file:` / `data:`）；
  - `'quick-action'`：绑定受控前端导航动作（仅限白名单内置动作枚举，如跳转既定 Activity 域或打开只读视图，不接受任意 URL 模板、Shell 命令或 API 写操作）。

#### 1.3 硬安全红线（绝对禁止）

1. **严禁执行任意插件代码**：服务端与前端均不得对插件目录执行 `eval`、`new Function`、动态 `import()`、`require()`、Web Worker、WASM 加载、`child_process.spawn` 或任意脚本解释执行。
2. **严禁绕过权限与安全层**：插件不得绕过 Gateway 登录鉴权、CSRF 保护、Verified Workspace 路径校验（[ADR 0009](0009-host-path-mapping.md)）、Provider 能力门禁（[ADR 0003a](0003a-provider-capability-and-native-slash-boundary.md)）或 Tauri/OS 权限边界。
3. **严禁接触密钥库与凭据**：插件元数据、状态与本地偏好均严禁写入 OS 密钥库、`SecretBundle`（[ADR 0024](0024-profile-v1-and-secret-bundle-v1-crypto.md)）或 `secret.key`；插件发现接口也不得读取或回传任何凭据、Token 或环境变量。

#### 1.4 API 与前端 `ActivityRegistry` 集成

1. **只读发现接口**：Gateway 暴露认证只读接口 `GET /api/plugins`（无写路由、无安装/上传路由），返回 `{ schemaVersion: 'sovrel-plugin-v1', plugins: PluginManifestSummary[], diagnostics: PluginDiagnostic[] }`。
2. **`ActivityRegistry` 展示与纯本地启用开关**：
   - 前端 `ExtensionsSlotView`（基于 `web/src/views/shell/activityRegistry.ts`）展示内置域与已发现的声明式插件清单、能力徽章及脱敏诊断；
   - 用户可在界面切换单个插件的**启用 / 禁用**状态，该偏好仅存本机前端存储（`desktopBridge.storage`，键如 `sovrel.prefs.plugins.enabled.v1.<userId>`），不写服务端数据库、不触发任何后端执行；
   - 沿用 `ActivityRegistry` 内置域不变式：`builtIn: true` 域永不可被插件覆写或注销。

---

### 2. 人机协作频道（`CollabRoom`）与 ADR 0017 硬边界

#### 2.1 明确区分允许模型与禁止模型

| 维度 | 允许：`CollabRoom`（人主导的多源协作时间线频道） | 禁止：ADR 0017 越界模型（永久禁止） |
| --- | --- | --- |
| 驱动主体 | **人主导**：人查看统一时间线，手动决定下一步操作 | Agent 自主驱动、自动接力或无人值守循环互聊 |
| 读写语义 | **严格只读聚合**：仅投影既有只读事实，无广播写入口 | 向多个 Agent 广播发言、写 AGY Swarm 内部状态 |
| 跨会话路由 | **显式跳转**：一键跳回对应原生会话或 Worker Inspector，由人手动发起后续输入/引用/回注 | 后端或前端自动把 Agent A 的输出转发给 Agent B |
| 上下文边界 | 完整保留各 CLI 原生会话与 resume 语义 | 自定义跨 CLI 上下文 Handoff、隐式复制或改写上下文 |

#### 2.2 允许的数据源与投影规则

`CollabRoom` 作为只读聚合视图（经认证只读接口如 `GET /api/collab/timeline` 汇聚，或在前端整合既有只读投影），仅汇聚三类受控事实源：

1. **AGY 原生 Swarm Board（`#seq`）**：复用 `#35` 与 [ADR 0023](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md) 第 7 节只读投影与输出防火墙（含 `#seq`、发言成员、脱敏截断摘要、来源 `hostId` / `conversationId`）；
2. **Gateway 托管 Codex Worker 结构化摘要**：仅读取已归一化的 `worker-result-v1` 字段（`status`、`summary`、`changed_files` 计数、`tokens_used`、关联 `sourceHostId` / `sourceSessionId`），绝不读取或透传原始 Worker stdout；
3. **委派生命周期事件**：只读展示委派创建、人工确认 dispatch、终态完成与审查状态变化（遵循 [ADR 0019](0019-worker-apply-safety.md)，不提供自动 merge/apply）。

#### 2.3 交互与输出防火墙约束

1. **时间线与一键回跳**：条目按时间戳倒序/正序统一展示，支持按来源类型（`agy-swarm` / `codex-worker` / `delegation`）和主机筛选；每条带来源关联的条目提供**“跳转至会话”**按钮，切换到 `sessions` 域并打开对应 `(hostId, sessionId)`，后续发送完全走原生会话 Composer 与权限门禁。
2. **严格禁止自动转发**：
   - `CollabRoom` 不提供“发送到频道”输入框，不提供“转发给所有 Agent / 路由到另一 Agent”自动按钮；
   - Gateway 不得新增监听 Swarm/Worker 输出并自动调用 `sendMessage` / `agySend` / `dispatch` 的后台循环。
3. **输出防火墙**：所有时间线条目统一受条数上限（默认 `<= 100`，最大 `<= 200`）、单条摘要字符上限（`<= 512` 字符）、绝对本机路径脱敏与凭据模式过滤约束；不得暴露 SQLite 文件路径、SSH 私钥、Cookie、Token 或原始进程参数。

## Non-goals

- 不构建插件市场、在线安装器、远程代码拉取或 JS/WASM 运行时沙箱。
- 不允许插件注册后端路由、读取文件系统任意目录或接触密钥库。
- 不实现多 Agent 自由群聊室、网状自治编排、自动消息转发或自定义上下文 Handoff。
- 不为 AGY Swarm 新增写回接口或伪造 Coordinator 消息的能力。

## Consequences

- **正收益**：`#45` 可在零代码执行攻击面、零违背 [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md) 的前提下，落地本地声明式扩展发现与多源只读协作时间线，补齐 Sovrel UI v2 第 ④ 槽位闭环。
- **权衡**：本阶段插件仅支持声明式元数据与受控内置能力；若未来确需可执行扩展，必须另立独立沙箱与签名 ADR，不得在 `sovrel-plugin-v1` 上静默扩权。

## Acceptance Gates

1. **声明式发现与 fail-closed 单测**：
   - 合法 `CODEX_HUB_DATA/plugins/<dir>/plugin.json` 可被发现并返回白名单字段；
   - 路径穿越、符号链接逃逸、超大小限制、未知字段、未知能力、重复或内置保留 `id`、`javascript:` 外链均被拒绝并仅返回脱敏诊断（不含本机绝对路径）；
   - 代码静态与单测确认零 `eval` / 动态 `import()` / `child_process` 执行路径，零密钥库/凭据读写。
2. **`ActivityRegistry` 本地开关单测**：
   - 前端可展示已发现插件清单并按 `userId` 本地持久切换启用/禁用状态，内置域不可被覆盖。
3. **`CollabRoom` 只读聚合与回跳验收**：
   - 可按时间线汇聚 AGY Swarm `#seq`、Codex Worker 摘要与委派事件，并支持一键跳转回对应原生会话；
   - 无频道发言框、无自动转发逻辑、无写路由，输出经上限截断与路径/凭据脱敏。
