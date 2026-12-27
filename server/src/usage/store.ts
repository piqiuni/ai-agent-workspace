import { db, inImmediateTransaction, parseJsonSafe } from "../db/core.js";
import {
  CODEX_LEGACY_DEFAULT_MODEL,
  computeSessionCost,
  defaultUsageUserSettings,
  isMissingUsageModel,
  roundUsd,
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
  type UsageModelUsageSlice,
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

function normalizeModelUsageSlices(raw: unknown): UsageModelUsageSlice[] {
  const source = Array.isArray(raw)
    ? raw
    : typeof raw === "string" && raw.trim()
      ? parseJsonSafe<unknown>(raw)
      : null;
  if (!Array.isArray(source)) return [];
  const out: UsageModelUsageSlice[] = [];
  for (const entry of source) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const model = typeof rec.model === "string" ? rec.model.trim().slice(0, 128) : "";
    if (!model) continue;
    const inputTokens = toNonNegInt(rec.inputTokens);
    const cachedInputTokens = toNonNegInt(rec.cachedInputTokens);
    const cacheWriteTokens = toNonNegInt(rec.cacheWriteTokens);
    const outputTokens = toNonNegInt(rec.outputTokens);
    const reasoningTokens = toNonNegInt(rec.reasoningTokens);
    const totalTokens = Math.max(toNonNegInt(rec.totalTokens), inputTokens + outputTokens);
    if (totalTokens <= 0) continue;
    const rawCost = toOptionalNum(rec.estimatedCostUsd);
    const cs = rec.costSource === "native" || rec.costSource === "estimated" || rec.costSource === "unpriced"
      ? rec.costSource
      : undefined;
    out.push({
      model,
      turnCount: toNonNegInt(rec.turnCount),
      inputTokens,
      cachedInputTokens,
      cacheWriteTokens,
      outputTokens,
      reasoningTokens,
      totalTokens,
      ...(rawCost !== null ? { estimatedCostUsd: rawCost } : {}),
      ...(cs ? { costSource: cs } : {}),
    });
  }
  return out
    .sort((a, b) => b.totalTokens - a.totalTokens || a.model.localeCompare(b.model))
    .slice(0, 64);
}

function priceModelUsageSlices(params: {
  provider: UsageProviderId;
  slices: UsageModelUsageSlice[];
  nativeCostUsd: number | null;
  settings: UsageUserSettings;
  remotePrices: Map<string, UsageModelPrice>;
}): {
  slices: UsageModelUsageSlice[];
  nativeCostUsd: number | null;
  estimatedCostUsd: number | null;
  costSource: UsageCostSource;
} {
  if (params.nativeCostUsd !== null && Number.isFinite(params.nativeCostUsd) && params.nativeCostUsd >= 0) {
    return {
      slices: params.slices.map((s) => ({ ...s, costSource: "native" as const, estimatedCostUsd: null })),
      nativeCostUsd: roundUsd(params.nativeCostUsd),
      estimatedCostUsd: null,
      costSource: "native",
    };
  }
  let sumEst = 0;
  let hasEst = false;
  const priced = params.slices.map((slice) => {
    const cost = computeSessionCost({
      provider: params.provider,
      model: slice.model === "unknown" ? null : slice.model,
      inputTokens: slice.inputTokens,
      cachedInputTokens: slice.cachedInputTokens,
      cacheWriteTokens: slice.cacheWriteTokens,
      outputTokens: slice.outputTokens,
      nativeCostUsd: null,
      pricingOverrides: params.settings.pricingOverrides,
      modelAliases: params.settings.modelAliases,
      remotePrices: params.remotePrices,
    });
    if (cost.costSource === "estimated") {
      hasEst = true;
      sumEst += cost.estimatedCostUsd ?? 0;
    }
    return { ...slice, estimatedCostUsd: cost.estimatedCostUsd, costSource: cost.costSource };
  });
  return {
    slices: priced,
    nativeCostUsd: null,
    estimatedCostUsd: hasEst ? roundUsd(sumEst) : null,
    costSource: hasEst ? "estimated" : "unpriced",
  };
}

function rowToLedgerRecord(row: Record<string, unknown>): UsageLedgerRecord {
  const model = row.model == null ? null : String(row.model);
  const modelUsage = normalizeModelUsageSlices(row.model_usage_json);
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
    ...(modelUsage.length > 0 ? { modelUsage } : {}),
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
  const rows = db.prepare(
    `SELECT strftime('%Y-%m-%d', last_activity_at / 1000, 'unixepoch') AS day_utc,
            host_id, provider, model, model_usage_json, turn_count,
            input_tokens, cached_input_tokens, cache_write_tokens,
            output_tokens, reasoning_tokens, total_tokens,
            cost_source, native_cost_usd, estimated_cost_usd
     FROM session_usage_ledger WHERE user_id = ?`,
  ).all(userId) as Array<Record<string, unknown>>;
  type Bucket = { dayUtc: string; hostId: string; provider: string; model: string; sessionsCount: number; turnCount: number; inputTokens: number; cachedInputTokens: number; cacheWriteTokens: number; outputTokens: number; reasoningTokens: number; totalTokens: number; nativeCostUsd: number; estimatedCostUsd: number; };
  const buckets = new Map<string, Bucket>();
  const addBucket = (dayUtc: string, hostId: string, provider: string, model: string, turnCount: number, inT: number, crT: number, cwT: number, outT: number, reT: number, totT: number, natUsd: number, estUsd: number) => {
    const key = `${dayUtc}\0${hostId}\0${provider}\0${model}`;
    let b = buckets.get(key);
    if (!b) { b = { dayUtc, hostId, provider, model, sessionsCount: 0, turnCount: 0, inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, reasoningTokens: 0, totalTokens: 0, nativeCostUsd: 0, estimatedCostUsd: 0 }; buckets.set(key, b); }
    b.sessionsCount += 1; b.turnCount += turnCount; b.inputTokens += inT; b.cachedInputTokens += crT;
    b.cacheWriteTokens += cwT; b.outputTokens += outT; b.reasoningTokens += reT; b.totalTokens += totT;
    b.nativeCostUsd += natUsd; b.estimatedCostUsd += estUsd;
  };
  for (const r of rows) {
    const dayUtc = String(r.day_utc ?? ""), hostId = String(r.host_id), provider = String(r.provider);
    const cs = String(r.cost_source ?? "unpriced"), natTotal = cs === "native" ? (toOptionalNum(r.native_cost_usd) ?? 0) : 0;
    const estTotal = cs === "estimated" ? (toOptionalNum(r.estimated_cost_usd) ?? 0) : 0;
    const slices = normalizeModelUsageSlices(r.model_usage_json);
    if (slices.length > 0) {
      const sumTok = slices.reduce((s, x) => s + x.totalTokens, 0);
      for (const s of slices) {
        const sNat = cs === "native" && sumTok > 0 ? roundUsd(natTotal * (s.totalTokens / sumTok)) : 0;
        const sEst = cs !== "native" && s.costSource === "estimated" ? (s.estimatedCostUsd ?? 0) : 0;
        addBucket(dayUtc, hostId, provider, s.model, s.turnCount, s.inputTokens, s.cachedInputTokens, s.cacheWriteTokens, s.outputTokens, s.reasoningTokens, s.totalTokens, sNat, sEst);
      }
    } else {
      addBucket(dayUtc, hostId, provider, r.model == null ? "" : String(r.model), toNonNegInt(r.turn_count), toNonNegInt(r.input_tokens), toNonNegInt(r.cached_input_tokens), toNonNegInt(r.cache_write_tokens), toNonNegInt(r.output_tokens), toNonNegInt(r.reasoning_tokens), toNonNegInt(r.total_tokens), natTotal, estTotal);
    }
  }
  const ins = db.prepare(`INSERT INTO usage_daily_buckets (user_id, day_utc, host_id, provider, model, sessions_count, turn_count, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, total_tokens, native_cost_usd, estimated_cost_usd, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const b of buckets.values()) ins.run(userId, b.dayUtc, b.hostId, b.provider, b.model, b.sessionsCount, b.turnCount, b.inputTokens, b.cachedInputTokens, b.cacheWriteTokens, b.outputTokens, b.reasoningTokens, b.totalTokens, roundUsd(b.nativeCostUsd), roundUsd(b.estimatedCostUsd), now);
}

function recalculateNonNativeRowsInTx(
  userId: string,
  settings: UsageUserSettings,
  remotePrices: Map<string, UsageModelPrice>,
  now: number,
): number {
  const nonNativeRows = db
    .prepare(
      `SELECT host_id, provider, session_id, model, model_usage_json,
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
         model_usage_json = CASE WHEN ? != '[]' THEN ? ELSE model_usage_json END,
         parser_version = MAX(parser_version, ?)
     WHERE user_id = ? AND host_id = ? AND provider = ? AND session_id = ?`,
  );

  let recalculatedSessions = 0;
  for (const row of nonNativeRows) {
    const provider = String(row.provider) as UsageProviderId;
    const rawModel = row.model == null ? null : String(row.model);
    const slices = normalizeModelUsageSlices(row.model_usage_json);
    const assignLegacy = slices.length === 0 && provider === "codex" && isMissingUsageModel(rawModel);
    let estUsd: number | null; let costSource: UsageCostSource; let slicesJson = "[]";
    if (slices.length > 0) {
      const priced = priceModelUsageSlices({ provider, slices, nativeCostUsd: null, settings, remotePrices });
      estUsd = priced.estimatedCostUsd; costSource = priced.costSource; slicesJson = JSON.stringify(priced.slices);
    } else {
      const cost = computeSessionCost({
        provider, model: rawModel,
        inputTokens: toNonNegInt(row.input_tokens), cachedInputTokens: toNonNegInt(row.cached_input_tokens),
        cacheWriteTokens: toNonNegInt(row.cache_write_tokens), outputTokens: toNonNegInt(row.output_tokens),
        nativeCostUsd: null, pricingOverrides: settings.pricingOverrides, modelAliases: settings.modelAliases, remotePrices,
      });
      estUsd = cost.estimatedCostUsd; costSource = cost.costSource;
    }
    const fallbackModel = assignLegacy && costSource === "estimated" ? CODEX_LEGACY_DEFAULT_MODEL : null;
    updateStmt.run(
      estUsd, costSource, fallbackModel, fallbackModel,
      fallbackModel ? JSON.stringify([fallbackModel]) : null,
      slicesJson, slicesJson,
      assignLegacy ? USAGE_PARSER_VERSION : 1,
      userId, String(row.host_id), provider, String(row.session_id),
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
        `SELECT host_id, provider, session_id, model, model_usage_json, cost_source, estimated_cost_usd,
                input_tokens, cached_input_tokens, cache_write_tokens, output_tokens
         FROM session_usage_ledger
         WHERE user_id = ? AND cost_source != 'native'
           AND (
             (cost_source = 'unpriced' AND ((model IS NOT NULL AND TRIM(model) != '') OR provider = 'codex'))
             OR model_usage_json LIKE '%"unpriced"%'
           )`,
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
           model_usage_json = CASE WHEN ? != '[]' THEN ? ELSE model_usage_json END,
           parser_version = MAX(parser_version, ?)
       WHERE user_id = ? AND host_id = ? AND provider = ? AND session_id = ?`,
    );
    let updated = 0;
    for (const row of rows) {
      const provider = String(row.provider) as UsageProviderId;
      const rawModel = row.model == null ? null : String(row.model);
      const slices = normalizeModelUsageSlices(row.model_usage_json);
      const assignLegacy = slices.length === 0 && provider === "codex" && isMissingUsageModel(rawModel);
      let estUsd: number | null; let costSource: UsageCostSource; let slicesJson = "[]";
      if (slices.length > 0) {
        const priced = priceModelUsageSlices({ provider, slices, nativeCostUsd: null, settings, remotePrices });
        const nextJson = JSON.stringify(priced.slices);
        if (nextJson === String(row.model_usage_json ?? "") && priced.costSource === String(row.cost_source ?? "") && priced.estimatedCostUsd === toOptionalNum(row.estimated_cost_usd)) continue;
        estUsd = priced.estimatedCostUsd; costSource = priced.costSource; slicesJson = nextJson;
      } else {
        const cost = computeSessionCost({
          provider, model: rawModel,
          inputTokens: toNonNegInt(row.input_tokens), cachedInputTokens: toNonNegInt(row.cached_input_tokens),
          cacheWriteTokens: toNonNegInt(row.cache_write_tokens), outputTokens: toNonNegInt(row.output_tokens),
          nativeCostUsd: null, pricingOverrides: settings.pricingOverrides, modelAliases: settings.modelAliases, remotePrices,
        });
        if (cost.costSource === "unpriced") continue;
        estUsd = cost.estimatedCostUsd; costSource = cost.costSource;
      }
      const fallbackModel = assignLegacy ? CODEX_LEGACY_DEFAULT_MODEL : null;
      updateStmt.run(
        estUsd, costSource, fallbackModel, fallbackModel,
        fallbackModel ? JSON.stringify([fallbackModel]) : null,
        slicesJson, slicesJson,
        assignLegacy ? USAGE_PARSER_VERSION : 1,
        userId, String(row.host_id), provider, String(row.session_id),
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
        parser_version, models_json, model_usage_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        models_json = CASE WHEN excluded.models_json != '[]' THEN excluded.models_json ELSE session_usage_ledger.models_json END,
        model_usage_json = CASE WHEN excluded.model_usage_json != '[]' THEN excluded.model_usage_json ELSE session_usage_ledger.model_usage_json END`,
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
      const rawSlices = normalizeModelUsageSlices(item.modelUsage);
      const model =
        item.provider === "codex" &&
        rawSlices.length === 0 &&
        isMissingUsageModel(rawModel) &&
        parserVersion >= USAGE_PARSER_VERSION
          ? CODEX_LEGACY_DEFAULT_MODEL
          : rawModel ?? rawSlices.find((s) => s.model !== "unknown")?.model ?? null;
      const models = normalizeModelsList(item.models, model);
      let costNative: number | null; let costEst: number | null; let costSource: UsageCostSource;
      let pricedSlicesJson = "[]";
      if (rawSlices.length > 0) {
        const priced = priceModelUsageSlices({ provider: item.provider, slices: rawSlices, nativeCostUsd: item.nativeCostUsd, settings, remotePrices });
        costNative = priced.nativeCostUsd; costEst = priced.estimatedCostUsd; costSource = priced.costSource;
        pricedSlicesJson = JSON.stringify(priced.slices);
      } else {
        const cost = computeSessionCost({
          provider: item.provider, model, inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens,
          nativeCostUsd: item.nativeCostUsd, pricingOverrides: settings.pricingOverrides, modelAliases: settings.modelAliases, remotePrices,
        });
        costNative = cost.nativeCostUsd; costEst = cost.estimatedCostUsd; costSource = cost.costSource;
      }
      const lastActivityAt = toOptionalEpochMs(item.lastActivityAt) ?? now;
      const startedAt = toOptionalEpochMs(item.startedAt);

      ledgerStmt.run(
        userId, item.hostId, item.provider, item.sessionId,
        sanitizeUsageText(item.hostName, 80), item.workspacePath, sanitizeUsageText(item.title, 160),
        model, toNonNegInt(item.turnCount),
        inputTokens, cachedInputTokens, cacheWriteTokens, outputTokens, reasoningTokens, totalTokens,
        costNative, costEst, costSource, startedAt, lastActivityAt,
        toNonNegInt(item.sourceMtimeMs), toNonNegInt(item.sourceSize), now, parserVersion,
        JSON.stringify(models), pricedSlicesJson,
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
  if (filters.model === "unknown") {
    conditions.push("(model IS NULL OR model = '')");
  }

  const rows = db
    .prepare(
      `SELECT * FROM session_usage_ledger
       WHERE ${conditions.join(" AND ")}
       ORDER BY last_activity_at DESC`,
    )
    .all(...params) as Array<Record<string, unknown>>;
  const records = rows.map(rowToLedgerRecord);
  if (filters.model && filters.model !== "unknown") {
    const target = filters.model;
    return records.filter(
      (rec) => rec.model === target || (rec.modelUsage?.some((s) => s.model === target) ?? false),
    );
  }
  return records;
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
