import { db, inImmediateTransaction, parseJsonSafe } from "../db/core.js";
import {
  CODEX_LEGACY_DEFAULT_MODEL,
  computeSessionCost,
  defaultUsageUserSettings,
  isMissingUsageModel,
  sanitizeUsageText,
  validateUsageUserSettings,
} from "./pricing.js";
import { getRemotePricingCache } from "./remotePricing.js";
import {
  USAGE_PARSER_VERSION,
  type UsageCostSource,
  type UsageCursorMap,
  type UsageLedgerRecord,
  type UsageLedgerUpsert,
  type UsageModelPrice,
  type UsageProviderId,
  type UsageQuotaProviderId,
  type UsageQuotaRecord,
  type UsageQuotaUpsert,
  type UsageUserSettings,
} from "./types.js";

function toNonNegInt(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n);
}

function toOptionalNum(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toOptionalEpochMs(value: unknown): number | null {
  const n = toOptionalNum(value);
  if (n === null || n <= 0) return null;
  return n < 100_000_000_000 ? Math.round(n * 1000) : Math.round(n);
}

function toOptionalBoolInt(value: boolean | null | undefined): number | null {
  if (value === true) return 1;
  if (value === false) return 0;
  return null;
}

function fromOptionalBoolInt(value: unknown): boolean | null {
  if (value === 1 || value === true) return true;
  if (value === 0 || value === false) return false;
  return null;
}

function normalizeModelsList(raw: unknown, primaryModel: string | null): string[] {
  const seen = new Set<string>();
  const add = (val: unknown): void => {
    if (typeof val !== "string") return;
    const trimmed = val.trim().slice(0, 128);
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (lower === "unknown" || lower === "null" || lower === "none") return;
    seen.add(trimmed);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) add(item);
  } else if (typeof raw === "string" && raw.trim()) {
    const parsed = parseJsonSafe<unknown>(raw);
    if (Array.isArray(parsed)) {
      for (const item of parsed) add(item);
    }
  }
  if (primaryModel) add(primaryModel);
  return [...seen].slice(0, 32);
}

function rowToLedgerRecord(row: Record<string, unknown>): UsageLedgerRecord {
  const model = row.model == null ? null : String(row.model);
  return {
    userId: String(row.user_id),
    hostId: String(row.host_id),
    provider: String(row.provider) as UsageProviderId,
    sessionId: String(row.session_id),
    hostName: String(row.host_name ?? ""),
    workspacePath: row.workspace_path == null ? null : String(row.workspace_path),
    title: String(row.title ?? ""),
    model,
    models: normalizeModelsList(row.models_json, model),
    parserVersion: Math.max(1, toNonNegInt(row.parser_version ?? 1)),
    turnCount: toNonNegInt(row.turn_count),
    inputTokens: toNonNegInt(row.input_tokens),
    cachedInputTokens: toNonNegInt(row.cached_input_tokens),
    cacheWriteTokens: toNonNegInt(row.cache_write_tokens),
    outputTokens: toNonNegInt(row.output_tokens),
    reasoningTokens: toNonNegInt(row.reasoning_tokens),
    totalTokens: toNonNegInt(row.total_tokens),
    nativeCostUsd: toOptionalNum(row.native_cost_usd),
    estimatedCostUsd: toOptionalNum(row.estimated_cost_usd),
    costSource: String(row.cost_source ?? "unpriced") as UsageCostSource,
    startedAt: toOptionalNum(row.started_at),
    lastActivityAt: toNonNegInt(row.last_activity_at),
    sourceMtimeMs: toNonNegInt(row.source_mtime_ms),
    sourceSize: toNonNegInt(row.source_size),
    syncedAt: toNonNegInt(row.synced_at),
  };
}

function rowToQuotaRecord(row: Record<string, unknown>): UsageQuotaRecord {
  return {
    userId: String(row.user_id),
    hostId: String(row.host_id),
    provider: String(row.provider) as UsageQuotaProviderId,
    limitId: String(row.limit_id),
    limitName: row.limit_name == null ? null : String(row.limit_name),
    planType: row.plan_type == null ? null : String(row.plan_type),
    primaryUsedPercent: toOptionalNum(row.primary_used_percent),
    primaryWindowMinutes: toOptionalNum(row.primary_window_minutes),
    primaryResetsAt: toOptionalNum(row.primary_resets_at),
    secondaryUsedPercent: toOptionalNum(row.secondary_used_percent),
    secondaryWindowMinutes: toOptionalNum(row.secondary_window_minutes),
    secondaryResetsAt: toOptionalNum(row.secondary_resets_at),
    creditsHasCredits: fromOptionalBoolInt(row.credits_has_credits),
    creditsUnlimited: fromOptionalBoolInt(row.credits_unlimited),
    creditsBalance: toOptionalNum(row.credits_balance),
    spendControlReached: fromOptionalBoolInt(row.spend_control_reached),
    sampledAt: toNonNegInt(row.sampled_at),
  };
}

export function getUsageSettings(userId: string): {
  settings: UsageUserSettings;
  updatedAt: number | null;
} {
  const row = db
    .prepare("SELECT settings_json, updated_at FROM usage_user_settings WHERE user_id = ?")
    .get(userId) as { settings_json: string; updated_at: number } | undefined;
  if (!row) {
    return { settings: defaultUsageUserSettings(), updatedAt: null };
  }
  const parsed = parseJsonSafe<unknown>(row.settings_json);
  const validated = validateUsageUserSettings(parsed);
  if (!validated.ok) {
    return { settings: defaultUsageUserSettings(), updatedAt: Number(row.updated_at) || null };
  }
  return {
    settings: validated.settings,
    updatedAt: Number(row.updated_at) || null,
  };
}

/**
 * Rebuild `usage_daily_buckets` idempotently from `session_usage_ledger`
 * inside an active transaction. Eliminates drift from incremental counters.
 */
export function rebuildDailyBucketsInTx(userId: string, now: number): void {
  db.prepare("DELETE FROM usage_daily_buckets WHERE user_id = ?").run(userId);
  db.prepare(
    `INSERT INTO usage_daily_buckets (
      user_id, day_utc, host_id, provider, model,
      sessions_count, turn_count,
      input_tokens, cached_input_tokens, cache_write_tokens,
      output_tokens, reasoning_tokens, total_tokens,
      native_cost_usd, estimated_cost_usd, updated_at
    )
    SELECT
      user_id,
      strftime('%Y-%m-%d', last_activity_at / 1000, 'unixepoch') AS day_utc,
      host_id,
      provider,
      COALESCE(model, '') AS model,
      COUNT(*) AS sessions_count,
      SUM(turn_count) AS turn_count,
      SUM(input_tokens) AS input_tokens,
      SUM(cached_input_tokens) AS cached_input_tokens,
      SUM(cache_write_tokens) AS cache_write_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(reasoning_tokens) AS reasoning_tokens,
      SUM(total_tokens) AS total_tokens,
      SUM(CASE WHEN cost_source = 'native' THEN COALESCE(native_cost_usd, 0) ELSE 0 END) AS native_cost_usd,
      SUM(CASE WHEN cost_source = 'estimated' THEN COALESCE(estimated_cost_usd, 0) ELSE 0 END) AS estimated_cost_usd,
      ?
    FROM session_usage_ledger
    WHERE user_id = ?
    GROUP BY user_id, day_utc, host_id, provider, COALESCE(model, '')`,
  ).run(now, userId);
}

function recalculateNonNativeRowsInTx(
  userId: string,
  settings: UsageUserSettings,
  remotePrices: Map<string, UsageModelPrice>,
  now: number,
): number {
  const nonNativeRows = db
    .prepare(
      `SELECT host_id, provider, session_id, model,
              input_tokens, cached_input_tokens, cache_write_tokens, output_tokens
       FROM session_usage_ledger
       WHERE user_id = ? AND cost_source != 'native'`,
    )
    .all(userId) as Array<Record<string, unknown>>;

  const updateStmt = db.prepare(
    `UPDATE session_usage_ledger
     SET estimated_cost_usd = ?, cost_source = ?,
         model = COALESCE(?, model),
         models_json = CASE WHEN ? IS NOT NULL AND (models_json IS NULL OR models_json = '[]' OR TRIM(models_json) = '') THEN ? ELSE models_json END,
         parser_version = MAX(parser_version, ?)
     WHERE user_id = ? AND host_id = ? AND provider = ? AND session_id = ?`,
  );

  let recalculatedSessions = 0;
  for (const row of nonNativeRows) {
    const provider = String(row.provider) as UsageProviderId;
    const rawModel = row.model == null ? null : String(row.model);
    const assignLegacy = provider === "codex" && isMissingUsageModel(rawModel);
    const cost = computeSessionCost({
      provider,
      model: rawModel,
      inputTokens: toNonNegInt(row.input_tokens),
      cachedInputTokens: toNonNegInt(row.cached_input_tokens),
      cacheWriteTokens: toNonNegInt(row.cache_write_tokens),
      outputTokens: toNonNegInt(row.output_tokens),
      nativeCostUsd: null,
      pricingOverrides: settings.pricingOverrides,
      modelAliases: settings.modelAliases,
      remotePrices,
    });
    const fallbackModel = assignLegacy && cost.costSource === "estimated" ? CODEX_LEGACY_DEFAULT_MODEL : null;
    updateStmt.run(
      cost.estimatedCostUsd,
      cost.costSource,
      fallbackModel,
      fallbackModel,
      fallbackModel ? JSON.stringify([fallbackModel]) : null,
      assignLegacy ? USAGE_PARSER_VERSION : 1,
      userId,
      String(row.host_id),
      provider,
      String(row.session_id),
    );
    recalculatedSessions += 1;
  }

  rebuildDailyBucketsInTx(userId, now);
  return recalculatedSessions;
}

export function saveUsageSettingsAndRecalculate(
  userId: string,
  settings: UsageUserSettings,
  now = Date.now(),
): {
  settings: UsageUserSettings;
  updatedAt: number;
  recalculatedSessions: number;
} {
  return inImmediateTransaction(() => {
    db.prepare(
      `INSERT INTO usage_user_settings (user_id, settings_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         settings_json = excluded.settings_json,
         updated_at = excluded.updated_at`,
    ).run(userId, JSON.stringify(settings), now);

    const { prices: remotePrices } = getRemotePricingCache(userId, settings.remotePricingUrl);
    const recalculatedSessions = recalculateNonNativeRowsInTx(userId, settings, remotePrices, now);
    return { settings, updatedAt: now, recalculatedSessions };
  });
}

export function recalculateUsageLedgerForUser(
  userId: string,
  now = Date.now(),
): number {
  return inImmediateTransaction(() => {
    const { settings } = getUsageSettings(userId);
    const { prices: remotePrices } = getRemotePricingCache(userId, settings.remotePricingUrl);
    return recalculateNonNativeRowsInTx(userId, settings, remotePrices, now);
  });
}

/**
 * Re-evaluate `unpriced` rows so newly added pricing rules and Codex v4
 * missing-model baseline estimates apply on sync (eliminating legacy
 * parser_version=1 / model=NULL unpriced rows).
 */
export function repriceUnpricedLedgerForUser(userId: string, now = Date.now()): number {
  return inImmediateTransaction(() => {
    const rows = db
      .prepare(
        `SELECT host_id, provider, session_id, model, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens
         FROM session_usage_ledger
         WHERE user_id = ? AND cost_source = 'unpriced'
           AND ((model IS NOT NULL AND TRIM(model) != '') OR provider = 'codex')`,
      )
      .all(userId) as Array<Record<string, unknown>>;
    if (rows.length === 0) return 0;
    const { settings } = getUsageSettings(userId);
    const { prices: remotePrices } = getRemotePricingCache(userId, settings.remotePricingUrl);
    const updateStmt = db.prepare(
      `UPDATE session_usage_ledger
       SET estimated_cost_usd = ?,
           cost_source = ?,
           model = COALESCE(?, model),
           models_json = CASE WHEN ? IS NOT NULL AND (models_json IS NULL OR models_json = '[]' OR TRIM(models_json) = '') THEN ? ELSE models_json END,
           parser_version = MAX(parser_version, ?)
       WHERE user_id = ? AND host_id = ? AND provider = ? AND session_id = ?`,
    );
    let updated = 0;
    for (const row of rows) {
      const provider = String(row.provider) as UsageProviderId;
      const rawModel = row.model == null ? null : String(row.model);
      const assignLegacy = provider === "codex" && isMissingUsageModel(rawModel);
      const cost = computeSessionCost({
        provider,
        model: rawModel,
        inputTokens: toNonNegInt(row.input_tokens),
        cachedInputTokens: toNonNegInt(row.cached_input_tokens),
        cacheWriteTokens: toNonNegInt(row.cache_write_tokens),
        outputTokens: toNonNegInt(row.output_tokens),
        nativeCostUsd: null,
        pricingOverrides: settings.pricingOverrides,
        modelAliases: settings.modelAliases,
        remotePrices,
      });
      if (cost.costSource === "unpriced") continue;
      const fallbackModel = assignLegacy ? CODEX_LEGACY_DEFAULT_MODEL : null;
      updateStmt.run(
        cost.estimatedCostUsd,
        cost.costSource,
        fallbackModel,
        fallbackModel,
        fallbackModel ? JSON.stringify([fallbackModel]) : null,
        assignLegacy ? USAGE_PARSER_VERSION : 1,
        userId,
        String(row.host_id),
        provider,
        String(row.session_id),
      );
      updated += 1;
    }
    if (updated > 0) rebuildDailyBucketsInTx(userId, now);
    return updated;
  });
}

export function listUnpricedModelsForUser(userId: string): string[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT model
       FROM session_usage_ledger
       WHERE user_id = ? AND cost_source = 'unpriced' AND model IS NOT NULL AND TRIM(model) != ''
       ORDER BY LOWER(model) ASC
       LIMIT 64`,
    )
    .all(userId) as Array<{ model: string }>;
  return rows.map((r) => String(r.model).trim()).filter(Boolean);
}

export function getHostSessionCursors(
  userId: string,
  hostId: string,
  provider?: UsageProviderId,
): UsageCursorMap {
  // Wave 10A (#19): Exclude rows with parser_version < USAGE_PARSER_VERSION or NULL/unknown
  // model so legacy sessions are forced to re-scan once even when file mtime/size is unchanged.
  const rows = (
    provider
      ? db
          .prepare(
            `SELECT session_id, source_mtime_ms, source_size
             FROM session_usage_ledger
             WHERE user_id = ? AND host_id = ? AND provider = ?
               AND parser_version >= ?
               AND model IS NOT NULL AND TRIM(model) != '' AND LOWER(TRIM(model)) != 'unknown'`,
          )
          .all(userId, hostId, provider, USAGE_PARSER_VERSION)
      : db
          .prepare(
            `SELECT session_id, source_mtime_ms, source_size
             FROM session_usage_ledger
             WHERE user_id = ? AND host_id = ?
               AND parser_version >= ?
               AND model IS NOT NULL AND TRIM(model) != '' AND LOWER(TRIM(model)) != 'unknown'`,
          )
          .all(userId, hostId, USAGE_PARSER_VERSION)
  ) as Array<Record<string, unknown>>;
  const cursors: UsageCursorMap = {};
  for (const row of rows) {
    cursors[String(row.session_id)] = [
      toNonNegInt(row.source_mtime_ms),
      toNonNegInt(row.source_size),
    ];
  }
  return cursors;
}

export function upsertUsageLedgerAndQuotas(
  userId: string,
  sessions: UsageLedgerUpsert[],
  quotas: UsageQuotaUpsert[],
  now = Date.now(),
): { updatedSessions: number } {
  if (sessions.length === 0 && quotas.length === 0) {
    return { updatedSessions: 0 };
  }

  return inImmediateTransaction(() => {
    const { settings } = getUsageSettings(userId);
    const { prices: remotePrices } = getRemotePricingCache(userId, settings.remotePricingUrl);
    const ledgerStmt = db.prepare(
      `INSERT INTO session_usage_ledger (
        user_id, host_id, provider, session_id, host_name, workspace_path,
        title, model, turn_count,
        input_tokens, cached_input_tokens, cache_write_tokens,
        output_tokens, reasoning_tokens, total_tokens,
        native_cost_usd, estimated_cost_usd, cost_source,
        started_at, last_activity_at, source_mtime_ms, source_size, synced_at,
        parser_version, models_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, host_id, provider, session_id) DO UPDATE SET
        host_name = excluded.host_name,
        workspace_path = COALESCE(excluded.workspace_path, session_usage_ledger.workspace_path),
        title = CASE WHEN excluded.title != '' THEN excluded.title ELSE session_usage_ledger.title END,
        model = CASE
          WHEN excluded.model IS NOT NULL AND excluded.model != 'codex-legacy' THEN excluded.model
          ELSE COALESCE(session_usage_ledger.model, excluded.model)
        END,
        turn_count = excluded.turn_count,
        input_tokens = excluded.input_tokens,
        cached_input_tokens = excluded.cached_input_tokens,
        cache_write_tokens = excluded.cache_write_tokens,
        output_tokens = excluded.output_tokens,
        reasoning_tokens = excluded.reasoning_tokens,
        total_tokens = excluded.total_tokens,
        native_cost_usd = excluded.native_cost_usd,
        estimated_cost_usd = excluded.estimated_cost_usd,
        cost_source = excluded.cost_source,
        started_at = COALESCE(excluded.started_at, session_usage_ledger.started_at),
        last_activity_at = excluded.last_activity_at,
        source_mtime_ms = excluded.source_mtime_ms,
        source_size = excluded.source_size,
        synced_at = excluded.synced_at,
        parser_version = MAX(session_usage_ledger.parser_version, excluded.parser_version),
        models_json = CASE WHEN excluded.models_json != '[]' THEN excluded.models_json ELSE session_usage_ledger.models_json END`,
    );

    let updatedSessions = 0;
    for (const item of sessions) {
      const inputTokens = toNonNegInt(item.inputTokens);
      const cachedInputTokens = toNonNegInt(item.cachedInputTokens);
      const cacheWriteTokens = toNonNegInt(item.cacheWriteTokens);
      const outputTokens = toNonNegInt(item.outputTokens);
      const reasoningTokens = toNonNegInt(item.reasoningTokens);
      const totalTokens = Math.max(
        toNonNegInt(item.totalTokens),
        inputTokens + outputTokens,
      );
      const rawModel = item.model?.trim() ? item.model.trim().slice(0, 128) : null;
      const parserVersion = Math.max(1, toNonNegInt(item.parserVersion ?? USAGE_PARSER_VERSION));
      const model =
        item.provider === "codex" &&
        isMissingUsageModel(rawModel) &&
        parserVersion >= USAGE_PARSER_VERSION
          ? CODEX_LEGACY_DEFAULT_MODEL
          : rawModel;
      const models = normalizeModelsList(item.models, model);
      const cost = computeSessionCost({
        provider: item.provider,
        model,
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        nativeCostUsd: item.nativeCostUsd,
        pricingOverrides: settings.pricingOverrides,
        modelAliases: settings.modelAliases,
        remotePrices,
      });
      const lastActivityAt = toOptionalEpochMs(item.lastActivityAt) ?? now;
      const startedAt = toOptionalEpochMs(item.startedAt);

      ledgerStmt.run(
        userId,
        item.hostId,
        item.provider,
        item.sessionId,
        sanitizeUsageText(item.hostName, 80),
        item.workspacePath,
        sanitizeUsageText(item.title, 160),
        model,
        toNonNegInt(item.turnCount),
        inputTokens,
        cachedInputTokens,
        cacheWriteTokens,
        outputTokens,
        reasoningTokens,
        totalTokens,
        cost.nativeCostUsd,
        cost.estimatedCostUsd,
        cost.costSource,
        startedAt,
        lastActivityAt,
        toNonNegInt(item.sourceMtimeMs),
        toNonNegInt(item.sourceSize),
        now,
        parserVersion,
        JSON.stringify(models),
      );
      updatedSessions += 1;
    }

    const quotaStmt = db.prepare(
      `INSERT INTO provider_quota_snapshots (
        user_id, host_id, provider, limit_id, limit_name, plan_type,
        primary_used_percent, primary_window_minutes, primary_resets_at,
        secondary_used_percent, secondary_window_minutes, secondary_resets_at,
        credits_has_credits, credits_unlimited, credits_balance,
        spend_control_reached, sampled_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, host_id, provider, limit_id) DO UPDATE SET
        limit_name = excluded.limit_name,
        plan_type = excluded.plan_type,
        primary_used_percent = excluded.primary_used_percent,
        primary_window_minutes = excluded.primary_window_minutes,
        primary_resets_at = excluded.primary_resets_at,
        secondary_used_percent = excluded.secondary_used_percent,
        secondary_window_minutes = excluded.secondary_window_minutes,
        secondary_resets_at = excluded.secondary_resets_at,
        credits_has_credits = excluded.credits_has_credits,
        credits_unlimited = excluded.credits_unlimited,
        credits_balance = excluded.credits_balance,
        spend_control_reached = excluded.spend_control_reached,
        sampled_at = excluded.sampled_at
      WHERE excluded.sampled_at >= provider_quota_snapshots.sampled_at`,
    );

    for (const quota of quotas) {
      const snap = quota.snapshot;
      const sampledAt = toOptionalEpochMs(snap.sampledAt ?? quota.sampledAt) ?? now;
      quotaStmt.run(
        userId,
        quota.hostId,
        quota.provider,
        (snap.limitId || "codex").slice(0, 64),
        snap.limitName ? sanitizeUsageText(snap.limitName, 80) : null,
        snap.planType ? sanitizeUsageText(snap.planType, 64) : null,
        toOptionalNum(snap.primary?.usedPercent),
        toOptionalNum(snap.primary?.windowMinutes),
        toOptionalEpochMs(snap.primary?.resetsAt),
        toOptionalNum(snap.secondary?.usedPercent),
        toOptionalNum(snap.secondary?.windowMinutes),
        toOptionalEpochMs(snap.secondary?.resetsAt),
        toOptionalBoolInt(snap.credits?.hasCredits),
        toOptionalBoolInt(snap.credits?.unlimited),
        toOptionalNum(snap.credits?.balance),
        toOptionalBoolInt(snap.spendControlReached),
        sampledAt,
      );
    }

    if (updatedSessions > 0) {
      rebuildDailyBucketsInTx(userId, now);
    }

    return { updatedSessions };
  });
}

export function listLedgerRowsForUser(
  userId: string,
  filters: {
    sinceMs?: number | null;
    hostId?: string | null;
    provider?: UsageProviderId | null;
    model?: string | null;
  } = {},
): UsageLedgerRecord[] {
  const conditions = ["user_id = ?"];
  const params: Array<string | number> = [userId];

  if (typeof filters.sinceMs === "number" && Number.isFinite(filters.sinceMs)) {
    conditions.push("last_activity_at >= ?");
    params.push(Math.floor(filters.sinceMs));
  }
  if (filters.hostId) {
    conditions.push("host_id = ?");
    params.push(filters.hostId);
  }
  if (filters.provider) {
    conditions.push("provider = ?");
    params.push(filters.provider);
  }
  if (filters.model) {
    if (filters.model === "unknown") {
      conditions.push("(model IS NULL OR model = '')");
    } else {
      conditions.push("model = ?");
      params.push(filters.model);
    }
  }

  const rows = db
    .prepare(
      `SELECT * FROM session_usage_ledger
       WHERE ${conditions.join(" AND ")}
       ORDER BY last_activity_at DESC`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToLedgerRecord);
}

export function getLedgerSession(
  userId: string,
  hostId: string,
  sessionId: string,
): UsageLedgerRecord | null {
  const row = db
    .prepare(
      `SELECT * FROM session_usage_ledger
       WHERE user_id = ? AND host_id = ? AND session_id = ?
       ORDER BY synced_at DESC LIMIT 1`,
    )
    .get(userId, hostId, sessionId) as Record<string, unknown> | undefined;
  return row ? rowToLedgerRecord(row) : null;
}

export function listQuotaSnapshotsForUser(
  userId: string,
  filters: { hostId?: string | null; provider?: UsageProviderId | null } = {},
): UsageQuotaRecord[] {
  const conditions = ["user_id = ?"];
  const params: Array<string | number> = [userId];
  if (filters.hostId) {
    conditions.push("host_id = ?");
    params.push(filters.hostId);
  }
  if (filters.provider && filters.provider !== "delegation") {
    conditions.push("provider = ?");
    params.push(filters.provider);
  } else if (filters.provider === "delegation") {
    return [];
  }
  const rows = db
    .prepare(
      `SELECT * FROM provider_quota_snapshots
       WHERE ${conditions.join(" AND ")}
       ORDER BY sampled_at DESC`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  return rows.map(rowToQuotaRecord);
}

export function listUserSessionIdsForDedup(userId: string): Set<string> {
  const rows = db
    .prepare(
      `SELECT session_id FROM session_usage_ledger
       WHERE user_id = ? AND provider IN ('codex', 'claude-code', 'agy')`,
    )
    .all(userId) as Array<{ session_id: string }>;
  return new Set(rows.map((r) => String(r.session_id)));
}

export function getUserSyncStats(userId: string): {
  lastSyncedAt: number | null;
  syncedHostIds: Set<string>;
} {
  const row = db
    .prepare(
      `SELECT MAX(synced_at) AS max_synced FROM session_usage_ledger WHERE user_id = ?`,
    )
    .get(userId) as { max_synced: number | null } | undefined;
  const hostRows = db
    .prepare(
      `SELECT DISTINCT host_id FROM session_usage_ledger WHERE user_id = ?`,
    )
    .all(userId) as Array<{ host_id: string }>;
  return {
    lastSyncedAt: row?.max_synced ? Number(row.max_synced) : null,
    syncedHostIds: new Set(hostRows.map((r) => String(r.host_id))),
  };
}
