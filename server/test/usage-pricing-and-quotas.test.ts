import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-usage-pricing-"));
const dataDir = path.join(tempRoot, "hub-data");
fs.mkdirSync(dataDir, { recursive: true });

process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "usage-pricing-test-secret";

const dbMod = await import("../src/db.js");
const authMod = await import("../src/auth.js");
const {
  computeCacheHitRate,
  computeSessionCost,
  computeUncachedInputTokens,
  DEFAULT_PRICING_CATALOG,
  defaultUsageUserSettings,
  resolveModelPrice,
  validateUsageUserSettings,
} = await import("../src/usage/pricing.js");
const {
  listLedgerRowsForUser,
  saveUsageSettingsAndRecalculate,
  upsertUsageLedgerAndQuotas,
} = await import("../src/usage/store.js");
const { buildUsageOverview } = await import("../src/usage/aggregation.js");

const user = dbMod.createUser({
  id: "user-pricing",
  username: "pricing-user",
  passwordHash: authMod.hashPassword("secret-pass-789"),
  role: "member",
});

const host = dbMod.insertHost(user.id, "host-pricing", {
  name: "Pricing Host",
  kind: "local",
  enabled: true,
});

test("Pricing matching priority: override exact -> override longest prefix -> builtin exact -> builtin prefix -> unpriced", () => {
  assert.equal(DEFAULT_PRICING_CATALOG.length, 21);

  const overrides = {
    "claude-sonnet-4": { inputPer1M: 9, cachedInputPer1M: 0.9, cacheWritePer1M: 10, outputPer1M: 30 },
    "claude-sonnet-4-5": { inputPer1M: 4, cachedInputPer1M: 0.4, cacheWritePer1M: 5, outputPer1M: 20 },
  };

  // 1. User exact override wins
  const r1 = resolveModelPrice("  Claude-Sonnet-4-5 ", overrides);
  assert.equal(r1.source, "override");
  assert.equal(r1.matchedRule, "claude-sonnet-4-5");
  assert.equal(r1.price?.inputPer1M, 4);

  // 2. User longest prefix override wins over shorter override and builtin
  const r2 = resolveModelPrice("claude-sonnet-4-5-20250929", overrides);
  assert.equal(r2.source, "override");
  assert.equal(r2.matchedRule, "claude-sonnet-4-5");
  assert.equal(r2.price?.inputPer1M, 4);

  // 3. Builtin exact match
  const r3 = resolveModelPrice("gpt-5-mini", {});
  assert.equal(r3.source, "builtin");
  assert.equal(r3.matchedRule, "gpt-5-mini");
  assert.equal(r3.price?.inputPer1M, 0.25);

  // 4. Builtin longest prefix match handles date suffix
  const r4 = resolveModelPrice("claude-sonnet-4-5-20250929", {});
  assert.equal(r4.source, "builtin");
  assert.equal(r4.matchedRule, "claude-sonnet-4-5");
  assert.equal(r4.price?.inputPer1M, 3);

  // 5. Boundary safety: o3 must NOT match o300; unknown stays unpriced
  const r5 = resolveModelPrice("o300-custom", {});
  assert.equal(r5.source, "none");
  assert.equal(r5.price, null);

  const r6 = resolveModelPrice("brand-new-secret-model", {});
  assert.equal(r6.source, "none");
  assert.equal(r6.price, null);
});

test("Cross-provider input normalization and honest tri-state cost calculation", () => {
  // Codex (OpenAI): inputTokens=1_000_000 includes cachedInputTokens=600_000 -> uncached=400_000
  assert.equal(computeUncachedInputTokens("codex", 1_000_000, 600_000), 400_000);
  assert.equal(computeCacheHitRate("codex", 1_000_000, 600_000, 0), 0.6);

  const codexCost = computeSessionCost({
    provider: "codex",
    model: "gpt-5",
    inputTokens: 1_000_000,
    cachedInputTokens: 600_000,
    cacheWriteTokens: 0,
    outputTokens: 100_000,
    nativeCostUsd: null,
    pricingOverrides: {},
  });
  // 0.4M * 1.25 + 0.6M * 0.125 + 0.1M * 10 = 0.5 + 0.075 + 1.0 = 1.575
  assert.equal(codexCost.costSource, "estimated");
  assert.equal(codexCost.estimatedCostUsd, 1.575);
  assert.equal(codexCost.nativeCostUsd, null);

  // Claude Code (Anthropic): inputTokens=200_000 is uncached only; total basis = 200k + 600k + 200k = 1M
  assert.equal(computeUncachedInputTokens("claude-code", 200_000, 600_000), 200_000);
  assert.equal(computeCacheHitRate("claude-code", 200_000, 600_000, 200_000), 0.6);

  const claudeCost = computeSessionCost({
    provider: "claude-code",
    model: "claude-sonnet-4-5",
    inputTokens: 200_000,
    cachedInputTokens: 600_000,
    cacheWriteTokens: 200_000,
    outputTokens: 100_000,
    nativeCostUsd: null,
    pricingOverrides: {},
  });
  // 0.2M*3 + 0.6M*0.3 + 0.2M*3.75 + 0.1M*15 = 0.6 + 0.18 + 0.75 + 1.5 = 3.03
  assert.equal(claudeCost.costSource, "estimated");
  assert.equal(claudeCost.estimatedCostUsd, 3.03);

  // Native cost takes precedence over model estimate
  const nativeCost = computeSessionCost({
    provider: "agy",
    model: "gemini-2.5-pro",
    inputTokens: 500_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 50_000,
    nativeCostUsd: 0.77,
    pricingOverrides: {},
  });
  assert.equal(nativeCost.costSource, "native");
  assert.equal(nativeCost.nativeCostUsd, 0.77);
  assert.equal(nativeCost.estimatedCostUsd, null);

  // Unpriced model NEVER falls back to fake price or $0
  const unpriced = computeSessionCost({
    provider: "codex",
    model: "experimental-unlisted-v9",
    inputTokens: 500_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 50_000,
    nativeCostUsd: null,
    pricingOverrides: {},
  });
  assert.equal(unpriced.costSource, "unpriced");
  assert.equal(unpriced.nativeCostUsd, null);
  assert.equal(unpriced.estimatedCostUsd, null);
});

test("Monthly budgets evaluate ok / warn (80%) / exceeded (100%), subscription split, and settings recalculation preserves native rows", () => {
  const now = Date.parse("2026-12-05T12:00:00.000Z");

  upsertUsageLedgerAndQuotas(
    user.id,
    [
      // Codex estimated (will be detected as subscription via quota plan_type=pro)
      {
        hostId: host.id,
        provider: "codex",
        sessionId: "p-codex-1",
        hostName: host.config.name,
        workspacePath: "app",
        title: "Codex sub session",
        model: "gpt-5",
        turnCount: 3,
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 100_000,
        reasoningTokens: 0,
        totalTokens: 1_100_000,
        nativeCostUsd: null, // 1.25 + 1.0 = 2.25 USD
        startedAt: now - 3600_000,
        lastActivityAt: now - 1800_000,
        sourceMtimeMs: now,
        sourceSize: 100,
      },
      // Claude estimated (API mode)
      {
        hostId: host.id,
        provider: "claude-code",
        sessionId: "claude:p-claude-1",
        hostName: host.config.name,
        workspacePath: "app",
        title: "Claude API session",
        model: "claude-sonnet-4-5",
        turnCount: 2,
        inputTokens: 1_000_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 1_000_000,
        nativeCostUsd: null, // 3.00 USD
        startedAt: now - 3600_000,
        lastActivityAt: now - 900_000,
        sourceMtimeMs: now,
        sourceSize: 100,
      },
      // ACP native cost
      {
        hostId: host.id,
        provider: "agy",
        sessionId: "agy:p-native-1",
        hostName: host.config.name,
        workspacePath: "app",
        title: "ACP Native",
        model: "gemini-2.5-pro",
        turnCount: 1,
        inputTokens: 100_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 100_000,
        nativeCostUsd: 4.0,
        startedAt: now - 3600_000,
        lastActivityAt: now - 600_000,
        sourceMtimeMs: now,
        sourceSize: 100,
      },
      // Unpriced unknown model
      {
        hostId: host.id,
        provider: "codex",
        sessionId: "p-unpriced-1",
        hostName: host.config.name,
        workspacePath: "app",
        title: "Unknown model session",
        model: "mystery-model-x",
        turnCount: 1,
        inputTokens: 500_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        reasoningTokens: 0,
        totalTokens: 500_000,
        nativeCostUsd: null,
        startedAt: now - 3600_000,
        lastActivityAt: now - 300_000,
        sourceMtimeMs: now,
        sourceSize: 100,
      },
    ],
    [
      {
        hostId: host.id,
        provider: "codex",
        sampledAt: now,
        snapshot: {
          limitId: "codex",
          limitName: "Primary",
          planType: "pro",
          primary: { usedPercent: 35, windowMinutes: 300, resetsAt: now + 3600_000 },
          secondary: { usedPercent: 10, windowMinutes: 10080, resetsAt: now + 86_400_000 },
          credits: { hasCredits: true, unlimited: false, balance: 50 },
          spendControlReached: false,
          sampledAt: now,
        },
      },
    ],
    now,
  );

  // Configure budgets: global USD limit $10 (used = 2.25 + 3.00 + 4.00 = 9.25 -> 92.5% -> warn!)
  // claude-code USD limit $2.50 (used = 3.00 -> 120% -> exceeded!)
  // agy token limit 1_000_000 (used = 100_000 -> 10% -> ok!)
  const settings = defaultUsageUserSettings();
  settings.budgets.global = { monthlyUsdLimit: 10, monthlyTokenLimit: null, warnThresholdPercent: 80 };
  settings.budgets.byProvider["claude-code"] = {
    monthlyUsdLimit: 2.5,
    monthlyTokenLimit: null,
    warnThresholdPercent: 80,
  };
  settings.budgets.byProvider.agy = {
    monthlyUsdLimit: null,
    monthlyTokenLimit: 1_000_000,
    warnThresholdPercent: 80,
  };
  saveUsageSettingsAndRecalculate(user.id, settings, now);

  const overview = buildUsageOverview(user.id, { range: "7d" }, now);
  assert.equal(overview.totals.unpricedSessions, 1);
  assert.equal(overview.totals.unpricedTokens, 500_000);
  assert.equal(overview.byCost.nativeUsd, 4);
  assert.equal(overview.byCost.estimatedApiUsd, 3);
  assert.equal(overview.byCost.estimatedSubscriptionUsd, 2.25);
  assert.equal(overview.byCost.totalKnownUsd, 9.25);

  // Quotas remainingPercent = 100 - usedPercent
  assert.equal(overview.quotas.length, 1);
  assert.equal(overview.quotas[0]?.source, "native-rate-limit");
  assert.equal(overview.quotas[0]?.primary?.remainingPercent, 65);
  assert.equal(overview.quotas[0]?.secondary?.remainingPercent, 90);

  // Budgets: first item MUST be global
  assert.equal(overview.budgets[0]?.scope, "global");
  assert.equal(overview.budgets[0]?.status, "warn");
  assert.equal(overview.budgets[0]?.billingMode, "mixed");
  assert.equal(overview.budgets[0]?.usedUsd, 9.25);
  assert.equal(overview.budgets[0]?.remainingUsd, 0.75);

  const claudeBudget = overview.budgets.find((b) => b.scope === "claude-code");
  assert.equal(claudeBudget?.status, "exceeded");
  assert.equal(claudeBudget?.remainingUsd, 0);

  const agyBudget = overview.budgets.find((b) => b.scope === "agy");
  assert.equal(agyBudget?.status, "ok");
  assert.equal(agyBudget?.remainingTokens, 900_000);

  // Now add a pricing override for mystery-model-x and verify recalculation updates it while preserving native row
  settings.pricingOverrides["mystery-model-x"] = {
    inputPer1M: 2,
    cachedInputPer1M: 0.2,
    cacheWritePer1M: 0,
    outputPer1M: 8,
  };
  const recalc = saveUsageSettingsAndRecalculate(user.id, settings, now + 1000);
  assert.equal(recalc.recalculatedSessions, 3); // 3 non-native rows; native row untouched

  const rowsAfter = listLedgerRowsForUser(user.id);
  const nativeAfter = rowsAfter.find((r) => r.sessionId === "agy:p-native-1");
  assert.equal(nativeAfter?.costSource, "native");
  assert.equal(nativeAfter?.nativeCostUsd, 4);

  const mysteryAfter = rowsAfter.find((r) => r.sessionId === "p-unpriced-1");
  assert.equal(mysteryAfter?.costSource, "estimated");
  assert.equal(mysteryAfter?.estimatedCostUsd, 1); // 0.5M * 2 = 1.0

  // Verify usage_daily_buckets matches ledger totals
  const bucketTotals = dbMod.db
    .prepare(
      `SELECT SUM(sessions_count) AS s, SUM(native_cost_usd) AS nat, SUM(estimated_cost_usd) AS est
       FROM usage_daily_buckets WHERE user_id = ?`,
    )
    .get(user.id) as { s: number; nat: number; est: number };
  assert.equal(bucketTotals.s, 4);
  assert.equal(bucketTotals.nat, 4);
  assert.equal(Math.round(bucketTotals.est * 100) / 100, 6.25);
});

test("validateUsageUserSettings rejects unknown fields, negative prices, and invalid thresholds", () => {
  const valid = validateUsageUserSettings(defaultUsageUserSettings());
  assert.equal(valid.ok, true);

  assert.equal(validateUsageUserSettings({ ...defaultUsageUserSettings(), extra: 1 }).ok, false);
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      pricingOverrides: {
        bad: { inputPer1M: -1, cachedInputPer1M: 0, cacheWritePer1M: 0, outputPer1M: 0 },
      },
    }).ok,
    false,
  );
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      budgets: {
        global: { monthlyUsdLimit: 0, monthlyTokenLimit: null, warnThresholdPercent: 80 },
        byProvider: {},
      },
    }).ok,
    false,
  );
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      budgets: {
        global: { monthlyUsdLimit: 10, monthlyTokenLimit: null, warnThresholdPercent: 101 },
        byProvider: {},
      },
    }).ok,
    false,
  );
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
