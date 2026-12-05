# ADR 0028: 跨主机用量统计、诚实计费、额度剩余与移动端可用性规范

- Status: Accepted
- Date: 2026-12-05
- Work package: Wave 8（`#94` / `#95` / `#96` / `#97` → `Sovrel 0.1.55`）
- Related ADRs: [ADR 0003a](0003a-provider-capability-and-native-slash-boundary.md), [ADR 0007](0007-host-telemetry.md), [ADR 0009](0009-host-path-mapping.md), [ADR 0017](0017-acp-adapter-and-gateway-worker-dispatch.md), [ADR 0018](0018-remote-entry-security-posture.md), [ADR 0022](0022-task-retry-boundary.md), [ADR 0023](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md), [ADR 0025](0025-local-plugin-manifest-and-collab-channel-boundary.md), [ADR 0027](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md)

## Context

进入 Wave 8（`Sovrel 0.1.55`）时，多主机多 Provider 日常研发暴露出四项核心缺口：

1. **用量采集过于浅层且无持久账本**：当前 `server/src/rollout.ts` 仅提取单次 `last_token_usage.input_tokens`、`model_context_window` 与 `total_token_usage.total_tokens`，未采集 6 项细分 Token、模型名与 `payload.rate_limits`；`server/src/claude/transcript.ts` 未聚合 `message.usage`；ACP 原生 `cost` 与委派 `tokens_used` 亦未统一入账，无法按主机、Provider、模型、日期与对话维度回溯。
2. **计费口径与额度剩余缺失**：不同团队混用 API 按量计费与订阅制套餐（如 Codex Plus/Pro/Team），且新模型迭代频繁；系统需要**严格诚实**地区分原生上报费用（`native`）、价目表估算费用（`estimated`）与未定价模型（`unpriced`），并同时支持 Codex 原生 5h/7d 限流窗口剩余与用户自定义月度预算额度剩余及 80%/100% 预警。
3. **缺少独立用量视图与单对话下钻**：工作台需要第 ⑤ 内置主域 `usage` 承载跨主机 KPI、额度剩余、趋势/分布图、主机下钻、对话检索与价目/预算配置，并在会话右侧 Inspector（`ArtifactPanel.tsx`）提供当前对话的实时细分 Token 与定价说明，同时为 `sovrel-plugin-v2` 扩展只读 `usage-summary` 状态卡投影。
4. **手机版存在导航不可达与可用性硬伤**：当前 `< 768px` 的 `MobileTabBar.tsx` 固定放置 `会话 / 编排 / 节点 / 审批 / 设置` 5 键，导致 **插件与协作频道（`extensions`）** 与新增的 **用量统计（`usage`）** 在手机端完全不可达；同时移动端仍需补齐 `visualViewport` 软键盘视口适配、安全区留白、输入框 `>= 16px` 防 iOS 自动缩放、`>= 44×44px` 触控热区、零横向溢出以及 Playwright 自动化验收门禁。

本 ADR 一次性锁死 SQLite 账本结构、多源采集与诚实计费公式、`/api/usage/*` HTTP API 契约、插件只读投影扩展、前端「用量统计」域契约与移动端可用性硬指标，作为 `#95`（服务端）、`#96`（前端用量域）与 `#97`（移动端修复与验收）三线并行实施的单一事实源。

## Decision

### 1. SQLite 增量账本与表结构

新增 4 张核心表，启动时由 `initializeSchema(database)`（`server/src/db/schema.ts`）幂等收敛。

> [!NOTE]
> `server/src/db/schema.ts` 当前已超过 710 行。为遵守 `AGENTS.md` 单文件 `<= 800` 行软红线，`#95` 应将以下 4 张表的 DDL 与索引封装于独立模块 `server/src/db/usageSchema.ts`（导出 `ensureUsageSchema(database)`），并由 `server/src/db/schema.ts` 的 `initializeSchema` 直接调用，确保全量测试与生产实例启动即收敛。表中用户设置表规范命名为 **`usage_user_settings`**（统一取代 Issue 摘要中的简称 `usage_settings`）。

#### 1.1 `session_usage_ledger`（会话级增量账本）

主键：`(user_id, host_id, provider, session_id)`。`host_id` 不绑定 `ON DELETE CASCADE`（与既有 `conversation_state` 一致），保留 `host_name` 快照以防移除主机后历史用量静默丢失。

```sql
CREATE TABLE IF NOT EXISTS session_usage_ledger (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy', 'delegation')),
  session_id TEXT NOT NULL,
  host_name TEXT NOT NULL DEFAULT '',
  workspace_path TEXT,
  title TEXT NOT NULL DEFAULT '',
  model TEXT,
  turn_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  native_cost_usd REAL,
  estimated_cost_usd REAL,
  cost_source TEXT NOT NULL DEFAULT 'unpriced'
    CHECK (cost_source IN ('native', 'estimated', 'unpriced')),
  started_at INTEGER,
  last_activity_at INTEGER NOT NULL,
  source_mtime_ms INTEGER NOT NULL DEFAULT 0,
  source_size INTEGER NOT NULL DEFAULT 0,
  synced_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, provider, session_id)
);

CREATE INDEX IF NOT EXISTS idx_session_usage_ledger_user_activity
  ON session_usage_ledger(user_id, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_usage_ledger_user_host
  ON session_usage_ledger(user_id, host_id, provider);
CREATE INDEX IF NOT EXISTS idx_session_usage_ledger_user_model
  ON session_usage_ledger(user_id, model);
```

字段约束：
- 所有时间戳（`started_at`、`last_activity_at`、`source_mtime_ms`、`synced_at`）均为 **UTC epoch milliseconds**。
- 所有 token 计数均为非负整数；若某 Provider 不产出某细分项（如 Claude 无独立 `reasoning_tokens`），存 `0`。
- `native_cost_usd` 与 `estimated_cost_usd` 均允许 `NULL`；三态互斥/优先关系见 §2.5。

#### 1.2 `usage_daily_buckets`（按 UTC 自然日聚合桶）

主键：`(user_id, day_utc, host_id, provider, model)`。`model` 列在模型未知时存空字符串 `''`（保证主键非空唯一），API 输出时归一化为 `model: "unknown"`。

```sql
CREATE TABLE IF NOT EXISTS usage_daily_buckets (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day_utc TEXT NOT NULL,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy', 'delegation')),
  model TEXT NOT NULL DEFAULT '',
  sessions_count INTEGER NOT NULL DEFAULT 0,
  turn_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  cached_input_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  native_cost_usd REAL NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, day_utc, host_id, provider, model)
);

CREATE INDEX IF NOT EXISTS idx_usage_daily_buckets_user_day
  ON usage_daily_buckets(user_id, day_utc);
```

**幂等聚合语义**：每次同步写入 `session_usage_ledger` 或用户修改 `usage_user_settings` 触发重算时，必须在单个 `IMMEDIATE` 事务内以 `session_usage_ledger` 为事实源按 `day_utc = strftime('%Y-%m-%d', last_activity_at / 1000, 'unixepoch')` 重建受影响日期（或该用户全量）的 `usage_daily_buckets`，禁止增量累加导致的重复计数漂移。

#### 1.3 `provider_quota_snapshots`（原生限流窗口与额度快照）

主键：`(user_id, host_id, provider, limit_id)`。

```sql
CREATE TABLE IF NOT EXISTS provider_quota_snapshots (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  host_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('codex', 'claude-code', 'agy')),
  limit_id TEXT NOT NULL,
  limit_name TEXT,
  plan_type TEXT,
  primary_used_percent REAL,
  primary_window_minutes INTEGER,
  primary_resets_at INTEGER,
  secondary_used_percent REAL,
  secondary_window_minutes INTEGER,
  secondary_resets_at INTEGER,
  credits_has_credits INTEGER,
  credits_unlimited INTEGER,
  credits_balance REAL,
  spend_control_reached INTEGER,
  sampled_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, host_id, provider, limit_id)
);

CREATE INDEX IF NOT EXISTS idx_provider_quota_snapshots_user_sampled
  ON provider_quota_snapshots(user_id, provider, sampled_at DESC);
```

约束：
- `primary_resets_at`、`secondary_resets_at`、`sampled_at` 统一归一化为 **epoch ms**（若原始 `resets_at` 为 Unix 秒 `< 100_000_000_000`，乘以 `1000`）。
- 布尔列 `credits_has_credits`、`credits_unlimited`、`spend_control_reached` 存 `0 | 1 | NULL`。
- Upsert 仅在 `excluded.sampled_at >= provider_quota_snapshots.sampled_at` 时覆盖，防止历史旧会话扫描回退较新窗口快照。

#### 1.4 `usage_user_settings`（用户价目覆盖、计费模式与预算配置）

主键：`(user_id)`。

```sql
CREATE TABLE IF NOT EXISTS usage_user_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  settings_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

`settings_json` 的精确结构契约：

```ts
export type UsageProviderId = "codex" | "claude-code" | "agy" | "delegation";
export type UsageBillingMode = "api" | "subscription";
export type UsageCostSource = "native" | "estimated" | "unpriced";

export interface UsageModelPrice {
  inputPer1M: number;       // USD / 1M uncached input tokens (>= 0)
  cachedInputPer1M: number; // USD / 1M cached read input tokens (>= 0)
  cacheWritePer1M: number;  // USD / 1M cache creation input tokens (>= 0)
  outputPer1M: number;      // USD / 1M output tokens (>= 0)
}

export interface UsageBudgetLimit {
  monthlyUsdLimit: number | null;    // null 表示未配置，否则 > 0
  monthlyTokenLimit: number | null;  // null 表示未配置，否则 > 0
  warnThresholdPercent: number;      // 默认 80，整数 1..100
}

export interface UsageBudgetsConfig {
  global: UsageBudgetLimit;
  byProvider: Partial<Record<UsageProviderId, UsageBudgetLimit>>;
}

export interface UsageUserSettings {
  pricingOverrides: Record<string, UsageModelPrice>;
  providerModes: Partial<Record<UsageProviderId, UsageBillingMode>>;
  budgets: UsageBudgetsConfig;
}
```

---

### 2. 多源采集、远端增量摘要与诚实计费规则

#### 2.1 Codex 采集扩展（`server/src/rollout.ts` & `server/src/sessions/types.ts`）

`SessionUsage` 保持 100% 向下兼容，保留既有 `used`, `peakUsed`, `size`, `totalTokens`, `steps`, `sampledAt`，新增以下可选字段：

```ts
export interface CodexRateLimitWindow {
  usedPercent: number | null;     // 0..100
  windowMinutes: number | null;   // 如 300 (5h), 10080 (7d)
  resetsAt: number | null;        // epoch ms
}

export interface CodexRateLimitsSnapshot {
  limitId: string;                // payload.rate_limits.limit_id，缺省 "codex"
  limitName: string | null;       // payload.rate_limits.limit_name
  planType: string | null;        // payload.rate_limits.plan_type
  primary: CodexRateLimitWindow | null;
  secondary: CodexRateLimitWindow | null;
  credits: {
    hasCredits: boolean | null;
    unlimited: boolean | null;
    balance: number | null;       // 数字或可解析数字字符串转有限 number
  } | null;
  spendControlReached: boolean | null;
  sampledAt: number | null;       // epoch ms
}

// 扩展 server/src/sessions/types.ts 中 SessionUsage
export interface SessionUsage {
  used: number | null;
  peakUsed?: number | null;
  size: number | null;
  totalTokens: number | null;
  steps: number;
  sampledAt: number | null;
  // Wave 8 新增（全部可选，向下兼容）
  inputTokens?: number | null;        // total_token_usage.input_tokens
  cachedInputTokens?: number | null;  // total_token_usage.cached_input_tokens
  cacheWriteTokens?: number | null;   // total_token_usage.cache_write_input_tokens
  outputTokens?: number | null;       // total_token_usage.output_tokens
  reasoningTokens?: number | null;    // total_token_usage.reasoning_output_tokens
  model?: string | null;              // 最新观测到的模型名
  rateLimits?: CodexRateLimitsSnapshot | null;
}
```

提取规则：
- `token_count` 事件解析 `payload.info.total_token_usage` 全部 6 项：`input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens`、`total_tokens`；
- 同时解析 `payload.rate_limits`（即使某条 `token_count` 缺少 `info`，只要 `rate_limits` 存在也须提取更新 `state.rateLimits`）；
- 从 `turn_context` / `session_meta` / `token_count` 记录的最新非空 `model` 更新会话模型名；
- 扫描本地 rollout 文件前先 `stat`，若 `(mtimeMs, size)` 与 `session_usage_ledger` 中记录完全一致则直接跳过（计入 `skippedUnchanged`）。

#### 2.2 Claude Code 采集扩展（`server/src/claude/transcript.ts` & `remoteScripts.ts`）

- 逐行扫描 JSONL 中含 `message.usage` 的 `assistant` 记录；
- **流式分片去重**：Claude Code JSONL 对同一条 assistant 回复可能写出多条相同 `message.id`（或 `requestId`）的进度行，累计时按 `message.id`（缺省回退 `requestId` / 行号）仅保留该消息的最终一条 `usage` 快照再求和，杜绝倍增失真；
- 字段映射：
  - `input_tokens` ← `sum(usage.input_tokens)`
  - `cache_write_tokens` ← `sum(usage.cache_creation_input_tokens)`
  - `cached_input_tokens` ← `sum(usage.cache_read_input_tokens)`
  - `output_tokens` ← `sum(usage.output_tokens)`
  - `reasoning_tokens` ← `0`
  - `total_tokens` ← `input_tokens + cached_input_tokens + cache_write_tokens + output_tokens`
  - `model` ← 最新非空 `message.model`
- `parseClaudeTranscript` 同步将聚合后的 `SessionUsage` 附加到 `SessionReadResult.usage` 返回，供前端实时消费。

#### 2.3 ACP 与 Delegations 采集规则

- **ACP（`provider: 'agy'`）**：保留 `server/src/providers/acp/types.ts` 中 `AcpUsage.cost`：当 `cost.currency.toUpperCase() === 'USD'` 且 `Number.isFinite(cost.amount)` 且 `cost.amount >= 0` 时，写入 `native_cost_usd = cost.amount` 且 `cost_source = 'native'`（原生费用优先，不被估算覆盖）；若无原生 USD 费用，则按模型名走估算或标 `unpriced`。
- **Delegations**：从 SQLite 既有 `delegation_review_controllers.tokens_used`（与 `delegation_runtime_runs` 结果中的用量元数据）提取委派消耗，按 `session_id = "delegation:<review_id|execution_id>"`、`provider = 'delegation'` 入账；若某委派已对应独立扫描到的 Codex/Claude 会话，只统计控制器侧未覆盖的增量或按 `provider = 'delegation'` 单独区分，严禁重复计入同一会话。

#### 2.4 远端 SSH / Agent 主机增量同步约束

- **严禁全量拉取大 JSONL**：远端 SSH 主机同步通过 `runRemote` 执行有界 Python3 摘要脚本（单主机单次执行超时 `<= 30_000 ms`，`follow_symlinks=False` 拒绝符号链接逃逸，单主机文件数与候选数遵循与 `REMOTE_SCAN` 同级硬上限）。
- **增量游标下推**：Gateway 将该主机既有 `session_usage_ledger` 的 `{ [sessionId]: [sourceMtimeMs, sourceSize] }` 摘要表通过 **stdin JSON** 传给远端脚本；远端脚本先 `stat`，未变更会话直接计数 `skippedUnchanged` 不开文件；变更会话仅在远端本机完成抽取并回传单会话几百字节摘要 JSON（Codex 从文件尾部有界读取定位最新 `token_count` + `rate_limits` + `model`；Claude 在远端逐行流式去重汇总 `message.usage`）。
- **严禁泄露凭据与未脱敏绝对路径**：
  - 远端摘要脚本**严禁**回传对话消息正文、工具输出、环境变量、Token 或私钥；
  - API 返回给前端前，所有文本（`title`、`hostName`、`warnings`）经服务端脱敏器清洗；`workspaceLabel` 仅返回脱敏工作区基名/逻辑项目名，**严禁向浏览器响应未脱敏的本机或远端绝对路径**（严格遵守 [ADR 0009](0009-host-path-mapping.md)、[ADR 0018](0018-remote-entry-security-posture.md) 与 [ADR 0027](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md)）。

#### 2.5 诚实计费模型与额度剩余双来源口径

1. **计费来源三态（绝不伪造单价）**：
   - `native`：存在 Provider 原生 USD 费用（`native_cost_usd !== null`）；
   - `estimated`：无原生费用，但模型命中用户 `pricingOverrides` 或内置主流模型价目表（`estimated_cost_usd !== null`）；
   - `unpriced`：无原生费用且未命中任何价目规则（或模型为空），此时 `native_cost_usd = null` 且 `estimated_cost_usd = null`；**严禁回退到虚构默认单价或把未定价记录当作 $0 免费**。聚合结果必须显式暴露 `unpricedTokens` 与 `unpricedSessions`。
2. **价目匹配优先级**（输入模型名先 `trim().toLowerCase()`）：
   1. 用户 `pricingOverrides` 精确匹配；
   2. 用户 `pricingOverrides` 最长前缀匹配；
   3. 内置默认价目表精确匹配；
   4. 内置默认价目表最长前缀匹配（自动识别日期后缀如 `-20250929`）；
   5. 未命中 → `unpriced`。
3. **内置主流模型价目表基线**（只读暴露于 `GET /api/usage/settings` 的 `defaultPricing`，单位 USD / 1M tokens；若官方调价用户可通过 `pricingOverrides` 无损覆写）：
   - OpenAI / Codex 系列：`gpt-5.2`、`gpt-5.1`、`gpt-5`、`gpt-5-codex`、`gpt-5-mini`、`gpt-5-nano`、`o3`、`o4-mini`、`gpt-4.1`、`gpt-4.1-mini`、`gpt-4o`；
   - Anthropic / Claude 系列：`claude-opus-4-1`、`claude-opus-4`、`claude-sonnet-4-5`、`claude-sonnet-4`、`claude-3-7-sonnet`、`claude-3-5-sonnet`、`claude-haiku-4-5`、`claude-3-5-haiku`；
   - Google / Gemini 系列：`gemini-2.5-pro`、`gemini-2.5-flash`。
4. **跨 Provider 输入 Token 口径归一化公式**：
   - **Codex（OpenAI 口径）**：`input_tokens` 包含 `cached_input_tokens`，`output_tokens` 包含 `reasoning_tokens`：
     `uncachedInput = Math.max(0, input_tokens - cached_input_tokens)`；
   - **Claude Code（Anthropic 口径）**：`input_tokens` 为未命中缓存的新增输入，与 `cached_input_tokens`、`cache_write_tokens` 互斥：
     `uncachedInput = input_tokens`；
   - **其他 Provider（`agy` / `delegation`）**：`uncachedInput = Math.max(0, input_tokens - cached_input_tokens)`；
   - **统一估算费用公式**：
     ```
     estimated_cost_usd = (
       uncachedInput      * price.inputPer1M +
       cached_input_tokens * price.cachedInputPer1M +
       cache_write_tokens  * price.cacheWritePer1M +
       output_tokens       * price.outputPer1M
     ) / 1_000_000
     ```
   - **缓存命中率公式**：
     `totalInputBasis = uncachedInput + cached_input_tokens + cache_write_tokens`；
     若 `totalInputBasis === 0` 则 `cacheHitRate = null`，否则 `cached_input_tokens / totalInputBasis`（范围 `0..1`）。
5. **订阅制透明标注**：
   - 当某 Provider 配置为 `providerModes[provider] === 'subscription'`，或未显式配置但 Codex 快照观测到付费订阅 `plan_type`（如 `plus` / `pro` / `team` / `enterprise`）时，输出 `billingMode: 'subscription'`；
   - UI 与导出必须明确标示 **“API 等效估算成本（Estimated API-equivalent）”**，不得呈现为实际按量扣费账单。
6. **额度剩余双来源标识**：
   - `source: 'native-rate-limit'`：源自 `provider_quota_snapshots`（如 Codex 5h/7d 限流窗口，`remainingPercent = clamp(100 - usedPercent, 0, 100)`，含 `resetsAt`、`credits`、`planType`、`spendControlReached`）；
   - `source: 'user-budget'`：源自 `usage_user_settings.budgets`，按当前 **UTC 自然月**（`YYYY-MM-01T00:00:00Z` 至今）聚合该用户账本，分别计算 USD 与 Token 的已用、剩余与使用率；
   - 预算状态判定（取 USD 使用率与 Token 使用率中的较大值 `usedPercent`）：
     - 未设置任何上限 → `status: 'unconfigured'`；
     - `usedPercent >= 100` → `status: 'exceeded'`；
     - `usedPercent >= warnThresholdPercent`（默认 `80`）→ `status: 'warn'`；
     - 其余 → `status: 'ok'`。

---

### 3. 精确 HTTP API 契约（`/api/usage/*`）与插件扩展

所有 `/api/usage/*` 路由挂载于独立路由器 `server/src/routes/usage.ts`（在 `server/src/index.ts` 挂载到 `/api/usage`），强制遵守以下公共不变量：

- **鉴权**：全量路由挂载 `requireUser`（未登录返回 `401 { error: "unauthenticated" }`），严格按 `req.user.id` 租户隔离；
- **缓存**：全量响应设置 `Cache-Control: no-store`；
- **CSRF**：写路由（`POST /api/usage/sync`、`PUT /api/usage/settings`）受全局 `csrfProtection`（`server/src/csrf.ts`）保护，`remote-secure` 模式下缺失或非法 `Origin` / `x-csrf-token` 返回 `403`；
- **范围参数**：`range` 仅允许 `'today' | '7d' | '30d' | 'all'`（缺省 `'7d'`，非法值返回 `400 { error, code: "invalid_range" }`）：
  - `'today'`：当前 UTC 自然日 `00:00:00Z` 至今；
  - `'7d'`：含今日在内的最近 7 个 UTC 自然日；
  - `'30d'`：含今日在内的最近 30 个 UTC 自然日；
  - `'all'`：全部历史账本。

#### 3.1 `GET /api/usage/overview`

- Query：`?range=today|7d|30d|all&hostId=&provider=&model=`（`hostId` / `provider` / `model` 均为可选过滤参数）。
- Response `200 OK`：

```ts
export type UsageRange = "today" | "7d" | "30d" | "all";

export interface UsageTokenTotals {
  sessionsCount: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;     // 0..1 或 null
  nativeCostUsd: number;           // 仅汇总 native 行
  estimatedCostUsd: number;        // 仅汇总 estimated 行
  totalKnownCostUsd: number;       // nativeCostUsd + estimatedCostUsd
  unpricedTokens: number;          // cost_source === 'unpriced' 的总 tokens
  unpricedSessions: number;        // cost_source === 'unpriced' 的会话数
}

export interface UsageDailyPoint {
  dayUtc: string;                  // YYYY-MM-DD
  sessionsCount: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
}

export interface UsageModelBreakdown {
  model: string;                   // 未知模型归一化为 "unknown"
  provider: UsageProviderId;
  sessionsCount: number;
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  costSource: UsageCostSource;     // 主导来源：存在 native 则 'native'，否则 estimated / unpriced
}

export interface UsageProviderBreakdown {
  provider: UsageProviderId;
  billingMode: UsageBillingMode;
  sessionsCount: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  unpricedTokens: number;
  unpricedSessions: number;
}

export interface UsageCostBreakdown {
  nativeUsd: number;
  estimatedApiUsd: number;           // billingMode === 'api' 的估算费用
  estimatedSubscriptionUsd: number;  // billingMode === 'subscription' 的 API 等效估算费用
  totalKnownUsd: number;
  unpricedTokens: number;
  unpricedSessions: number;
}

export interface UsageQuotaWindowView {
  usedPercent: number | null;
  remainingPercent: number | null;   // clamp(100 - usedPercent, 0, 100)
  windowMinutes: number | null;
  resetsAt: number | null;           // epoch ms
}

export interface UsageQuotaItem {
  source: "native-rate-limit";
  hostId: string;
  hostName: string;
  provider: "codex" | "claude-code" | "agy";
  limitId: string;
  limitName: string | null;
  planType: string | null;
  primary: UsageQuotaWindowView | null;
  secondary: UsageQuotaWindowView | null;
  credits: {
    hasCredits: boolean | null;
    unlimited: boolean | null;
    balance: number | null;
  } | null;
  spendControlReached: boolean | null;
  sampledAt: number;
}

export interface UsageBudgetStatus {
  source: "user-budget";
  scope: "global" | UsageProviderId;
  monthUtc: string;                  // YYYY-MM
  billingMode: UsageBillingMode | "mixed";
  monthlyUsdLimit: number | null;
  monthlyTokenLimit: number | null;
  warnThresholdPercent: number;
  usedUsd: number;
  remainingUsd: number | null;
  usdUsedPercent: number | null;
  usedTokens: number;
  remainingTokens: number | null;
  tokenUsedPercent: number | null;
  status: "ok" | "warn" | "exceeded" | "unconfigured";
}

export interface UsageSyncMeta {
  lastSyncedAt: number | null;
  hostsSynced: number;
  hostsTotal: number;
  stale: boolean;                    // 距上次同步超过 5 分钟或从未同步
}

export interface UsageOverviewResponse {
  range: UsageRange;
  generatedAt: number;
  totals: UsageTokenTotals;
  daily: UsageDailyPoint[];
  byModel: UsageModelBreakdown[];
  byProvider: UsageProviderBreakdown[];
  byCost: UsageCostBreakdown;
  quotas: UsageQuotaItem[];
  budgets: UsageBudgetStatus[];      // 首项恒为 scope: 'global'，后跟已配置或有消耗的各 provider
  syncMeta: UsageSyncMeta;
}
```

#### 3.2 `GET /api/usage/hosts`

- Query：`?range=today|7d|30d|all`
- Response `200 OK`：

```ts
export interface UsageHostRow {
  hostId: string;
  hostName: string;
  hostKind: "local" | "ssh" | "agent" | "unknown";
  enabled: boolean;
  providers: UsageProviderId[];
  sessionsCount: number;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number;
  estimatedCostUsd: number;
  totalKnownCostUsd: number;
  unpricedSessions: number;
  lastActivityAt: number | null;
  lastSyncedAt: number | null;
}

export interface UsageHostsResponse {
  range: UsageRange;
  hosts: UsageHostRow[];
}
```

#### 3.3 `GET /api/usage/sessions`

- Query：`?range=today|7d|30d|all&hostId=&provider=&model=&q=&sort=cost|tokens|recent|cacheHit&limit=50&offset=0`
  - `sort` 仅允许 `'cost' | 'tokens' | 'recent' | 'cacheHit'`（缺省 `'recent'`，非法返回 `400 { error, code: "invalid_sort" }`）；
  - `limit` 整数 `1..200`（缺省 `50`），`offset` 非负整数（缺省 `0`）。
- Response `200 OK`：

```ts
export interface UsageSessionRow {
  hostId: string;
  hostName: string;
  provider: UsageProviderId;
  sessionId: string;
  title: string;
  workspaceLabel: string | null;   // 脱敏工作区基名，不含本机/远端绝对路径
  model: string | null;
  turnCount: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cacheHitRate: number | null;
  nativeCostUsd: number | null;
  estimatedCostUsd: number | null;
  displayCostUsd: number | null;   // nativeCostUsd ?? estimatedCostUsd ?? null
  costSource: UsageCostSource;
  billingMode: UsageBillingMode;
  startedAt: number | null;
  lastActivityAt: number;
  syncedAt: number;
}

export interface UsageSessionsResponse {
  range: UsageRange;
  total: number;
  sessions: UsageSessionRow[];
}
```

#### 3.4 `GET /api/usage/session/:hostId/:sessionId`

供会话右侧 Inspector 卡片实时查询单对话细分 Token、估算费用与定价来源。当会话存在最新本地/在线摘要时优先刷新并回写账本，否则返回账本最新行；若找不到记录返回 `404 { error: "Session usage not found", code: "usage_session_not_found" }`。

- Response `200 OK`：

```ts
export interface UsageSessionDetailResponse {
  session: UsageSessionRow;
  contextWindow: {
    used: number | null;
    peakUsed: number | null;
    size: number | null;
  } | null;
  pricingApplied: {
    matchedRule: string | null;    // 命中的模型键或 null
    source: "override" | "builtin" | "native" | "none";
    price: UsageModelPrice | null;
  };
  sampledAt: number;
}
```

#### 3.5 `POST /api/usage/sync`

- Request Body（可选 JSON 对象）：`{ hostIds?: string[] }`（严格白名单校验，未知字段返回 `400 { error, code: "invalid_request" }`；非当前用户的主机 ID 返回 `400 { error, code: "unknown_host" }`）。
- 并发保护：同一 `userId` 若已有同步任务进行中，后续请求等待并共享当次结果，避免并发 SSH 扫描风暴。
- Response `200 OK`：

```ts
export interface UsageSyncWarning {
  hostId: string;
  hostName: string;
  code: "host_disabled" | "host_unreachable" | "timeout" | "partial_scan" | "unsupported_host";
  message: string;                 // 脱敏可读消息，不含绝对路径或凭据
}

export interface UsageSyncResponse {
  syncedHosts: number;
  updatedSessions: number;
  skippedUnchanged: number;
  syncedAt: number;
  warnings: UsageSyncWarning[];
}
```

#### 3.6 `GET /api/usage/settings` 与 `PUT /api/usage/settings`

- `GET /api/usage/settings` Response `200 OK`：

```ts
export interface UsagePricingCatalogEntry {
  model: string;
  provider: UsageProviderId;
  price: UsageModelPrice;
}

export interface UsageSettingsResponse {
  settings: UsageUserSettings;
  defaultPricing: UsagePricingCatalogEntry[]; // 内置只读价目表
  updatedAt: number | null;
}
```

- `PUT /api/usage/settings` Request Body：`UsageUserSettings`（严格白名单校验：`pricingOverrides` 最多 128 项，键长 `1..128`，单价均为 `0 <= v <= 10000` 有限数值；`providerModes` 键限于 `UsageProviderId`，值限于 `'api' | 'subscription'`；`budgets` 各上限为 `null` 或 `> 0` 有限数值，`warnThresholdPercent` 为 `1..100` 整数；非法返回 `400 { error, code: "invalid_settings" }`）。
- 落盘后在同一事务内重算该用户 `session_usage_ledger` 的 `estimated_cost_usd` / `cost_source`（不动 `native` 行）并刷新 `usage_daily_buckets`。
- `PUT /api/usage/settings` Response `200 OK`：`UsageSettingsResponse & { recalculatedSessions: number }`。

#### 3.7 `sovrel-plugin-v2` 插件投影向下兼容扩展

对 [ADR 0027](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md) 做严格向下兼容的增量扩展：

1. `PluginStatusWidgetSource`（`server/src/plugins/types.ts`、`server/src/plugins/schema.ts`、`web/src/lib/api/types/plugins.ts`）新增第 5 个只读枚举值 **`'usage-summary'`**：
   ```ts
   export type PluginStatusWidgetSource =
     | "host-health"
     | "swarm-summary"
     | "pending-approvals"
     | "recent-delegations"
     | "usage-summary";
   ```
2. `RESERVED_PLUGIN_IDS`（`server/src/plugins/schema.ts`）补充新增内置域 `'usage'`（`["sessions", "orchestrate", "nodes", "extensions", "usage"]`），确保任何插件不可与第 ⑤ 内置域冲突。
3. 前端 `StatusWidgetsGrid.tsx` 消费 `'usage-summary'` 时仅发起只读 `GET /api/usage/overview?range=7d`，展示 7 日总 Token、已知费用（含 API 等效标注）与最高额度/预算预警状态，零写操作、零外链。

---

### 4. 前端「用量统计」独立域与单对话 Inspector 契约（供 `#96` 对齐）

1. **Activity Bar 第 ⑤ 内置域 `usage`**：
   - `web/src/views/shell/activityRegistry.ts`：
     - `BuiltInActivityId` 扩展为 `'sessions' | 'orchestrate' | 'nodes' | 'extensions' | 'usage'`；
     - `BUILT_IN_ACTIVITY_IDS` 与 `BUILT_IN_ACTIVITIES` 依次追加第 5 项：`{ id: 'usage', icon: BarChart3, order: 50, labelKey: 'shell.activity.usage', shortLabelKey: 'shell.activity.usageShort', descriptionKey: 'shell.activity.usageDesc', builtIn: true }`；
     - 既有 `ActivityBar.tsx` 的 `resolveActivityShortcutIndex` 自动将其绑定为 **`Alt+5`**。
   - **强制独立懒加载**：`ActivityCanvasHost.tsx` 在 `activeActivity === 'usage'` 分支必须通过 `LazyPanel` 动态 `import('../usage/UsageAnalyticsView')`，严禁在主入口静态导入，保证首屏主 chunk 体积零膨胀。
   - **样式与 i18n**：新增样式归入独立文件（如 `web/src/styles/components/38-usage-analytics.css`），100% 复用 `theme.css` 语义 CSS 变量，零硬编码字面色值；全部新增可见文本纳入中英双语 i18n（`npm run check:i18n` 0 findings）。
2. **`UsageAnalyticsView` 信息架构**：
   - **控制栏**：范围切换（`今天 / 7天 / 30天 / 全部`）、主机/Provider/模型筛选、手动「同步用量」按钮（触发 `POST /api/usage/sync` 并展示上次同步时间与脱敏警告）；
   - **顶部「额度剩余」总览条**：
     - 渲染所有 `quotas`（`source: 'native-rate-limit'`）：展示 `planType`、5h/7d 剩余百分比进度条、重置倒计时、`credits` 与 `spendControlReached` 徽章；
     - 渲染 `budgets`（`source: 'user-budget'`）：展示全局与分 Provider 月度预算剩余、80%（`--warn-*`）与 100%（`--danger-*`）预警徽章，并在未配置时提供打开设置面板入口；
   - **KPI 与可视化图表区**（纯轻量 SVG / CSS，不引入重型图表依赖）：
     - KPI 卡片：总 Tokens（附输入/缓存/输出细分）、缓存命中率、费用总计（清晰标注 `native` / `API 等效估算`）、未定价提醒（`unpricedSessions > 0` 时显式告警）；
     - 每日趋势图（`daily`，支持 Tokens / Cost 切换）、模型分布图（`byModel`）、计费来源/Provider 分布图（`byCost` / `byProvider`）；
   - **按主机下钻区**（`GET /api/usage/hosts`）：展示各本地/SSH/Agent 主机消耗与同步状态，点击主机可一键筛选下钻；
   - **按对话明细表**（`GET /api/usage/sessions`）：支持关键词搜索 `q`、排序切换 `cost | tokens | recent | cacheHit` 与分页；点击会话行调用 `onOpenSession(hostId, sessionId)` 直接跳回原生会话；
   - **价目与预算配置面板**（`GET/PUT /api/usage/settings`）：查看内置只读 `defaultPricing`、编辑/重置 `pricingOverrides`、切换各 Provider `api | subscription`、设置全局与分 Provider 月度 USD/Token 上限与预警阈值。
3. **单对话右侧 Inspector 卡片**：
   - 在 `web/src/components/ArtifactPanel.tsx` 会话概览下方挂载 `SessionUsageInspectorCard`；
   - 请求 `GET /api/usage/session/:hostId/:sessionId`（配合实时 `SessionUsage` 上下文窗口占用），展示 6 项细分 Token、缓存命中率、诚实计费来源徽章（`native` / `estimated (API-equivalent)` / `unpriced`）与命中单价规则，并提供跳转至「用量统计」域的快捷链接。

---

### 5. 手机版可用性硬契约与自动化验收门禁（供 `#97` 对齐）

#### 5.1 `< 768px` 底部 5 键导航 + `MobileMoreSheet` 抽屉

1. **5 键底栏（`web/src/views/shell/MobileTabBar.tsx`）**：
   - 保持 5 列等宽布局：`会话 (sessions)` / `编排 (orchestrate)` / `节点 (nodes)` / `审批 (inbox)` / `更多 (more)`；
   - 第 5 键由原 `settings` 升级为 `more`（`data-mobile-tab="more"`，`aria-haspopup="dialog"`，`aria-expanded={moreOpen}`）；
   - 高亮规则：当 `moreOpen === true`、`settingsOpen === true` 或 `activeActivity` 属于收纳域（`'usage'` / `'extensions'`）时，`more` 键呈现激活态（`is-active`）。
2. **`MobileMoreSheet` 底部抽屉（`web/src/views/shell/MobileMoreSheet.tsx`）**：
   - 以 `role="dialog"`、`aria-modal="true"`、`data-testid="mobile-more-sheet"` 挂载于 `ActivityShell` 根层（遮罩点击可关闭）；
   - 清晰收纳 3 个核心入口（每项最小高度 `>= 48px`，含图标、标题与简短描述，当前所在域显示激活态标记）：
     1. **用量统计**（`data-mobile-more-item="usage"`）→ 切换至 `usage` 域并关闭抽屉；
     2. **插件与协作频道**（`data-mobile-more-item="extensions"`）→ 切换至 `extensions` 域并关闭抽屉（彻底修复手机端不可达问题）；
     3. **设置**（`data-mobile-more-item="settings"`）→ 打开设置模态并关闭抽屉；
   - **键盘与焦点管理**：支持 `Escape` 关闭、遮罩点击关闭与显式关闭按钮（`>= 44×44px`）；打开时焦点进入抽屉首项，关闭时焦点归还触发按钮；
   - **桌面端零回归**：`>= 768px` 仍显示左侧 48px `ActivityBar`（含全部 5 个内置域 + 审批 + 设置），不显示底栏与 `MobileMoreSheet`。

#### 5.2 移动端视口、软键盘、安全区、防缩放与溢出硬指标

1. **软键盘动态视口变量**：
   - 应用启动时挂载 `visualViewport` 同步器（如 `web/src/lib/mobileViewport.ts`），在 `visualViewport` 的 `resize` / `scroll` 与 `window.resize` 时更新 `:root` CSS 变量：
     - `--mobile-vh: ${Math.round(vv.height)}px`（无 `visualViewport` 时回退 `100dvh`）；
     - `--mobile-kb-inset: ${Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop))}px`；
   - `< 768px` 下 `.activity-shell` 使用 `height: var(--mobile-vh, 100dvh)` 且 `min-height: 0`；当软键盘弹起（如 `data-mobile-keyboard="open"` 或 `--mobile-kb-inset > 100px`）时，隐藏或压缩底部 `MobileTabBar` 占用并保留输入区可见，避免 Composer 与发送按钮被软键盘遮挡。
2. **全面屏安全区**：
   - `web/index.html` 维持 `viewport-fit=cover`；
   - `.mobile-tab-bar`、`.mobile-more-sheet`、`.composer-zone` 及移动端全屏弹窗底部统一应用 `env(safe-area-inset-bottom)` 留白。
3. **防 iOS 聚焦自动缩放**：
   - `< 768px` 下所有可聚焦表单输入控件（`input`、`textarea`、`select`，排除 `checkbox` / `radio` / `range`）计算字体大小严格满足 **`font-size >= 16px`**。
4. **触控热区下限**：
   - `< 768px` 及 `(pointer: coarse)` 下，所有主交互按钮（底栏 5 键、更多抽屉项、移动端顶栏菜单/返回/关闭按钮、Composer 主动作与发送按钮、弹窗主按钮）渲染尺寸严格满足 **`width >= 44px` 且 `height >= 44px`**（含既有 `.mobile-menu` 从 34px 修复至 `>= 44px`）。
5. **全页面零横向溢出**：
   - 手机视口下所有主域与弹窗必须满足 `document.documentElement.scrollWidth <= window.innerWidth + 1`；宽数据表或长代码段在局部滚动容器内处理 `overflow-x: auto`，严禁撑宽文档根元素。

#### 5.3 自动化移动验收门禁（`scripts/smoke-mobile-usability.mjs`）

作为 Wave 8 唯一新增的移动端端到端验收门禁，使用 Playwright 在两个标准移动设备配置下执行（均启用 `hasTouch: true`、`isMobile: true`）：

- **Profile A（iPhone 14）**：`390×844`，`deviceScaleFactor: 3`
- **Profile B（Android 主流屏）**：`360×800`，`deviceScaleFactor: 2`

强制校验项（任一项失败即返回非零退出码）：

1. **PWA 就绪校验**：`GET /manifest.webmanifest`（HTTP 200，含合法 `name`、`start_url`、`icons`）与 `GET /sw.js`（HTTP 200，JS MIME），页面 `<head>` 含 `viewport-fit=cover` 与 manifest link；
2. **全路由可达校验**：依次通过真实触控点击遍历 `会话` → `编排` → `节点` → `审批` → `更多抽屉` → `用量统计` → `更多抽屉` → `插件与协作频道` → `更多抽屉` → `设置`，并验证 `Escape` 与遮罩点击可关闭 `MobileMoreSheet` 且焦点回落；
3. **全视图零横向溢出**：在每个切换后的主域与弹窗状态下断言 `document.documentElement.scrollWidth <= window.innerWidth + 1`；
4. **触控热区校验**：断言底栏 5 键、抽屉全部条目、顶栏主按钮及 Composer 主动作按钮均满足 `width >= 44 && height >= 44`；
5. **输入框字体防缩放**：断言各可见输入控件 `parseFloat(getComputedStyle(el).fontSize) >= 16`；
6. **软键盘视口变量响应**：断言 `--mobile-vh` 已写入且有效；在测试上下文派发 `visualViewport` 高度收缩事件后断言 `--mobile-vh` 同步收缩、`--mobile-kb-inset > 0` 且当前 Composer 仍位于可视区；
7. **安全区留白样式校验**：断言底栏与更多抽屉样式规则包含 `safe-area-inset-bottom`；
8. **截图留证**：输出关键界面截图至临时目录（不纳入版本库），便于人工复核。

---

### 6. Wave 8 并行文件所有权矩阵

为保障 `#95` / `#96` / `#97` 三线在独立 worktree 中零冲突并行推进，锁定以下文件归属边界：

| Issue | 角色 | 核心文件所有权 | 公共边界约定 |
| --- | --- | --- | --- |
| `#94` | 架构规范 | `docs/adr/0028-usage-analytics-quota-and-mobile-usability.md` | 仅文档，不改业务代码 |
| `#95` | 服务端引擎与 API | `server/src/db/usageSchema.ts`, `server/src/db/schema.ts`, `server/src/rollout.ts`, `server/src/sessions/types.ts`, `server/src/claude/*`, `server/src/usage/*`, `server/src/routes/usage.ts`, `server/src/index.ts`, `server/src/plugins/{types,schema}.ts`, `server/test/*` | 严格按 §1–§3 契约暴露路由与类型 |
| `#96` | 前端用量域与 Inspector | `web/src/lib/api/{usage.ts,types/usage.ts,types/plugins.ts}`, `web/src/views/usage/*`, `web/src/views/shell/{activityRegistry.ts,ActivityCanvasHost.tsx}`, `web/src/views/shell/extensions/{StatusWidgetsGrid.tsx,pluginLabels.ts}`, `web/src/components/{ArtifactPanel.tsx,SessionUsageInspectorCard.tsx}`, `web/src/styles/components/38-usage-analytics.css`, `web/src/i18n/locales/{zh-CN,en-US}/usage.ts` | 新增独立 `usage` i18n 模块，最小化触碰 `shell.ts` |
| `#97` | 移动端修复与验收 | `web/src/views/shell/{MobileTabBar.tsx,MobileMoreSheet.tsx,ActivityShell.tsx}`, `web/src/lib/mobileViewport.ts`, `web/src/styles/components/{22a-responsive-breakpoints.css,31-activity-shell.css}`, `scripts/smoke-mobile-usability.mjs` | 仅在 `shell.ts` 追加 `mobileMore.*` 键，不改动 `UsageAnalyticsView` 与桌面 `ActivityBar` |

## Non-goals

- 不自动从互联网抓取或轮询第三方云厂商实时价目表（保持离线可控，内置基线 + 用户显式 `pricingOverrides`）。
- 不为未命中价目表的未知模型虚构默认单价或强制折算为 $0。
- 不通过 SSH 拉取远端完整 JSONL 对话日志，不在用量接口中返回对话正文或未脱敏绝对路径。
- 不在 `usage` 域引入自动账单结算、自动停机阻断会话或自动重放写操作（遵循 [ADR 0022](0022-task-retry-boundary.md)）。
- 不改变桌面端（`>= 768px`）左侧 48px `ActivityBar` 与 `sessionsSurface` keep-alive 架构。

## Consequences

- **正收益**：
  - `#95` / `#96` / `#97` 共享单一、精确、无歧义的 SQLite Schema、JSON 契约、定价公式与移动端验收门禁，可直接并行落地并一次联调通过；
  - 跨主机（本地 + SSH + Agent）与多 Provider（Codex / Claude Code / ACP / Delegations）形成统一增量账本，且带宽开销仅为每变更会话数百字节；
  - 诚实计费三态与双来源额度剩余让订阅用户与 API 用户都能直观掌控消耗与限流风险，彻底消除虚假费用数字；
  - 手机端通过 5 键底栏 + `MobileMoreSheet` + 视口/触控/防缩放修复与 Playwright 自动化门禁，正式达到日常可用水准。
- **权衡**：
  - 历史跨天长会话按 `last_activity_at` 归入 UTC 日桶以保证单文件扫描简单与幂等，而非为每条消息建明细行（避免 SQLite 体积按消息数爆炸）；若未来需要消息级按日精确拆分，可在不破坏现有 API 的前提下增量扩展账本表。

## Acceptance Gates

1. **ADR 自身门禁（`#94`）**：
   - `npm run check:lines` 与 `npm run check:i18n` 0 findings；
   - 4 张表结构、采集与诚实计费公式、`/api/usage/*` 全部 7 个端点、`usage-summary` 投影扩展、第 ⑤ 域与手机版 5 键 + 更多抽屉 + 移动验收脚本契约均零歧义锁死。
2. **服务端门禁（`#95`）**：
   - 4 张表迁移幂等；Codex 6 项 Token + `rate_limits`、Claude `message.usage`（含分片去重）、ACP `native` 费用、Delegations 及远端增量摘要单测全绿；
   - `native | estimated | unpriced` 三态与 `native-rate-limit` / `user-budget`（80%/100%）计算单测全绿；
   - `/api/usage/*` 全量验证 `requireUser`、`Cache-Control: no-store`、租户隔离与 `remote-secure` CSRF 防护；`PluginStatusWidgetSource` 接受 `'usage-summary'`。
3. **前端用量域门禁（`#96`）**：
   - Activity Bar 第 ⑤ 域 `usage`（`Alt+5`）独立懒加载 chunk 生效；
   - 顶部额度剩余、KPI、趋势/分布图、主机下钻、对话搜索排序跳转、价目/预算设置、右侧 Inspector 单对话卡片与 `StatusWidgetsGrid` 的 `usage-summary` 全链路可用；
   - `npm run typecheck`、`npm test`、`npm run build`、`npm run check:lines`、`npm run check:i18n` 全绿。
4. **移动端可用性门禁（`#97`）**：
   - `scripts/smoke-mobile-usability.mjs` 在 `390×844` 与 `360×800` 双配置下全绿通过并产出截图证据；
   - 桌面端零回归，`npm run check:lines` 与 `npm run check:i18n` 0 findings。

## References

- [server/src/rollout.ts](../../server/src/rollout.ts)
- [server/src/sessions/types.ts](../../server/src/sessions/types.ts)
- [server/src/claude/transcript.ts](../../server/src/claude/transcript.ts)
- [server/src/claude/remoteScripts.ts](../../server/src/claude/remoteScripts.ts)
- [server/src/providers/acp/types.ts](../../server/src/providers/acp/types.ts)
- [server/src/db/schema.ts](../../server/src/db/schema.ts)
- [server/src/plugins/types.ts](../../server/src/plugins/types.ts)
- [server/src/plugins/schema.ts](../../server/src/plugins/schema.ts)
- [server/src/csrf.ts](../../server/src/csrf.ts)
- [web/src/views/shell/activityRegistry.ts](../../web/src/views/shell/activityRegistry.ts)
- [web/src/views/shell/ActivityBar.tsx](../../web/src/views/shell/ActivityBar.tsx)
- [web/src/views/shell/ActivityShell.tsx](../../web/src/views/shell/ActivityShell.tsx)
- [web/src/views/shell/ActivityCanvasHost.tsx](../../web/src/views/shell/ActivityCanvasHost.tsx)
- [web/src/views/shell/MobileTabBar.tsx](../../web/src/views/shell/MobileTabBar.tsx)
- [web/src/views/shell/extensions/StatusWidgetsGrid.tsx](../../web/src/views/shell/extensions/StatusWidgetsGrid.tsx)
- [web/src/components/ArtifactPanel.tsx](../../web/src/components/ArtifactPanel.tsx)
- [ADR 0023: Sovrel UI v2](0023-sovrel-ui-v2-activity-bar-paseo-and-split-stage.md)
- [ADR 0027: 声明式插件生态 v2](0027-plugin-ecosystem-v2-contributions-and-local-lifecycle.md)
