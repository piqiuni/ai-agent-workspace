import assert from "node:assert/strict";
import test from "node:test";
import type { RelayJoinAuthRequest } from "../src/authorizer.js";
import {
  PublicRelayControlPlane,
  PublicRelayError,
  type PublicAccountQuotas,
  type PublicPolicyConfig,
} from "../src/control/index.js";

const METADATA_KEY = Buffer.alloc(32, 0x61);
const WINDOW_MS = 1_000;

function createPlane(
  now: () => number,
  policy: Partial<PublicPolicyConfig> = {},
): PublicRelayControlPlane {
  return new PublicRelayControlPlane({
    now,
    metadataHmacKey: METADATA_KEY,
    policy: { rateWindowMs: WINDOW_MS, ...policy },
  });
}

function quotas(overrides: Partial<PublicAccountQuotas>): PublicAccountQuotas {
  return {
    maxDevices: 50,
    maxRoutes: 100,
    maxRoutesPerDevice: 25,
    maxJoinAttemptsPerWindow: 300,
    maxControlRequestsPerWindow: 300,
    maxCredentialIssuesPerWindow: 60,
    ...overrides,
  };
}

function expectRelayError(operation: () => unknown, code: string): PublicRelayError {
  let found: PublicRelayError | null = null;
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof PublicRelayError);
    assert.equal(error.code, code);
    found = error;
    return true;
  });
  assert.ok(found);
  return found;
}

function joinRequest(
  routeId: string,
  credential: Buffer,
  remoteAddress: string,
): RelayJoinAuthRequest {
  return {
    connectionId: "conn-limit",
    role: "mobile",
    routeId,
    credential,
    remoteAddress,
  };
}

test("account, device, route, and active credential quotas reject excess allocations", () => {
  const now = 70_000;
  const plane = createPlane(() => now, {
    maxAccounts: 1,
    maxActiveCredentialsPerRoute: 1,
  });
  const created = plane.createAccount({
    displayName: "limited-account",
    quotas: {
      maxDevices: 6,
      maxRoutes: 2,
      maxRoutesPerDevice: 1,
      maxCredentialIssuesPerWindow: 100,
    },
  });
  expectRelayError(
    () => plane.createAccount({ displayName: "over-account-cap" }),
    "quota_exceeded",
  );

  const accountId = created.account.accountId;
  const gw1 = plane.registerDevice(accountId, { kind: "gateway", displayName: "gw1" });
  const m1 = plane.registerDevice(accountId, { kind: "mobile", displayName: "m1" });
  const gw2 = plane.registerDevice(accountId, { kind: "gateway", displayName: "gw2" });
  const m2 = plane.registerDevice(accountId, { kind: "mobile", displayName: "m2" });
  const gw3 = plane.registerDevice(accountId, { kind: "gateway", displayName: "gw3" });
  const m3 = plane.registerDevice(accountId, { kind: "mobile", displayName: "m3" });
  expectRelayError(
    () => plane.registerDevice(accountId, { kind: "gateway", displayName: "gw-over" }),
    "quota_exceeded",
  );

  const route1 = plane.registerRoute(accountId, {
    gatewayDeviceId: gw1.deviceId,
    mobileDeviceId: m1.deviceId,
    label: "route-1",
  });
  expectRelayError(
    () =>
      plane.registerRoute(accountId, {
        gatewayDeviceId: gw1.deviceId,
        mobileDeviceId: m2.deviceId,
        label: "per-device-over",
      }),
    "quota_exceeded",
  );
  const route2 = plane.registerRoute(accountId, {
    gatewayDeviceId: gw2.deviceId,
    mobileDeviceId: m2.deviceId,
    label: "route-2",
  });
  expectRelayError(
    () =>
      plane.registerRoute(accountId, {
        gatewayDeviceId: gw3.deviceId,
        mobileDeviceId: m3.deviceId,
        label: "account-route-over",
      }),
    "quota_exceeded",
  );

  const gatewayCredential = plane.issueJoinCredential(accountId, route1.routeId, "gateway", {
    ttlMs: 250,
  });
  const capacityError = expectRelayError(
    () => plane.issueJoinCredential(accountId, route1.routeId, "gateway", { ttlMs: 250 }),
    "capacity_exceeded",
  );
  assert.equal(capacityError.retryAfterMs, 250);
  const mobileCredential = plane.issueJoinCredential(accountId, route1.routeId, "mobile", {
    ttlMs: 250,
  });
  assert.equal(mobileCredential.status, "active");
  assert.equal(plane.listJoinCredentials(accountId, route2.routeId).length, 0);

  assert.equal(plane.getAccount(accountId).quotas.maxRoutes, 2);
  assert.ok(gatewayCredential.expiresAt > now);
});

test("credential issue budgets return deterministic retry-after backpressure", () => {
  let now = 80_000;
  const plane = createPlane(() => now, { rateWindowMs: WINDOW_MS });
  const created = plane.createAccount({
    displayName: "issue-budget",
    quotas: quotas({ maxCredentialIssuesPerWindow: 2 }),
  });
  const accountId = created.account.accountId;
  const gateway = plane.registerDevice(accountId, { kind: "gateway", displayName: "gw" });
  const mobile = plane.registerDevice(accountId, { kind: "mobile", displayName: "mobile" });
  const route = plane.registerRoute(accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
  });

  plane.issueJoinCredential(accountId, route.routeId, "gateway");
  plane.issueJoinCredential(accountId, route.routeId, "mobile");
  const limited = expectRelayError(
    () => plane.issueJoinCredential(accountId, route.routeId, "gateway"),
    "rate_limited",
  );
  assert.equal(limited.retryAfterMs, WINDOW_MS / 2);
  now += WINDOW_MS / 2;
  assert.equal(
    plane.issueJoinCredential(accountId, route.routeId, "gateway").status,
    "active",
  );
});

test("IP join rate limiting applies backpressure without starving other addresses", () => {
  const now = 90_000;
  const plane = createPlane(() => now, { joinAttemptsPerIp: 1 });
  const created = plane.createAccount({ displayName: "ip-limit" });
  const accountId = created.account.accountId;
  const gateway = plane.registerDevice(accountId, { kind: "gateway", displayName: "gw" });
  const mobile = plane.registerDevice(accountId, { kind: "mobile", displayName: "mobile" });
  const route = plane.registerRoute(accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
  });
  const first = plane.issueJoinCredential(accountId, route.routeId, "mobile");
  const wrong = Buffer.alloc(16, 0x7f);

  assert.deepEqual(
    plane.authorizeJoin(joinRequest(route.routeId, wrong, "203.0.113.10")),
    { allowed: false, reason: "credential_invalid" },
  );
  const limited = plane.authorizeJoin(
    joinRequest(route.routeId, Buffer.from(first.token, "utf8"), "203.0.113.10"),
  );
  assert.deepEqual(limited, {
    allowed: false,
    reason: "rate_limited",
    retryAfterMs: WINDOW_MS,
  });
  assert.deepEqual(
    plane.authorizeJoin(
      joinRequest(route.routeId, Buffer.from(first.token, "utf8"), "203.0.113.11"),
    ),
    { allowed: true },
  );
});

test("per-account join budgets are isolated and return retry-after", () => {
  const now = 100_000;
  const plane = createPlane(() => now, { joinAttemptsPerIp: 100 });
  const alpha = plane.createAccount({
    displayName: "alpha-join",
    quotas: quotas({ maxJoinAttemptsPerWindow: 1 }),
  });
  const beta = plane.createAccount({
    displayName: "beta-join",
    quotas: quotas({ maxJoinAttemptsPerWindow: 1 }),
  });
  const alphaId = alpha.account.accountId;
  const alphaGw = plane.registerDevice(alphaId, { kind: "gateway", displayName: "a-gw" });
  const alphaMob = plane.registerDevice(alphaId, { kind: "mobile", displayName: "a-mobile" });
  const alphaRoute = plane.registerRoute(alphaId, {
    gatewayDeviceId: alphaGw.deviceId,
    mobileDeviceId: alphaMob.deviceId,
  });
  const alphaCredential = plane.issueJoinCredential(alphaId, alphaRoute.routeId, "mobile");

  const betaId = beta.account.accountId;
  const betaGw = plane.registerDevice(betaId, { kind: "gateway", displayName: "b-gw" });
  const betaMob = plane.registerDevice(betaId, { kind: "mobile", displayName: "b-mobile" });
  const betaRoute = plane.registerRoute(betaId, {
    gatewayDeviceId: betaGw.deviceId,
    mobileDeviceId: betaMob.deviceId,
  });
  const betaCredential = plane.issueJoinCredential(betaId, betaRoute.routeId, "mobile");

  assert.deepEqual(
    plane.authorizeJoin(
      joinRequest(alphaRoute.routeId, Buffer.alloc(16, 0x2a), "198.51.100.30"),
    ),
    { allowed: false, reason: "credential_invalid" },
  );
  assert.deepEqual(
    plane.authorizeJoin(
      joinRequest(
        alphaRoute.routeId,
        Buffer.from(alphaCredential.token, "utf8"),
        "198.51.100.31",
      ),
    ),
    { allowed: false, reason: "rate_limited", retryAfterMs: WINDOW_MS },
  );
  assert.equal(
    plane.authorizeJoin(
      joinRequest(
        betaRoute.routeId,
        Buffer.from(betaCredential.token, "utf8"),
        "198.51.100.32",
      ),
    ).allowed,
    true,
  );
});

test("IP rate limiter key storage stays bounded under address churn", () => {
  const now = 110_000;
  const plane = createPlane(() => now, {
    joinAttemptsPerIp: 3,
    maxRateLimiterKeys: 2,
  });
  const routeId = "unknown_route_0123456789abcdef";
  const credential = Buffer.alloc(16, 0x33);

  for (const address of ["192.0.2.1", "192.0.2.2", "192.0.2.3", "192.0.2.4"]) {
    assert.deepEqual(
      plane.authorizeJoin(joinRequest(routeId, credential, address)),
      { allowed: false, reason: "unknown_route" },
    );
  }
  assert.equal(plane.metrics().storage.joinIpLimiterKeys, 2);
});
