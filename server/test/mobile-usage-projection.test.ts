import assert from "node:assert/strict";
import test from "node:test";
import {
  MobileUsageProjectionError,
  projectMobileUsageOverview,
} from "../src/mobile/usage/index.js";
import type { UsageOverviewResponse } from "../src/usage/types.js";
export const MOBILE_USAGE_FIXTURE_NOW = 1_800_000_000_000;

export function mobileUsageOverviewFixture(): UsageOverviewResponse {
  const now = MOBILE_USAGE_FIXTURE_NOW;
  return {
    range: "7d",
    generatedAt: now,
    timezone: { offsetMinutes: 480, tzName: "Asia/Shanghai" },
    totals: {
      sessionsCount: 5,
      turnCount: 12,
      inputTokens: 900_000,
      cachedInputTokens: 200_000,
      cacheWriteTokens: 10_000,
      outputTokens: 120_000,
      reasoningTokens: 4_000,
      totalTokens: 1_034_000,
      cacheHitRate: 0.22,
      nativeCostUsd: 1.75,
      estimatedCostUsd: 2.25,
      totalKnownCostUsd: 4,
      unpricedTokens: 184_000,
      unpricedSessions: 1,
      avgRpm: 1.5,
      avgTpm: 2_000,
    },
    daily: [
      {
        day: "2026-12-04",
        dayUtc: "2026-12-04",
        sessionsCount: 5,
        turnCount: 12,
        inputTokens: 900_000,
        cachedInputTokens: 200_000,
        cacheWriteTokens: 10_000,
        outputTokens: 120_000,
        reasoningTokens: 4_000,
        totalTokens: 1_034_000,
        nativeCostUsd: 1.75,
        estimatedCostUsd: 2.25,
        totalKnownCostUsd: 4,
        byModel: [
          { model: "gpt-5.2", provider: "codex", tokens: 600_000, costUsd: 1.25 },
        ],
      },
    ],
    byModel: [
      {
        model: "gpt-5.2",
        provider: "codex",
        sessionsCount: 1,
        totalTokens: 600_000,
        inputTokens: 500_000,
        cachedInputTokens: 120_000,
        cacheWriteTokens: 10_000,
        outputTokens: 80_000,
        reasoningTokens: 2_000,
        cacheHitRate: 0.2,
        nativeCostUsd: 1.25,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 1.25,
        costSource: "native",
      },
      {
        model: "claude-sonnet-4-5",
        provider: "claude-code",
        sessionsCount: 1,
        totalTokens: 250_000,
        inputTokens: 200_000,
        cachedInputTokens: 60_000,
        cacheWriteTokens: 0,
        outputTokens: 35_000,
        reasoningTokens: 0,
        cacheHitRate: 0.3,
        nativeCostUsd: 0,
        estimatedCostUsd: 2,
        totalKnownCostUsd: 2,
        costSource: "estimated",
      },
      {
        model: "gemini-2.5-pro",
        provider: "agy",
        sessionsCount: 2,
        totalTokens: 100_000,
        inputTokens: 90_000,
        cachedInputTokens: 20_000,
        cacheWriteTokens: 0,
        outputTokens: 5_000,
        reasoningTokens: 2_000,
        cacheHitRate: 0.2,
        nativeCostUsd: 0.5,
        estimatedCostUsd: 0.25,
        totalKnownCostUsd: 0.75,
        costSource: "native",
      },
      {
        model: "future-model",
        provider: "delegation",
        sessionsCount: 1,
        totalTokens: 84_000,
        inputTokens: 80_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 4_000,
        reasoningTokens: 0,
        cacheHitRate: 0,
        nativeCostUsd: 0,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 0,
        costSource: "unpriced",
      },
    ],
    byProvider: [
      {
        provider: "codex",
        billingMode: "subscription",
        sessionsCount: 1,
        totalTokens: 600_000,
        cacheHitRate: 0.2,
        nativeCostUsd: 1.25,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 1.25,
        unpricedTokens: 0,
        unpricedSessions: 0,
      },
      {
        provider: "claude-code",
        billingMode: "subscription",
        sessionsCount: 1,
        totalTokens: 250_000,
        cacheHitRate: 0.3,
        nativeCostUsd: 0,
        estimatedCostUsd: 2,
        totalKnownCostUsd: 2,
        unpricedTokens: 0,
        unpricedSessions: 0,
      },
      {
        provider: "agy",
        billingMode: "api",
        sessionsCount: 2,
        totalTokens: 100_000,
        cacheHitRate: 0.2,
        nativeCostUsd: 0.5,
        estimatedCostUsd: 0.25,
        totalKnownCostUsd: 0.75,
        unpricedTokens: 0,
        unpricedSessions: 0,
      },
      {
        provider: "delegation",
        billingMode: "api",
        sessionsCount: 1,
        totalTokens: 84_000,
        cacheHitRate: 0,
        nativeCostUsd: 0,
        estimatedCostUsd: 0,
        totalKnownCostUsd: 0,
        unpricedTokens: 84_000,
        unpricedSessions: 1,
      },
    ],
    byCost: {
      nativeUsd: 1.75,
      estimatedApiUsd: 0.25,
      estimatedSubscriptionUsd: 2,
      totalKnownUsd: 4,
      unpricedTokens: 184_000,
      unpricedSessions: 1,
    },
    quotas: [
      {
        source: "native-rate-limit",
        hostId: "host-studio",
        hostName: "Studio PC",
        provider: "codex",
        limitId: "codex",
        limitName: "Codex",
        planType: "plus",
        primary: {
          usedPercent: 30,
          remainingPercent: 70,
          windowMinutes: 300,
          resetsAt: now + 7_200_000,
          isResetting: true,
          projectedExhaustedAt: now + 9_999_999,
          bucketId: "bucket-secret",
          label: "owner label",
        },
        secondary: null,
        buckets: [],
        credits: { hasCredits: true, unlimited: false, balance: 12.5 },
        spendControlReached: false,
        sampledAt: now - 1_000,
        windowUsage: { tokens5h: 1, sessions5h: 1, tokens7d: 2, sessions7d: 1 },
        detectionSource: "local-cache",
        noQuotaReason: null,
      },
      {
        source: "native-rate-limit",
        hostId: "../../host/secret",
        hostName: "C:\\Users\\alice\\secret https://example.invalid/private",
        provider: "codex",
        limitId: "sk-synthetic123456",
        limitName: "sk-synthetic123456",
        planType: "https://example.invalid/plan",
        primary: {
          usedPercent: 30.005,
          remainingPercent: 10,
          windowMinutes: 300,
          resetsAt: now + 3_600_000,
        },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: -5 },
        spendControlReached: null,
        sampledAt: now - 2_000,
      },
      {
        source: "native-rate-limit",
        hostId: "host-empty",
        hostName: "Empty Host",
        provider: "agy",
        limitId: "agy-empty",
        limitName: null,
        planType: null,
        primary: null,
        secondary: null,
        credits: null,
        spendControlReached: null,
        sampledAt: now - 3_000,
      },
    ],
    subscriptionWindows: [
      {
        provider: "codex",
        planType: "plus",
        detectionSource: "local-cache",
        tokens5h: 1,
        sessions5h: 1,
        tokens7d: 2,
        sessions7d: 1,
        primary: null,
        secondary: null,
        sampledAt: now - 1_000,
      },
    ],
    budgets: [
      {
        source: "user-budget",
        scope: "global",
        month: "2026-01",
        monthUtc: "2026-01",
        billingMode: "mixed",
        monthlyUsdLimit: 10,
        monthlyTokenLimit: 2_000_000,
        warnThresholdPercent: 80,
        usedUsd: 8.8,
        remainingUsd: 1.2,
        usdUsedPercent: 88,
        usedTokens: 1_740_000,
        remainingTokens: 260_000,
        tokenUsedPercent: 87,
        status: "warn",
      },
      {
        source: "user-budget",
        scope: "codex",
        month: "2026-01",
        monthUtc: "2026-01",
        billingMode: "subscription",
        monthlyUsdLimit: null,
        monthlyTokenLimit: 1_000_000,
        warnThresholdPercent: 80,
        usedUsd: 0.5,
        remainingUsd: null,
        usdUsedPercent: null,
        usedTokens: 200_000,
        remainingTokens: 800_000,
        tokenUsedPercent: 20,
        status: "ok",
      },
    ],
    syncMeta: {
      lastSyncedAt: now - 60_000,
      hostsSynced: 2,
      hostsTotal: 3,
      stale: false,
      pricingFetchedAt: now - 30_000,
      pricingStale: false,
    },
  };
}


function sortedKeys(value: object): string[] {
  return Object.keys(value).sort();
}

test("mobile usage projection maps the strict public allowlist and drops owner-only fields", () => {
  const projected = projectMobileUsageOverview(mobileUsageOverviewFixture());
  assert.deepEqual(sortedKeys(projected), [
    "budgets",
    "byCost",
    "byModel",
    "byProvider",
    "generatedAt",
    "quotas",
    "range",
    "syncMeta",
    "totals",
    "truncatedArrays",
  ]);
  assert.deepEqual(projected.truncatedArrays, []);
  assert.equal(projected.range, "7d");
  assert.equal(projected.generatedAt, 1_800_000_000_000);
  assert.deepEqual(sortedKeys(projected.totals), [
    "cacheHitRate",
    "cacheWriteTokens",
    "cachedInputTokens",
    "estimatedCostUsd",
    "inputTokens",
    "nativeCostUsd",
    "outputTokens",
    "reasoningTokens",
    "sessionsCount",
    "totalKnownCostUsd",
    "totalTokens",
    "turnCount",
    "unpricedSessions",
    "unpricedTokens",
  ]);
  assert.deepEqual(sortedKeys(projected.byCost), [
    "estimatedApiUsd",
    "estimatedSubscriptionUsd",
    "nativeUsd",
    "totalKnownUsd",
    "unpricedSessions",
    "unpricedTokens",
  ]);
  assert.deepEqual(sortedKeys(projected.byProvider[0]!), [
    "billingMode",
    "cacheHitRate",
    "estimatedCostUsd",
    "nativeCostUsd",
    "provider",
    "sessionsCount",
    "totalKnownCostUsd",
    "totalTokens",
    "unpricedSessions",
    "unpricedTokens",
  ]);
  assert.deepEqual(sortedKeys(projected.byModel[0]!), [
    "cacheHitRate",
    "cacheWriteTokens",
    "cachedInputTokens",
    "costSource",
    "estimatedCostUsd",
    "inputTokens",
    "model",
    "nativeCostUsd",
    "outputTokens",
    "provider",
    "reasoningTokens",
    "sessionsCount",
    "totalKnownCostUsd",
    "totalTokens",
  ]);
  assert.deepEqual(sortedKeys(projected.budgets[0]!), [
    "billingMode",
    "monthUtc",
    "monthlyTokenLimit",
    "monthlyUsdLimit",
    "remainingTokens",
    "remainingUsd",
    "scope",
    "source",
    "status",
    "tokenUsedPercent",
    "usdUsedPercent",
    "usedTokens",
    "usedUsd",
    "warnThresholdPercent",
  ]);
  assert.deepEqual(sortedKeys(projected.syncMeta), [
    "hostsSynced",
    "hostsTotal",
    "lastSyncedAt",
    "stale",
  ]);
  assert.deepEqual(sortedKeys(projected.quotas[0]!), [
    "credits",
    "hostId",
    "hostName",
    "limitId",
    "limitName",
    "planType",
    "primary",
    "provider",
    "sampledAt",
    "secondary",
    "source",
    "spendControlReached",
  ]);
  assert.deepEqual(sortedKeys(projected.quotas[0]!.primary!), [
    "remainingPercent",
    "resetsAt",
    "usedPercent",
    "windowMinutes",
  ]);
  assert.deepEqual(sortedKeys(projected.quotas[0]!.credits!), [
    "balance",
    "hasCredits",
    "unlimited",
  ]);

  const serialized = JSON.stringify(projected);
  for (const forbidden of [
    "timezone",
    "Asia/Shanghai",
    "daily",
    "subscriptionWindows",
    "avgRpm",
    "avgTpm",
    "pricingFetchedAt",
    "pricingStale",
    "isResetting",
    "projectedExhaustedAt",
    "bucketId",
    "owner label",
    "buckets",
    "windowUsage",
    "detectionSource",
    "noQuotaReason",
    "remotePricingUrl",
    "workspacePath",
    "userId",
    "month\\\":\\\"2026-01\\\"",
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
  assert.equal(projected.quotas.length, 2);
  assert.equal(projected.syncMeta.hostsSynced, 2);
  assert.equal(projected.syncMeta.hostsTotal, 3);
  assert.equal(projected.budgets[0]?.scope, "global");
  assert.equal(projected.budgets[0]?.status, "warn");
  assert.equal(projected.budgets[1]?.status, "ok");
});

test("mobile usage projection redacts paths, URLs, secrets, and unsafe opaque IDs", () => {
  const projected = projectMobileUsageOverview(mobileUsageOverviewFixture());
  const quota = projected.quotas[1]!;
  assert.match(quota.hostId, /^host-[0-9a-f]{12}$/);
  assert.match(quota.limitId, /^limit-[0-9a-f]{12}$/);
  assert.equal(quota.credits?.balance, null);
  assert.equal(quota.hostName, "Host");
  assert.equal(quota.limitName, null);
  assert.equal(quota.planType, null);
  assert.equal(quota.primary?.usedPercent, 30.01);
  assert.equal(quota.primary?.remainingPercent, 69.99);
  const serialized = JSON.stringify(projected);
  for (const leaked of [
    "C:\\\\Users",
    "alice",
    "example.invalid",
    "sk-synthetic123456",
    "../../host/secret",
    "private",
  ]) {
    assert.equal(serialized.includes(leaked), false, leaked);
  }
});

test("mobile usage projection rejects or redacts full URL, POSIX/home path, email, identity, and control variants", () => {
  const variants = [
    "<alice@example.com>",
    "[alice@example.com]",
    "{alice@example.com}",
    "“alice@example.com”",
    "联系人：alice@example.com",
    "（alice@example.com）",
    "x/foo@example.com",
    "dir\\foo@example.com",
    "x/@alice",
    "<@alice>",
    "alice@example.com",
    "alice@prod-host",
    "@alice",
    "fullwidth＠example.com",
    "mailto:alice@example.com",
    "mailto:alice",
    "ftp://files.example.invalid/a",
    "file:///workspace/secret",
    "ssh://alice:secret@prod-host",
    "wss://user:pass@example.invalid/socket",
    "git+ssh://alice@example.invalid/repo",
    "/workspace/alice/secret",
    "/projects/acme/private",
    "/app/private",
    "~/models/private",
    "~alice/private",
    "~alice\\private",
    "\\Users\\alice\\secret",
    "\\workspace\\alice\\secret",
    "\\\\prod-host\\share\\secret",
    "//host/share",
    "\\\\?\\C:\\Users\\alice\\secret",
    "C:\\Users\\alice\\secret",
    "control\u0007char",
    "word\u2060joiner",
    "word\u200djoiner",
    "zero\u200bwidth",
    "bidi\u202eoverride",
  ];
  for (const variant of variants) {
    const raw = mobileUsageOverviewFixture();
    raw.quotas[0]!.hostName = variant;
    raw.quotas[0]!.limitName = variant;
    raw.quotas[0]!.planType = variant;
    raw.quotas[0]!.hostId = variant;
    raw.quotas[0]!.limitId = variant;
    raw.byModel[0]!.model = variant;
    const projected = projectMobileUsageOverview(raw);
    const quota = projected.quotas[0]!;
    const model = projected.byModel[0]!;
    assert.match(quota.hostId, /^host-[0-9a-f]{12}$/, variant);
    assert.match(quota.limitId, /^limit-[0-9a-f]{12}$/, variant);
    assert.equal(quota.hostName, "Host", variant);
    assert.equal(quota.limitName, null, variant);
    assert.equal(quota.planType, null, variant);
    assert.equal(model.model, "unknown", variant);
    assert.equal(JSON.stringify(projected).includes(variant), false, variant);
  }
});

test("mobile usage projection preserves unpriced, unknown, and empty semantics without fake zeroes", () => {
  const raw = mobileUsageOverviewFixture();
  raw.totals.sessionsCount = 1;
  raw.totals.turnCount = 1;
  raw.totals.inputTokens = 10_000;
  raw.totals.cachedInputTokens = 0;
  raw.totals.cacheWriteTokens = 0;
  raw.totals.outputTokens = 1_000;
  raw.totals.reasoningTokens = 0;
  raw.totals.totalTokens = 11_000;
  raw.totals.cacheHitRate = null;
  raw.totals.nativeCostUsd = 0;
  raw.totals.estimatedCostUsd = 0;
  raw.totals.totalKnownCostUsd = 0;
  raw.totals.unpricedTokens = 11_000;
  raw.totals.unpricedSessions = 1;
  raw.byModel = [
    {
      model: "unknown",
      provider: "delegation",
      sessionsCount: 1,
      totalTokens: 11_000,
      inputTokens: 10_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 1_000,
      reasoningTokens: 0,
      cacheHitRate: null,
      nativeCostUsd: 0,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 0,
      costSource: "unpriced",
    },
  ];
  raw.byProvider = [
    {
      provider: "delegation",
      billingMode: "api",
      sessionsCount: 1,
      totalTokens: 11_000,
      cacheHitRate: null,
      nativeCostUsd: 0,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 0,
      unpricedTokens: 11_000,
      unpricedSessions: 1,
    },
  ];
  raw.byCost = {
    nativeUsd: 0,
    estimatedApiUsd: 0,
    estimatedSubscriptionUsd: 0,
    totalKnownUsd: 0,
    unpricedTokens: 11_000,
    unpricedSessions: 1,
  };
  raw.quotas = [];
  raw.budgets = [
    {
      source: "user-budget",
      scope: "global",
      month: "2026-01",
      monthUtc: "2026-01",
      billingMode: "api",
      monthlyUsdLimit: null,
      monthlyTokenLimit: null,
      warnThresholdPercent: 80,
      usedUsd: 0,
      remainingUsd: null,
      usdUsedPercent: null,
      usedTokens: 0,
      remainingTokens: null,
      tokenUsedPercent: null,
      status: "unconfigured",
    },
  ];
  raw.syncMeta = {
    lastSyncedAt: null,
    hostsSynced: 0,
    hostsTotal: 0,
    stale: true,
    pricingFetchedAt: null,
    pricingStale: true,
  };

  const projected = projectMobileUsageOverview(raw);
  assert.equal(projected.totals.cacheHitRate, null);
  assert.equal(projected.totals.totalKnownCostUsd, 0);
  assert.equal(projected.totals.unpricedTokens, 11_000);
  assert.equal(projected.totals.unpricedSessions, 1);
  assert.equal(projected.byModel[0]?.costSource, "unpriced");
  assert.equal(projected.byModel[0]?.model, "unknown");
  assert.equal(projected.byModel[0]?.totalKnownCostUsd, 0);
  assert.equal(projected.byProvider[0]?.unpricedSessions, 1);
  assert.equal(projected.byCost.totalKnownUsd, 0);
  assert.equal(projected.byCost.unpricedTokens, 11_000);
  assert.equal(projected.budgets[0]?.status, "unconfigured");
  assert.equal(projected.syncMeta.lastSyncedAt, null);
  assert.equal(projected.syncMeta.stale, true);
});

test("mobile usage projection preserves mixed model costs and fails closed on invalid owner data", () => {
  const projected = projectMobileUsageOverview(mobileUsageOverviewFixture());
  const mixed = projected.byModel.find((entry) => entry.model === "gemini-2.5-pro");
  assert.equal(mixed?.costSource, "mixed");
  assert.equal(mixed?.totalKnownCostUsd, 0.75);
  assert.equal(mixed?.nativeCostUsd, 0.5);
  assert.equal(mixed?.estimatedCostUsd, 0.25);

  const negative = mobileUsageOverviewFixture();
  negative.byProvider[0]!.nativeCostUsd = -1;
  assert.throws(
    () => projectMobileUsageOverview(negative),
    (error: unknown) =>
      error instanceof MobileUsageProjectionError &&
      error.code === "usage_projection_invalid" &&
      error.message === "usage_projection_invalid",
  );

  const impossibleUnpriced = mobileUsageOverviewFixture();
  impossibleUnpriced.totals.sessionsCount = 0;
  impossibleUnpriced.totals.unpricedSessions = 1;
  assert.throws(() => projectMobileUsageOverview(impossibleUnpriced), MobileUsageProjectionError);

  const unknownProvider = mobileUsageOverviewFixture();
  unknownProvider.byModel[0]!.provider = "vendor-secret" as never;
  assert.throws(() => projectMobileUsageOverview(unknownProvider), MobileUsageProjectionError);

  const extraSecret = mobileUsageOverviewFixture() as unknown as Record<string, unknown>;
  extraSecret.apiKey = "sk-synthetic123456";
  const sanitized = projectMobileUsageOverview(
    extraSecret as unknown as ReturnType<typeof mobileUsageOverviewFixture>,
  );
  assert.equal(JSON.stringify(sanitized).includes("synthetic"), false);
});

test("mobile usage projection rejects inconsistent budget math and contradictory sync metadata", () => {
  const mutations: Array<(raw: ReturnType<typeof mobileUsageOverviewFixture>) => void> = [
    (raw) => { raw.budgets[0]!.remainingUsd = 0.5; },
    (raw) => { raw.budgets[0]!.usdUsedPercent = 50; },
    (raw) => { raw.budgets[0]!.remainingTokens = 250_000; },
    (raw) => { raw.budgets[0]!.tokenUsedPercent = 50; },
    (raw) => { raw.budgets[0]!.status = "ok"; },
    (raw) => { raw.budgets[1]!.remainingTokens = 700_000; },
    (raw) => { raw.budgets[1]!.tokenUsedPercent = 10; },
    (raw) => { raw.syncMeta.hostsTotal = 1; },
    (raw) => {
      raw.budgets[0] = {
        ...raw.budgets[0]!,
        monthlyUsdLimit: 1_000_000_000,
        usedUsd: 100,
        remainingUsd: 999_990_000,
        usdUsedPercent: 0,
        monthlyTokenLimit: null,
        remainingTokens: null,
        tokenUsedPercent: null,
        status: "ok",
      };
    },
  ];
  for (const mutate of mutations) {
    const raw = mobileUsageOverviewFixture();
    mutate(raw);
    assert.throws(() => projectMobileUsageOverview(raw), MobileUsageProjectionError);
  }
});

function largeUsageOverview(): UsageOverviewResponse {
  const raw = mobileUsageOverviewFixture();
  raw.byModel = Array.from({ length: 500 }, (_, index) => ({
    model: `model-${String(index).padStart(3, "0")}-${"x".repeat(100)}`,
    provider: (["codex", "claude-code", "agy", "delegation"] as const)[index % 4]!,
    sessionsCount: 1,
    totalTokens: 1_000,
    inputTokens: 900,
    cachedInputTokens: 100,
    cacheWriteTokens: 0,
    outputTokens: 100,
    reasoningTokens: 0,
    cacheHitRate: 0.1,
    nativeCostUsd: 0,
    estimatedCostUsd: 0,
    totalKnownCostUsd: 0,
    costSource: "unpriced",
  }));
  raw.quotas = Array.from({ length: 256 }, (_, index) => ({
    source: "native-rate-limit",
    hostId: `host-${index}`,
    hostName: `Host ${index} ${"h".repeat(60)}`,
    provider: "codex",
    limitId: `limit-${index}`,
    limitName: `Limit ${index} ${"l".repeat(60)}`,
    planType: `plan-${index}`,
    primary: {
      usedPercent: 30,
      remainingPercent: 70,
      windowMinutes: 300,
      resetsAt: 1_800_000_000_000,
    },
    secondary: null,
    credits: null,
    spendControlReached: false,
    sampledAt: 1_800_000_000_000,
  }));
  return raw;
}

function fullResponseBytes(overview: unknown): number {
  return Buffer.byteLength(
    JSON.stringify({
      v: 1,
      type: "response",
      replyTo: "00000000-0000-4000-8000-000000000000",
      ok: true,
      result: overview,
    }),
    "utf8",
  );
}

test("mobile usage projection deterministically trims arrays to the 64 KiB response budget", () => {
  const raw = largeUsageOverview();
  assert.ok(Buffer.byteLength(JSON.stringify(raw), "utf8") > 180_000);
  const projected = projectMobileUsageOverview(raw);
  assert.ok(fullResponseBytes(projected) <= 64 * 1024);
  assert.equal(projected.byModel.length, 0);
  assert.ok(projected.quotas.length > 0 && projected.quotas.length < 256);
  assert.equal(projected.totals.totalTokens, raw.totals.totalTokens);
  assert.equal(projected.budgets[0]?.scope, "global");
  assert.equal(projected.syncMeta.hostsSynced, 2);
  assert.deepEqual(projected.truncatedArrays, ["byModel", "quotas"]);

  const modelsHeavy = largeUsageOverview();
  modelsHeavy.quotas = mobileUsageOverviewFixture().quotas;
  const trimmedModels = projectMobileUsageOverview(modelsHeavy);
  assert.equal(trimmedModels.quotas.length, 2);
  assert.ok(trimmedModels.byModel.length > 0 && trimmedModels.byModel.length < 500);
  assert.ok(fullResponseBytes(trimmedModels) <= 64 * 1024);
  assert.equal(trimmedModels.byModel[0]?.model, modelsHeavy.byModel[0]?.model);
  assert.deepEqual(trimmedModels.truncatedArrays, ["byModel"]);

  const quotasHeavy = largeUsageOverview();
  quotasHeavy.byModel = mobileUsageOverviewFixture().byModel;
  const trimmedQuotas = projectMobileUsageOverview(quotasHeavy);
  assert.equal(trimmedQuotas.byModel.length, 4);
  assert.ok(trimmedQuotas.quotas.length > 0 && trimmedQuotas.quotas.length < 256);
  assert.ok(fullResponseBytes(trimmedQuotas) <= 64 * 1024);
  assert.deepEqual(trimmedQuotas.truncatedArrays, ["quotas"]);

  const base = mobileUsageOverviewFixture();
  const full = projectMobileUsageOverview(base);
  const fullBytes = Buffer.byteLength(JSON.stringify(full), "utf8");
  const exact = projectMobileUsageOverview(base, { maxResultBytes: fullBytes });
  assert.equal(exact.byModel.length, full.byModel.length);
  assert.equal(exact.quotas.length, full.quotas.length);
  assert.deepEqual(exact.truncatedArrays, []);
  const near = projectMobileUsageOverview(base, { maxResultBytes: fullBytes - 1 });
  assert.ok(Buffer.byteLength(JSON.stringify(near), "utf8") <= fullBytes - 1);
  assert.ok(
    near.byModel.length < full.byModel.length ||
      near.quotas.length < full.quotas.length,
  );
  assert.ok(near.truncatedArrays.length > 0);
  assert.throws(
    () => projectMobileUsageOverview(base, { maxResultBytes: 64 }),
    MobileUsageProjectionError,
  );
});
