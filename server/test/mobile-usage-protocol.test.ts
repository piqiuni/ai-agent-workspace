import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import {
  InMemoryOperationLedger,
  MobileProtocolRegistry,
  createMobileProtocolConnection,
  type MobileAuthContext,
} from "../src/mobile/protocol/index.js";
import {
  MOBILE_USAGE_READ_GRANT,
  registerMobileUsageProtocol,
} from "../src/mobile/protocol/usageAdapter.js";
import {
  GatewayMobileUsageReadModel,
  type MobileUsageOverviewBuilder,
} from "../src/mobile/usage/index.js";
import type { UsageOverviewResponse } from "../src/usage/types.js";

const GATEWAY_ID = "gw:v1:usage-protocol";
const NOW = 1_800_000_000_000;
const HELLO_REQUEST_ID = "11111111-1111-4111-8111-111111111111";
const MAX_CONTROL_BYTES = 64 * 1024;

function usageOverview(
  range: "today" | "7d" | "30d" | "all",
  large = false,
): UsageOverviewResponse {
  const raw: UsageOverviewResponse = {
    range,
    generatedAt: NOW,
    timezone: { offsetMinutes: 0, tzName: null },
    totals: {
      sessionsCount: 1,
      turnCount: 1,
      inputTokens: 1_000,
      cachedInputTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: 100,
      reasoningTokens: 0,
      totalTokens: 1_100,
      cacheHitRate: 0.5,
      nativeCostUsd: 0,
      estimatedCostUsd: 0,
      totalKnownCostUsd: 0,
      unpricedTokens: 0,
      unpricedSessions: 0,
      avgRpm: 0,
      avgTpm: 0,
    },
    daily: [],
    byModel: [],
    byProvider: [],
    byCost: {
      nativeUsd: 0,
      estimatedApiUsd: 0,
      estimatedSubscriptionUsd: 0,
      totalKnownUsd: 0,
      unpricedTokens: 0,
      unpricedSessions: 0,
    },
    quotas: [],
    subscriptionWindows: [],
    budgets: [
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
    ],
    syncMeta: {
      lastSyncedAt: null,
      hostsSynced: 0,
      hostsTotal: 0,
      stale: true,
      pricingFetchedAt: null,
      pricingStale: true,
    },
  };
  if (!large) return raw;
  raw.byModel = Array.from({ length: 500 }, (_, index) => ({
    model: `model-${String(index).padStart(3, "0")}-${"x".repeat(100)}`,
    provider: (["codex", "claude-code", "agy", "delegation"] as const)[index % 4]!,
    sessionsCount: 1,
    totalTokens: 1_100,
    inputTokens: 1_000,
    cachedInputTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 100,
    reasoningTokens: 0,
    cacheHitRate: 0.5,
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
      resetsAt: NOW,
    },
    secondary: null,
    credits: null,
    spendControlReached: false,
    sampledAt: NOW,
  }));
  return raw;
}

function auth(overrides: Partial<MobileAuthContext> = {}): MobileAuthContext {
  return {
    userId: "user-usage-protocol",
    deviceId: "device-usage-protocol",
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

function createStack(options: {
  readonly auth?: MobileAuthContext;
  readonly builder?: MobileUsageOverviewBuilder;
} = {}) {
  const authContext = options.auth ?? auth();
  const model = new GatewayMobileUsageReadModel({
    buildOverview:
      options.builder ??
      (async (_userId, query) => usageOverview(query.range, false)),
    now: () => NOW,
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
    auth: authContext,
    gatewayId: authContext.gatewayId,
    gatewayVersion: "0.1.73",
    registry,
    operationLedger: new InMemoryOperationLedger({ now: () => NOW }),
    now: () => NOW,
    randomUUID: () => {
      sequence += 1;
      return `00000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
    },
  });
  return { connection, delivered, authContext };
}

async function hello(
  connection: ReturnType<typeof createStack>["connection"],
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

function responseFor(delivered: readonly ProtocolMessage[], requestId: string): Response {
  const response = [...delivered]
    .reverse()
    .find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === requestId,
    );
  assert.ok(response, `missing response for ${requestId}`);
  assert.equal(validateResponse(response).ok, true);
  return response;
}

async function sendUsage(
  connection: ReturnType<typeof createStack>["connection"],
  delivered: readonly ProtocolMessage[],
  params: Record<string, unknown>,
): Promise<{ requestId: string; response: Response }> {
  const requestId = randomUUID();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method: "usage.overview",
    params,
  });
  return { requestId, response: responseFor(delivered, requestId) };
}

test("usage resource scopes work through the protocol while missing scopes and empty gatewayId fail closed", async () => {
  const usageScope = auth({
    grantScopes: [
      {
        capability: MOBILE_USAGE_READ_GRANT,
        resource: { kind: "usage", id: "usage:user-usage-protocol" },
        constraints: { readOnly: true },
      },
    ],
  });
  const usageStack = createStack({ auth: usageScope });
  await hello(usageStack.connection, usageStack.delivered);
  const usageResponse = await sendUsage(
    usageStack.connection,
    usageStack.delivered,
    { range: "7d" },
  );
  assert.equal(usageResponse.response.ok, true);
  const usageResult = (usageResponse.response as SuccessResponse).result as {
    range: string;
    truncatedArrays: string[];
  };
  assert.equal(usageResult.range, "7d");
  assert.deepEqual(usageResult.truncatedArrays, []);

  const missingScopes = createStack({ auth: auth({ grantScopes: undefined }) });
  await hello(missingScopes.connection, missingScopes.delivered);
  const missingResponse = await sendUsage(
    missingScopes.connection,
    missingScopes.delivered,
    { range: "7d" },
  );
  assert.equal(missingResponse.response.ok, false);
  assert.equal((missingResponse.response as ErrorResponse).error.code, "forbidden");

  const emptyGateway = createStack({
    auth: auth({
      gatewayId: "",
      grantScopes: [
        {
          capability: MOBILE_USAGE_READ_GRANT,
          resource: { kind: "usage", id: "usage:user-usage-protocol" },
          constraints: { readOnly: true },
        },
      ],
    }),
  });
  await hello(emptyGateway.connection, emptyGateway.delivered);
  const emptyGatewayResponse = await sendUsage(
    emptyGateway.connection,
    emptyGateway.delivered,
    { range: "7d" },
  );
  assert.equal(emptyGatewayResponse.response.ok, false);
  assert.equal((emptyGatewayResponse.response as ErrorResponse).error.code, "forbidden");
});

test("maximum usage arrays stay within the 64 KiB control frame budget and keep the connection usable", async () => {
  const stack = createStack({
    builder: async (_userId, query) => usageOverview(query.range, true),
  });
  await hello(stack.connection, stack.delivered);
  const first = await sendUsage(stack.connection, stack.delivered, { range: "7d" });
  assert.equal(first.response.ok, true);
  const responseBytes = Buffer.byteLength(JSON.stringify(first.response), "utf8");
  assert.ok(responseBytes <= MAX_CONTROL_BYTES, `${responseBytes} bytes`);
  const result = (first.response as SuccessResponse).result as {
    byModel: unknown[];
    quotas: unknown[];
    totals: { totalTokens: number };
    truncatedArrays: string[];
  };
  assert.equal(result.byModel.length, 0);
  assert.ok(result.quotas.length > 0 && result.quotas.length < 256);
  assert.equal(result.totals.totalTokens, 1_100);
  assert.deepEqual(result.truncatedArrays, ["byModel", "quotas"]);
  assert.equal(stack.connection.phase(), "ready");
  const second = await sendUsage(stack.connection, stack.delivered, { range: "30d" });
  assert.equal(second.response.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(second.response), "utf8") <= MAX_CONTROL_BYTES);
  assert.equal(stack.connection.phase(), "ready");
});

test("repeated and concurrent usage calls stay independent and deterministic", async () => {
  let active = 0;
  let maxActive = 0;
  const stack = createStack({
    builder: async (_userId, query) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return usageOverview(query.range, false);
    },
  });
  await hello(stack.connection, stack.delivered);
  const firstId = randomUUID();
  const secondId = randomUUID();
  await Promise.all([
    stack.connection.receive({
      v: 1,
      type: "request",
      requestId: firstId,
      method: "usage.overview",
      params: { range: "7d" },
    }),
    stack.connection.receive({
      v: 1,
      type: "request",
      requestId: secondId,
      method: "usage.overview",
      params: { range: "30d" },
    }),
  ]);
  const first = responseFor(stack.delivered, firstId);
  const second = responseFor(stack.delivered, secondId);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(((first as SuccessResponse).result as { range: string }).range, "7d");
  assert.equal(((second as SuccessResponse).result as { range: string }).range, "30d");
  assert.ok(maxActive >= 1);
  const repeatA = await sendUsage(stack.connection, stack.delivered, { range: "7d" });
  const repeatB = await sendUsage(stack.connection, stack.delivered, { range: "7d" });
  assert.deepEqual(
    (repeatA.response as SuccessResponse).result,
    (repeatB.response as SuccessResponse).result,
  );
  assert.equal(stack.connection.phase(), "ready");
});

test("protocol.cancel aborts an in-flight usage read without closing the connection", async () => {
  let release!: () => void;
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  let calls = 0;
  const stack = createStack({
    builder: async (_userId, query) => {
      calls += 1;
      if (calls === 1) {
        started();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return usageOverview(query.range, false);
    },
  });
  await hello(stack.connection, stack.delivered);
  const usageRequestId = randomUUID();
  const pending = stack.connection.receive({
    v: 1,
    type: "request",
    requestId: usageRequestId,
    method: "usage.overview",
    params: { range: "7d" },
  });
  await startedPromise;
  const cancelRequestId = randomUUID();
  await stack.connection.receive({
    v: 1,
    type: "request",
    requestId: cancelRequestId,
    method: "protocol.cancel",
    params: { targetRequestId: usageRequestId },
  });
  const cancelResponse = responseFor(stack.delivered, cancelRequestId);
  assert.equal(cancelResponse.ok, true);
  assert.deepEqual((cancelResponse as SuccessResponse).result, { cancelled: true });
  release();
  await pending;
  const cancelled = responseFor(stack.delivered, usageRequestId);
  assert.equal(cancelled.ok, false);
  assert.equal((cancelled as ErrorResponse).error.code, "conflict");
  assert.equal((cancelled as ErrorResponse).error.messageKey, "mobile.error.read_cancelled");
  assert.equal(stack.connection.phase(), "ready");
  const next = await sendUsage(stack.connection, stack.delivered, { range: "7d" });
  assert.equal(next.response.ok, true);
  assert.equal(stack.connection.phase(), "ready");
});
