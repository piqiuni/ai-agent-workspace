import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import { MobileProtocolError } from "../src/mobile/protocol/errors.js";
import type { UsageOverviewResponse } from "../src/usage/types.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-mobile-usage-source-"));
process.env.CODEX_HUB_DATA = dataDir;
process.env.CODEX_HUB_SECRET = "mobile-usage-source-test-secret";

const [
  dbModule,
  userModule,
  hostModule,
  storeModule,
  readModelModule,
  aggregationModule,
  usageValidationModule,
] = await Promise.all([
  import("../src/db.js"),
  import("../src/db/users.js"),
  import("../src/db/hosts.js"),
  import("../src/usage/store.js"),
  import("../src/mobile/usage/readModel.js"),
  import("../src/usage/aggregation.js"),
  import("../../mobile/src/features/usage/usageValidation.js"),
]);

const NOW = 1_800_000_000_000;
const USER_ID = "mobile-usage-source-user";
const EMPTY_USER_ID = "mobile-usage-empty-user";
const HOST_ID = "mobile-usage-host";
const GATEWAY_ID = "gw:v1:usage-source";
const HOST_NAME =
  "Studio PC C:\\Users\\alice\\private alice@example.com https://example.invalid/host";

after(() => {
  dbModule.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function authFor(userId: string) {
  return {
    userId,
    deviceId: "dev:v1:66666666-6666-4666-8666-666666666666",
    gatewayId: GATEWAY_ID,
    grantRevision: "3",
    grants: ["usage.read"],
    grantScopes: [
      {
        capability: "usage.read",
        resource: { kind: "gateway" as const, id: GATEWAY_ID },
        constraints: { readOnly: true as const },
      },
    ],
  };
}

test("real Gateway usage read model reuses aggregation with isolated synthetic ledger data", async () => {
  userModule.createUser({
    id: USER_ID,
    username: "mobile-usage-source",
    passwordHash: "not-a-real-password-hash",
    role: "member",
  });
  userModule.createUser({
    id: EMPTY_USER_ID,
    username: "mobile-usage-empty",
    passwordHash: "not-a-real-password-hash",
    role: "member",
  });
  hostModule.insertHost(USER_ID, HOST_ID, {
    name: HOST_NAME,
    kind: "local",
    enabled: true,
  });

  storeModule.upsertUsageLedgerAndQuotas(
    USER_ID,
    [
      {
        hostId: HOST_ID,
        provider: "codex",
        sessionId: "sess-native-1",
        hostName: HOST_NAME,
        workspacePath: "C:\\Users\\alice\\private\\repo",
        title: "Native session with secret token=sk-synthetic123456",
        model: "gpt-5.2",
        turnCount: 3,
        inputTokens: 200_000,
        cachedInputTokens: 80_000,
        cacheWriteTokens: 5_000,
        outputTokens: 20_000,
        reasoningTokens: 1_000,
        totalTokens: 226_000,
        nativeCostUsd: 1.25,
        startedAt: NOW - 7_200_000,
        lastActivityAt: NOW - 3_600_000,
        sourceMtimeMs: NOW,
        sourceSize: 512,
      },
      {
        hostId: HOST_ID,
        provider: "claude-code",
        sessionId: "claude:sess-estimated-1",
        hostName: HOST_NAME,
        workspacePath: "C:\\Users\\alice\\private\\repo",
        title: "Estimated session",
        model: "claude-sonnet-4-5",
        turnCount: 2,
        inputTokens: 100_000,
        cachedInputTokens: 50_000,
        cacheWriteTokens: 0,
        outputTokens: 10_000,
        reasoningTokens: 0,
        totalTokens: 160_000,
        nativeCostUsd: null,
        startedAt: NOW - 6_000_000,
        lastActivityAt: NOW - 1_800_000,
        sourceMtimeMs: NOW,
        sourceSize: 512,
      },
      {
        hostId: HOST_ID,
        provider: "codex",
        sessionId: "sess-estimated-codex-1",
        hostName: HOST_NAME,
        workspacePath: "C:\\Users\\alice\\private\\repo",
        title: "Estimated codex session",
        model: "gpt-5.2",
        turnCount: 1,
        inputTokens: 10_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 1_000,
        reasoningTokens: 0,
        totalTokens: 11_000,
        nativeCostUsd: null,
        startedAt: NOW - 4_000_000,
        lastActivityAt: NOW - 900_000,
        sourceMtimeMs: NOW,
        sourceSize: 128,
      },
      {
        hostId: HOST_ID,
        provider: "delegation",
        sessionId: "sess-unpriced-1",
        hostName: HOST_NAME,
        workspacePath: "C:\\Users\\alice\\private\\repo",
        title: "Unpriced session",
        model: null,
        turnCount: 1,
        inputTokens: 45_000,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 5_000,
        reasoningTokens: 0,
        totalTokens: 50_000,
        nativeCostUsd: null,
        startedAt: NOW - 2_000_000,
        lastActivityAt: NOW - 600_000,
        sourceMtimeMs: NOW,
        sourceSize: 256,
      },
    ],
    [
      {
        hostId: HOST_ID,
        provider: "codex",
        sampledAt: NOW - 1_000,
        snapshot: {
          limitId: "codex",
          limitName: "Codex https://example.invalid/quota",
          planType: "plus",
          primary: {
            usedPercent: 42.5,
            windowMinutes: 300,
            resetsAt: NOW + 3_600_000,
          },
          secondary: null,
          credits: { hasCredits: true, unlimited: false, balance: 7.5 },
          spendControlReached: false,
          sampledAt: NOW - 1_000,
        },
      },
    ],
    NOW,
  );

  const model = new readModelModule.GatewayMobileUsageReadModel({
    now: () => NOW,
  });
  const overview = await model.readOverview(
    authFor(USER_ID),
    { range: "7d" },
    new AbortController().signal,
  );
  assert.equal(overview.range, "7d");
  assert.equal(overview.generatedAt, NOW);
  assert.equal(overview.totals.sessionsCount, 4);
  assert.equal(overview.totals.unpricedSessions, 1);
  assert.equal(overview.totals.unpricedTokens, 50_000);
  assert.equal(overview.totals.nativeCostUsd, 1.25);
  assert.ok(overview.totals.estimatedCostUsd > 0);
  assert.ok(
    Math.abs(
      overview.totals.totalKnownCostUsd -
        (overview.byCost.nativeUsd +
          overview.byCost.estimatedApiUsd +
          overview.byCost.estimatedSubscriptionUsd),
    ) < 1e-9,
  );
  const codexModel = overview.byModel.find((entry) => entry.model === "gpt-5.2");
  assert.equal(codexModel?.costSource, "mixed");
  assert.equal(codexModel?.nativeCostUsd, 1.25);
  assert.ok((codexModel?.estimatedCostUsd ?? 0) > 0);
  assert.ok(
    Math.abs(
      (codexModel?.totalKnownCostUsd ?? 0) -
        ((codexModel?.nativeCostUsd ?? 0) + (codexModel?.estimatedCostUsd ?? 0)),
    ) < 1e-9,
  );
  const unpricedModel = overview.byModel.find((entry) => entry.model === "unknown");
  assert.equal(unpricedModel?.provider, "delegation");
  assert.equal(unpricedModel?.costSource, "unpriced");
  assert.equal(unpricedModel?.totalKnownCostUsd, 0);
  const delegation = overview.byProvider.find((entry) => entry.provider === "delegation");
  assert.equal(delegation?.unpricedSessions, 1);
  assert.equal(delegation?.unpricedTokens, 50_000);
  assert.equal(overview.byCost.unpricedSessions, 1);
  assert.equal(overview.byCost.unpricedTokens, 50_000);
  assert.equal(overview.quotas.length, 1);
  const quota = overview.quotas[0]!;
  assert.equal(quota.provider, "codex");
  assert.equal(quota.hostId, HOST_ID);
  assert.equal(quota.hostName, "Host");
  assert.equal(quota.primary?.usedPercent, 42.5);
  assert.equal(quota.primary?.remainingPercent, 57.5);
  assert.equal(quota.credits?.balance, 7.5);
  assert.equal(quota.planType, "plus");
  assert.equal(overview.syncMeta.hostsSynced, 1);
  assert.equal(overview.syncMeta.hostsTotal, 1);
  assert.equal(overview.syncMeta.stale, false);
  assert.equal(overview.budgets[0]?.scope, "global");
  assert.match(overview.budgets[0]?.monthUtc ?? "", /^\d{4}-\d{2}$/);
  assert.ok(overview.budgets.some((budget) => budget.scope === "claude-code"));

  const serialized = JSON.stringify(overview);
  for (const forbidden of [
    "C:\\\\Users",
    "alice@example.com",
    "alice",
    "private",
    "synthetic123456",
    "example.invalid",
    "workspacePath",
    '"daily":',
    '"timezone":',
    '"pricingFetchedAt":',
    '"pricingStale":',
    '"avgRpm":',
    '"avgTpm":',
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }
  assert.equal(serialized.includes("Native session"), false);
  assert.equal(serialized.includes("Estimated session"), false);
  assert.equal(serialized.includes(USER_ID), false);
  assert.deepEqual(overview.truncatedArrays, []);

  const beforeDelete = await aggregationModule.buildUsageOverviewAsync(
    USER_ID,
    { range: "7d" },
    NOW,
  );
  assert.equal(beforeDelete.syncMeta.hostsSynced, 1);
  assert.equal(beforeDelete.syncMeta.hostsTotal, 1);
  hostModule.deleteHost(USER_ID, HOST_ID);
  const afterDeleteRaw = await aggregationModule.buildUsageOverviewAsync(
    USER_ID,
    { range: "7d" },
    NOW,
  );
  assert.equal(afterDeleteRaw.syncMeta.hostsSynced, 1);
  assert.equal(afterDeleteRaw.syncMeta.hostsTotal, 1);
  const afterDelete = await model.readOverview(
    authFor(USER_ID),
    { range: "7d" },
    new AbortController().signal,
  );
  assert.equal(afterDelete.syncMeta.hostsSynced, 1);
  assert.equal(afterDelete.syncMeta.hostsTotal, 1);
  assert.ok(usageValidationModule.validateMobileUsageOverview(afterDelete));
  assert.deepEqual(afterDelete.truncatedArrays, []);
  assert.equal(afterDelete.totals.sessionsCount, 4);
  assert.equal(afterDelete.byCost.unpricedSessions, 1);

  const empty = await model.readOverview(
    authFor(EMPTY_USER_ID),
    { range: "30d" },
    new AbortController().signal,
  );
  assert.equal(empty.range, "30d");
  assert.equal(empty.totals.sessionsCount, 0);
  assert.equal(empty.totals.totalTokens, 0);
  assert.equal(empty.totals.cacheHitRate, null);
  assert.equal(empty.totals.totalKnownCostUsd, 0);
  assert.deepEqual(empty.byModel, []);
  assert.deepEqual(empty.byProvider, []);
  assert.deepEqual(empty.quotas, []);
  assert.equal(empty.budgets[0]?.status, "unconfigured");
  assert.equal(empty.syncMeta.lastSyncedAt, null);
  assert.equal(empty.syncMeta.hostsSynced, 0);
  assert.equal(empty.syncMeta.hostsTotal, 0);
  assert.equal(empty.syncMeta.stale, true);

  const failing = new readModelModule.GatewayMobileUsageReadModel({
    now: () => NOW,
    buildOverview: async () => {
      throw new Error(`failed at C:\\Users\\alice\\secret token=sk-synthetic123456`);
    },
  });
  await assert.rejects(
    () => failing.readOverview(authFor(USER_ID), { range: "7d" }, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError &&
      error.code === "internal_error" &&
      error.messageKey === "mobile.error.usage_unavailable" &&
      error.safeToRetrySameOperation === false &&
      !JSON.stringify(error).includes("alice") &&
      !JSON.stringify(error).includes("synthetic"),
  );

  const mismatched = new readModelModule.GatewayMobileUsageReadModel({
    now: () => NOW,
    settlePendingNotifications: () => undefined,
    buildOverview: async () =>
      ({ range: "7d" }) as unknown as UsageOverviewResponse,
  });
  await assert.rejects(
    () =>
      mismatched.readOverview(
        authFor(USER_ID),
        { range: "30d" },
        new AbortController().signal,
      ),
    (error: unknown) =>
      error instanceof MobileProtocolError &&
      error.code === "internal_error" &&
      error.messageKey === "mobile.error.usage_unavailable",
  );
});
