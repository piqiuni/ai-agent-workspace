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
  fetchRemotePricingCatalog,
  parseRemotePricingPayload,
  validateRemotePricingUrl,
} = await import("../src/usage/remotePricing.js");
const {
  listLedgerRowsForUser,
  repriceUnpricedLedgerForUser,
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
  assert.equal(DEFAULT_PRICING_CATALOG.length, 40);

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
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      remotePricingUrl: "http://example.com/prices.json",
    }).ok,
    false,
  );
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      remotePricingUrl: "https://127.0.0.1/prices.json",
    }).ok,
    false,
  );
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      modelAliases: { "gpt-5": "gpt-5" },
    }).ok,
    false,
  );
  assert.equal(
    validateUsageUserSettings({
      ...defaultUsageUserSettings(),
      remotePricingUrl: "https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json",
      modelAliases: { "deepseek v4.1flash self-deploy": "deepseek-chat" },
    }).ok,
    true,
  );
});

test("Sub2API/LiteLLM remote pricing URL security, parser, size/redirect guards, and alias resolution priority", async () => {
  // URL validation: allow https public, reject http/file/loopback/private/creds
  assert.equal(
    validateRemotePricingUrl("https://raw.githubusercontent.com/Wei-Shaw/model-price-repo/main/model_prices_and_context_window.json").ok,
    true,
  );
  for (const badUrl of [
    "http://raw.githubusercontent.com/prices.json",
    "file:///etc/passwd",
    "https://localhost/prices.json",
    "https://127.0.0.1/prices.json",
    "https://10.0.0.1/prices.json",
    "https://172.16.0.5/prices.json",
    "https://192.168.1.2/prices.json",
    "https://169.254.169.254/latest/meta-data",
    "https://[::1]/prices.json",
    "https://user:pass@example.com/prices.json",
  ]) {
    assert.equal(validateRemotePricingUrl(badUrl).ok, false, `expected ${badUrl} to be rejected`);
  }

  // LiteLLM / Sub2API per-token -> per-1M conversion + provider prefix indexing
  const parsed = parseRemotePricingPayload({
    sample_spec: { input_cost_per_token: 0, output_cost_per_token: 0 },
    "deepseek/deepseek-chat": {
      input_cost_per_token: 0.00000027,
      output_cost_per_token: 0.0000011,
      cache_read_input_token_cost: 0.00000007,
      cache_creation_input_token_cost: 0.0000003,
    },
    "gpt-5.2": {
      input_cost_per_token: 0.000002,
      output_cost_per_token: 0.000016,
      cache_read_input_token_cost: 0.0000002,
    },
  });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.prices.get("deepseek-chat")?.inputPer1M, 0.27);
  assert.equal(parsed.prices.get("deepseek-chat")?.outputPer1M, 1.1);
  assert.equal(parsed.prices.get("deepseek-chat")?.cachedInputPer1M, 0.07);
  assert.equal(parsed.prices.get("deepseek-chat")?.cacheWritePer1M, 0.3);

  // Resolution priority: override > alias > remote > builtin > unpriced
  const overrides = {
    "my-vip-model": { inputPer1M: 9, cachedInputPer1M: 1, cacheWritePer1M: 0, outputPer1M: 18 },
  };
  const modelAliases = {
    "deepseek v4.1flash self-deploy": "deepseek-chat",
    "gpt-6.2-astra": "gpt-5.2",
  };
  const viaOverride = resolveModelPrice("my-vip-model", overrides, {
    modelAliases,
    remotePrices: parsed.prices,
  });
  assert.equal(viaOverride.source, "override");
  assert.equal(viaOverride.price?.inputPer1M, 9);

  const viaAliasToRemote = resolveModelPrice("deepseek v4.1flash self-deploy", overrides, {
    modelAliases,
    remotePrices: parsed.prices,
  });
  assert.equal(viaAliasToRemote.source, "remote");
  assert.equal(viaAliasToRemote.matchedRule, "deepseek v4.1flash self-deploy -> deepseek-chat");
  assert.equal(viaAliasToRemote.price?.inputPer1M, 0.27);

  // Remote beats built-in when both contain gpt-5.2 (remote=$2.0 vs builtin=$1.75)
  const viaRemote = resolveModelPrice("gpt-5.2", {}, { remotePrices: parsed.prices });
  assert.equal(viaRemote.source, "remote");
  assert.equal(viaRemote.price?.inputPer1M, 2);

  // Built-in still serves models absent from remote
  const viaBuiltin = resolveModelPrice("claude-sonnet-4-5", {}, { remotePrices: parsed.prices });
  assert.equal(viaBuiltin.source, "builtin");
  assert.equal(viaBuiltin.price?.inputPer1M, 3);

  // Fetcher rejects redirects to private IPs and oversized payloads
  const redirectBlocked = await fetchRemotePricingCatalog("https://prices.example.com/list.json", {
    fetcher: (async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://127.0.0.1/secret.json" },
      })) as typeof fetch,
  });
  assert.equal(redirectBlocked.ok, false);

  const sizeBlocked = await fetchRemotePricingCatalog("https://prices.example.com/big.json", {
    maxBytes: 1024,
    fetcher: (async () =>
      new Response("x".repeat(2048), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch,
  });
  assert.equal(sizeBlocked.ok, false);
});

test("Fuzzy model normalization matches self-deploy, spacing, and provider-prefixed variants while preserving boundary safety", () => {
  const remotePrices = new Map([
    [
      "deepseek-v4.1-flash",
      { inputPer1M: 0.14, cachedInputPer1M: 0.035, cacheWritePer1M: 0, outputPer1M: 0.28 },
    ],
  ]);

  const fuzzy1 = resolveModelPrice("deepseek v4.1flash self-deploy", {}, { remotePrices });
  assert.equal(fuzzy1.source, "remote");
  assert.equal(fuzzy1.matchedRule, "deepseek-v4.1-flash");
  assert.equal(fuzzy1.price?.inputPer1M, 0.14);

  const fuzzy2 = resolveModelPrice("openai/gpt-5.2-20260115", {}, {});
  assert.equal(fuzzy2.source, "builtin");
  assert.equal(fuzzy2.matchedRule, "gpt-5.2");

  // Boundary safety remains strict: o300-custom must NOT match o3
  const safe = resolveModelPrice("o300-custom", {}, {});
  assert.equal(safe.source, "none");
  assert.equal(safe.price, null);
});

test("Built-in DeepSeek, GPT-6, Claude 5, and Gemini 4 baselines eliminate unpriced frontier/self-deploy models while respecting overrides & remote priority", () => {
  const expectedBuiltins: Array<[string, string]> = [
    ["deepseek-v4.1-flash", "deepseek-v4.1-flash"],
    ["deepseek v4.1flash self-deploy", "deepseek-v4.1-flash"],
    ["deepseek-v4", "deepseek-v4"],
    ["deepseek-v3", "deepseek-v3"],
    ["deepseek-r1", "deepseek-r1"],
    ["deepseek-chat", "deepseek-chat"],
    ["deepseek-reasoner", "deepseek-reasoner"],
    ["gpt-6.2-sol", "gpt-6.2-sol"],
    ["gpt-6.1-sol", "gpt-6.1-sol"],
    ["gpt-6.2-astra", "gpt-6.2-astra"],
    ["gpt-6-preview", "gpt-6"],
    ["claude-opus-5-5", "claude-opus-5-5"],
    ["claude-opus-5.5", "claude-opus-5-5"],
    ["claude-sonnet-5-5", "claude-sonnet-5-5"],
    ["claude-haiku-5-5", "claude-haiku-5-5"],
    ["gemini-4-neon", "gemini-4-neon"],
    ["gemini-4-neon-high", "gemini-4-neon-high"],
    ["gemini-4-argon", "gemini-4-argon"],
    ["gemini-4-hydrogen", "gemini-4-hydrogen"],
    ["gemini-4-hydrogen-tiered-high", "gemini-4-hydrogen"],
    ["gemini-4-carbon-high", "gemini-4-carbon"],
    ["gemini-3.8-flash", "gemini-3.8-flash"],
  ];

  for (const [modelName, expectedRule] of expectedBuiltins) {
    const resolved = resolveModelPrice(modelName, {}, {});
    assert.equal(resolved.source, "builtin", `expected builtin match for ${modelName}`);
    assert.equal(resolved.matchedRule, expectedRule, `unexpected matchedRule for ${modelName}`);
    assert.ok((resolved.price?.inputPer1M ?? 0) > 0);
  }

  // AGY disjoint uncached input token math (input_tokens is uncached, cache_read_tokens is cached)
  assert.equal(computeUncachedInputTokens("agy", 10_000, 40_000), 10_000);
  assert.equal(computeCacheHitRate("agy", 10_000, 40_000, 0), 0.8);
  const agyCost = computeSessionCost({
    provider: "agy",
    model: "gemini-4-neon-high",
    inputTokens: 1_000_000,
    cachedInputTokens: 2_000_000,
    cacheWriteTokens: 0,
    outputTokens: 100_000,
    nativeCostUsd: null,
    pricingOverrides: {},
  });
  // 1M * 2.5 + 2M * 0.625 + 0.1M * 15 = 2.5 + 1.25 + 1.5 = 5.25
  assert.equal(agyCost.costSource, "estimated");
  assert.equal(agyCost.estimatedCostUsd, 5.25);

  // repriceUnpricedLedgerForUser repairs legacy unpriced DeepSeek rows while keeping unknown models unpriced
  const now = Date.parse("2026-12-05T14:00:00.000Z");
  dbMod.db
    .prepare(
      `INSERT INTO session_usage_ledger (
        user_id, host_id, provider, session_id, host_name, workspace_path, title, model, models_json,
        parser_version, turn_count, input_tokens, cached_input_tokens, cache_write_tokens,
        output_tokens, reasoning_tokens, total_tokens, native_cost_usd, estimated_cost_usd,
        cost_source, started_at, last_activity_at, source_mtime_ms, source_size, synced_at
      ) VALUES (?, ?, 'codex', 'legacy-ds-1', 'Pricing Host', 'app', 'Legacy DS', 'deepseek v4.1flash self-deploy',
        '["deepseek v4.1flash self-deploy"]', 2, 2, 1000000, 0, 0, 500000, 0, 1500000, NULL, NULL,
        'unpriced', ?, ?, ?, 100, ?)`,
    )
    .run(user.id, host.id, now - 60_000, now, now, now);
  const repriced = repriceUnpricedLedgerForUser(user.id, now + 500);
  assert.equal(repriced, 1);
  const dsRow = listLedgerRowsForUser(user.id).find((r) => r.sessionId === "legacy-ds-1");
  assert.equal(dsRow?.costSource, "estimated");
  assert.equal(dsRow?.estimatedCostUsd, 0.28); // 1M*0.14 + 0.5M*0.28
});

test.after(() => {
  dbMod.db.close();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});
