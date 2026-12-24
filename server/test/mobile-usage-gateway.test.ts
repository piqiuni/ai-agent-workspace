import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  validateResponse,
  validateWelcome,
  type ErrorResponse,
  type ProtocolMessage,
  type Response,
  type SuccessResponse,
  type Welcome,
} from "@sovrel/mobile-contracts";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import {
  InMemoryOperationLedger,
  MobileProtocolError,
  MobileProtocolRegistry,
  createMobileProtocolConnection,
  type MobileAuthContext,
  type MobileProtocolConnection,
} from "../src/mobile/protocol/index.js";
import {
  MOBILE_USAGE_CAPABILITY,
  MOBILE_USAGE_READ_GRANT,
  MOBILE_USAGE_READ_METHOD,
  registerMobileUsageProtocol,
} from "../src/mobile/protocol/usageAdapter.js";
import {
  GatewayMobileUsageReadModel,
  type MobileUsageOverviewBuilder,
  type MobileUsageReadModel,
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


const GATEWAY_ID = "gw:v1:usage-test";
const HELLO_REQUEST_ID = "11111111-1111-4111-8111-111111111111";

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_usage_test");
  },
};

function usageAuth(overrides: Partial<MobileAuthContext> = {}): MobileAuthContext {
  return {
    userId: "user-usage-1",
    deviceId: "device-usage-1",
    gatewayId: GATEWAY_ID,
    grantRevision: "1",
    grants: [MOBILE_USAGE_READ_GRANT],
    grantScopes: [
      {
        capability: MOBILE_USAGE_READ_GRANT,
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true },
      },
    ],
    ...overrides,
  };
}

function harness(options: {
  readonly auth?: MobileAuthContext;
  readonly model?: MobileUsageReadModel;
  readonly builder?: MobileUsageOverviewBuilder;
} = {}) {
  const auth = options.auth ?? usageAuth();
  const model =
    options.model ??
    new GatewayMobileUsageReadModel({
      buildOverview:
        options.builder ??
        (async (_userId, query) => ({
          ...mobileUsageOverviewFixture(),
          range: query.range,
        })),
      now: () => MOBILE_USAGE_FIXTURE_NOW,
      settlePendingNotifications: () => undefined,
    });
  const registry = new MobileProtocolRegistry();
  registerMobileUsageProtocol(registry, model);
  const delivered: ProtocolMessage[] = [];
  let sequence = 100;
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: (message) => {
      delivered.push(message);
    },
    auth,
    gatewayId: GATEWAY_ID,
    gatewayVersion: "0.1.73",
    registry,
    operationLedger: new InMemoryOperationLedger({ now: () => MOBILE_USAGE_FIXTURE_NOW }),
    now: () => MOBILE_USAGE_FIXTURE_NOW,
    randomUUID: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
    },
  });
  return { connection, delivered, auth, registry, model };
}

async function hello(
  connection: MobileProtocolConnection,
  delivered: readonly ProtocolMessage[],
): Promise<Welcome> {
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: HELLO_REQUEST_ID,
    protocolVersions: [1],
    client: { platform: "android", appVersion: "1.0.0" },
  });
  const welcome = delivered.find((message): message is Welcome => message.type === "welcome");
  assert.ok(welcome);
  assert.equal(validateWelcome(welcome).ok, true);
  return welcome;
}

async function requestUsage(
  connection: MobileProtocolConnection,
  delivered: ProtocolMessage[],
  params: Record<string, unknown>,
): Promise<Response> {
  const requestId = randomUUID();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method: MOBILE_USAGE_READ_METHOD,
    params,
  });
  const response = [...delivered]
    .reverse()
    .find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === requestId,
    );
  assert.ok(response);
  assert.equal(validateResponse(response).ok, true);
  return response;
}

test("usage.read grants advertise and serve the allowlisted read-only overview over the protocol", async () => {
  const queried: Array<{ userId: string; query: unknown; now: number }> = [];
  const stack = harness({
    builder: async (userId, query, now) => {
      queried.push({ userId, query, now });
      return mobileUsageOverviewFixture();
    },
  });
  const welcome = await hello(stack.connection, stack.delivered);
  assert.equal(welcome.protocolVersion, 1);
  const capability = stack.registry.resolve(stack.auth).capabilities.find(
    (entry) => entry.id === MOBILE_USAGE_CAPABILITY,
  );
  assert.equal(capability?.support, "supported");
  assert.deepEqual(capability?.methods, [
    { name: MOBILE_USAGE_READ_METHOD, revision: 1, safety: "read" },
  ]);

  const response = await requestUsage(stack.connection, stack.delivered, { range: "7d" });
  assert.equal(response.ok, true);
  const result = (response as SuccessResponse).result as Record<string, unknown>;
  assert.deepEqual(Object.keys(result).sort(), [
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
  assert.equal(result.range, "7d");
  assert.deepEqual(result.truncatedArrays, []);
  assert.deepEqual(queried, [
    {
      userId: "user-usage-1",
      query: {
        range: "7d",
        hostId: null,
        provider: null,
        model: null,
        timezone: { offsetMinutes: 0, tzName: null },
      },
      now: MOBILE_USAGE_FIXTURE_NOW,
    },
  ]);
  const serialized = JSON.stringify(result);
  for (const forbidden of [
    "timezone",
    "daily",
    "subscriptionWindows",
    "avgRpm",
    "pricingFetchedAt",
    "C:\\\\Users",
    "example.invalid",
    "sk-synthetic123456",
    "host-studio-secret",
  ]) {
    assert.equal(serialized.includes(forbidden), false, forbidden);
  }

  await requestUsage(stack.connection, stack.delivered, { range: "30d" });
  assert.equal(queried[1]?.query && (queried[1].query as { range: string }).range, "30d");
});

test("usage capability and handler fail closed without grants, active scope, or valid params", async () => {
  const withoutGrant = harness({
    auth: usageAuth({ grants: [], grantScopes: [] }),
  });
  const noGrantWelcome = await hello(withoutGrant.connection, withoutGrant.delivered);
  const noGrantCapability = withoutGrant.registry
    .resolve(withoutGrant.auth)
    .capabilities.find((entry) => entry.id === MOBILE_USAGE_CAPABILITY);
  assert.equal(noGrantCapability?.support, "supported");
  assert.deepEqual(noGrantCapability?.methods, []);
  assert.ok(noGrantWelcome.capabilitySetDigest);
  const unsupported = await requestUsage(withoutGrant.connection, withoutGrant.delivered, {
    range: "7d",
  });
  assert.equal(unsupported.ok, false);
  assert.equal((unsupported as ErrorResponse).error.code, "unsupported_capability");

  const expired = harness({
    auth: usageAuth({
      grantScopes: [
        {
          capability: MOBILE_USAGE_READ_GRANT,
          resource: { kind: "gateway", id: GATEWAY_ID },
          constraints: { readOnly: true, expiresAt: MOBILE_USAGE_FIXTURE_NOW - 1 },
        },
      ],
    }),
  });
  await hello(expired.connection, expired.delivered);
  const expiredResponse = await requestUsage(expired.connection, expired.delivered, {
    range: "7d",
  });
  assert.equal(expiredResponse.ok, false);
  assert.equal((expiredResponse as ErrorResponse).error.code, "forbidden");

  const wrongGateway = harness({
    auth: usageAuth({
      grantScopes: [
        {
          capability: MOBILE_USAGE_READ_GRANT,
          resource: { kind: "gateway", id: "gw:v1:other" },
          constraints: { readOnly: true },
        },
      ],
    }),
  });
  await hello(wrongGateway.connection, wrongGateway.delivered);
  const wrongGatewayResponse = await requestUsage(
    wrongGateway.connection,
    wrongGateway.delivered,
    { range: "7d" },
  );
  assert.equal(wrongGatewayResponse.ok, false);
  assert.equal((wrongGatewayResponse as ErrorResponse).error.code, "forbidden");

  const valid = harness();
  await hello(valid.connection, valid.delivered);
  for (const params of [
    {},
    { range: "90d" },
    { range: "7d", ownerId: "user-other" },
    { range: 7 },
  ]) {
    const response = await requestUsage(valid.connection, valid.delivered, params);
    assert.equal(response.ok, false, JSON.stringify(params));
    const error = (response as ErrorResponse).error;
    assert.equal(error.code, "invalid_params");
    assert.equal(error.messageKey, "mobile.error.usage_invalid_params");
  }
});

test("usage projection and aggregation failures stay generic and never leak owner error text", async () => {
  const failing = harness({
    builder: async () => {
      throw new Error("C:\\Users\\alice\\secret token=sk-synthetic123456");
    },
  });
  await hello(failing.connection, failing.delivered);
  const response = await requestUsage(failing.connection, failing.delivered, { range: "7d" });
  assert.equal(response.ok, false);
  const error = (response as ErrorResponse).error;
  assert.equal(error.code, "internal_error");
  assert.equal(error.messageKey, "mobile.error.usage_unavailable");
  assert.equal(error.safeToRetrySameOperation, false);
  assert.equal(JSON.stringify(response).includes("alice"), false);
  assert.equal(JSON.stringify(response).includes("synthetic"), false);
  assert.equal(error.detail, undefined);

  const invalidOverview = harness({
    builder: async () => {
      const overview = mobileUsageOverviewFixture();
      overview.byCost.nativeUsd = -1;
      return overview;
    },
  });
  await hello(invalidOverview.connection, invalidOverview.delivered);
  const invalidResponse = await requestUsage(
    invalidOverview.connection,
    invalidOverview.delivered,
    { range: "7d" },
  );
  assert.equal(invalidResponse.ok, false);
  assert.equal((invalidResponse as ErrorResponse).error.code, "internal_error");
  assert.equal(
    (invalidResponse as ErrorResponse).error.messageKey,
    "mobile.error.usage_unavailable",
  );
});

test("direct usage read model checks grants, expiry, gateway scope, and aborts", async () => {
  const model = new GatewayMobileUsageReadModel({
    buildOverview: async (_userId, query) => ({
      ...mobileUsageOverviewFixture(),
      range: query.range,
    }),
    now: () => MOBILE_USAGE_FIXTURE_NOW,
    settlePendingNotifications: () => undefined,
  });
  const noGrant = usageAuth({ grants: [], grantScopes: [] });
  await assert.rejects(
    () => model.readOverview(noGrant, { range: "7d" }, new AbortController().signal),
    (error: unknown) =>
      error instanceof MobileProtocolError &&
      error.code === "forbidden" &&
      error.safeToRetrySameOperation === false,
  );
  const expired = usageAuth({
    grantScopes: [
      {
        capability: MOBILE_USAGE_READ_GRANT,
        resource: { kind: "gateway", id: GATEWAY_ID },
        constraints: { readOnly: true, expiresAt: MOBILE_USAGE_FIXTURE_NOW },
      },
    ],
  });
  await assert.rejects(
    () => model.readOverview(expired, { range: "7d" }, new AbortController().signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "forbidden",
  );
  const outOfScope = usageAuth({
    grantScopes: [
      {
        capability: MOBILE_USAGE_READ_GRANT,
        resource: { kind: "gateway", id: "gw:v1:other" },
        constraints: { readOnly: true },
      },
    ],
  });
  await assert.rejects(
    () => model.readOverview(outOfScope, { range: "7d" }, new AbortController().signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "forbidden",
  );

  const missingScopes = usageAuth({ grantScopes: undefined });
  await assert.rejects(
    () => model.readOverview(missingScopes, { range: "7d" }, new AbortController().signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "forbidden",
  );
  const emptyGateway = usageAuth({
    gatewayId: "",
    grantScopes: [
      {
        capability: MOBILE_USAGE_READ_GRANT,
        resource: { kind: "usage", id: "usage:user-usage-1" },
        constraints: { readOnly: true },
      },
    ],
  });
  await assert.rejects(
    () => model.readOverview(emptyGateway, { range: "7d" }, new AbortController().signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "forbidden",
  );
  const usageScoped = usageAuth({
    grantScopes: [
      {
        capability: MOBILE_USAGE_READ_GRANT,
        resource: { kind: "usage", id: "usage:user-usage-1" },
        constraints: { readOnly: true },
      },
    ],
  });
  const overview = await model.readOverview(
    usageScoped,
    { range: "today" },
    new AbortController().signal,
  );
  assert.equal(overview.range, "today");
  assert.equal(overview.totals.totalKnownCostUsd, 4);

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => model.readOverview(usageAuth(), { range: "7d" }, controller.signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "deadline_exceeded",
  );
  const unauthenticated = usageAuth({ userId: "" });
  await assert.rejects(
    () => model.readOverview(unauthenticated, { range: "7d" }, new AbortController().signal),
    (error: unknown) => error instanceof MobileProtocolError && error.code === "unauthenticated",
  );
});

test("production startup registers the real usage projection behind usage.read", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x42),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
  });
  try {
    const granted = runtime.registry.resolve(usageAuth());
    const capability = granted.capabilities.find(
      (entry) => entry.id === MOBILE_USAGE_CAPABILITY,
    );
    assert.equal(capability?.support, "supported");
    assert.deepEqual(capability?.methods, [
      { name: MOBILE_USAGE_READ_METHOD, revision: 1, safety: "read" },
    ]);
    const ungranted = runtime.registry.resolve(usageAuth({ grants: [], grantScopes: [] }));
    const ungrantedCapability = ungranted.capabilities.find(
      (entry) => entry.id === MOBILE_USAGE_CAPABILITY,
    );
    assert.deepEqual(ungrantedCapability?.methods, []);
  } finally {
    await runtime.close();
    database.close();
  }
});
