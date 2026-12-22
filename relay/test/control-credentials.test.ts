import assert from "node:assert/strict";
import test from "node:test";
import type { RelayJoinAuthRequest } from "../src/authorizer.js";
import {
  PublicRelayControlPlane,
  PublicRelayError,
  type IssuedJoinCredential,
  type PublicAccountView,
  type PublicDeviceView,
  type PublicPushCredentialView,
  type PublicRouteView,
} from "../src/control/index.js";

const METADATA_KEY = Buffer.alloc(32, 0x51);
const PUSH_KEY = Buffer.alloc(32, 0x52);

interface BaseFixture {
  readonly account: PublicAccountView;
  readonly adminToken: string;
  readonly gateway: PublicDeviceView;
  readonly mobile: PublicDeviceView;
  readonly route: PublicRouteView;
}

interface FullFixture extends BaseFixture {
  readonly mobileCredential: IssuedJoinCredential;
  readonly gatewayCredential: IssuedJoinCredential;
  readonly push: PublicPushCredentialView;
}

function createPlane(now: () => number): PublicRelayControlPlane {
  return new PublicRelayControlPlane({
    now,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
  });
}

function seedBase(
  plane: PublicRelayControlPlane,
  label: string,
  quotas?: PublicAccountView["quotas"],
): BaseFixture {
  const created = plane.createAccount(
    quotas === undefined
      ? { displayName: `${label}-account` }
      : {
          displayName: `${label}-account`,
          quotas: {
            maxDevices: quotas.maxDevices,
            maxRoutes: quotas.maxRoutes,
            maxRoutesPerDevice: quotas.maxRoutesPerDevice,
            maxJoinAttemptsPerWindow: quotas.maxJoinAttemptsPerWindow,
            maxControlRequestsPerWindow: quotas.maxControlRequestsPerWindow,
            maxCredentialIssuesPerWindow: quotas.maxCredentialIssuesPerWindow,
          },
        },
  );
  const gateway = plane.registerDevice(created.account.accountId, {
    kind: "gateway",
    displayName: `${label}-gateway`,
  });
  const mobile = plane.registerDevice(created.account.accountId, {
    kind: "mobile",
    displayName: `${label}-mobile`,
  });
  const route = plane.registerRoute(created.account.accountId, {
    gatewayDeviceId: gateway.deviceId,
    mobileDeviceId: mobile.deviceId,
    label: `${label}-route`,
  });
  return { account: created.account, adminToken: created.adminToken, gateway, mobile, route };
}

function seedFull(plane: PublicRelayControlPlane, label: string): FullFixture {
  const base = seedBase(plane, label);
  const mobileCredential = plane.issueJoinCredential(
    base.account.accountId,
    base.route.routeId,
    "mobile",
    { ttlMs: 60_000 },
  );
  const gatewayCredential = plane.issueJoinCredential(
    base.account.accountId,
    base.route.routeId,
    "gateway",
    { ttlMs: 60_000 },
  );
  const push = plane.registerPushCredential(base.account.accountId, {
    deviceId: base.mobile.deviceId,
    routeId: base.route.routeId,
    platform: "ios",
    token: `push-token-${label}-0123456789abcdef`,
  });
  return { ...base, mobileCredential, gatewayCredential, push };
}

function joinRequest(
  routeId: string,
  token: string,
  remoteAddress = "198.51.100.20",
  role: "gateway" | "mobile" = "mobile",
): RelayJoinAuthRequest {
  return {
    connectionId: "conn-test",
    role,
    routeId,
    credential: Buffer.from(token, "utf8"),
    remoteAddress,
  };
}

function expectRelayError(operation: () => unknown, code: string): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof PublicRelayError);
    assert.equal(error.code, code);
    return true;
  });
}

test("short-lived credentials expire at the exact boundary and are single-use", () => {
  let now = 10_000;
  const plane = createPlane(() => now);
  const fixture = seedBase(plane, "expiry");
  const expired = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
    { ttlMs: 100 },
  );
  const replayed = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
    { ttlMs: 100 },
  );
  const justBefore = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
    { ttlMs: 100 },
  );
  assert.equal(expired.expiresAt, 10_100);

  now = 10_099;
  assert.equal(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, justBefore.token)).allowed,
    true,
  );
  assert.equal(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, replayed.token)).allowed,
    true,
  );
  const replay = plane.authorizeJoin(joinRequest(fixture.route.routeId, replayed.token));
  assert.deepEqual(replay, { allowed: false, reason: "credential_reused" });

  now = 10_100;
  const exactBoundary = plane.authorizeJoin(joinRequest(fixture.route.routeId, expired.token));
  assert.deepEqual(exactBoundary, { allowed: false, reason: "credential_expired" });
});

test("rotation revokes the prior role credential while explicit revocation stays terminal", () => {
  const now = 20_000;
  const plane = createPlane(() => now);
  const fixture = seedBase(plane, "rotation");
  const oldMobile = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
  );
  const gateway = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "gateway",
  );
  const rotated = plane.rotateJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
  );

  const views = plane.listJoinCredentials(
    fixture.account.accountId,
    fixture.route.routeId,
  );
  const oldView = views.find((entry) => entry.credentialId === oldMobile.credentialId);
  assert.equal(oldView?.status, "revoked");
  assert.equal(oldView?.revokedReason, "rotated");
  assert.equal(
    views.find((entry) => entry.credentialId === gateway.credentialId)?.status,
    "active",
  );
  assert.deepEqual(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, oldMobile.token)),
    { allowed: false, reason: "credential_revoked" },
  );
  assert.equal(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, rotated.token)).allowed,
    true,
  );

  const revoked = plane.revokeCredential(fixture.account.accountId, rotated.credentialId);
  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.revokedReason, "account_action");
  assert.deepEqual(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, rotated.token)),
    { allowed: false, reason: "credential_revoked" },
  );
});

test("device key rotation revokes join credentials and push tokens without revoking the route", () => {
  const now = 30_000;
  let persistedKeyEpoch: number | null = null;
  let observedPersistedState = false;
  const connectionRevocations: Array<{
    readonly routeIds: readonly string[];
    readonly reason: string;
  }> = [];
  const plane = new PublicRelayControlPlane({
    now: () => now,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
    onPersist: (snapshot) => {
      const rotatedDevice = snapshot.devices.find((device) => device.keyEpoch === 2);
      if (rotatedDevice) persistedKeyEpoch = rotatedDevice.keyEpoch;
    },
    onConnectionRevoked: (event) => {
      observedPersistedState = persistedKeyEpoch === 2;
      connectionRevocations.push(event);
    },
  });
  const fixture = seedFull(plane, "key-rotation");
  const secondRoute = plane.registerRoute(fixture.account.accountId, {
    gatewayDeviceId: fixture.gateway.deviceId,
    mobileDeviceId: fixture.mobile.deviceId,
    label: "key-rotation-secondary",
  });
  const rotated = plane.rotateDeviceKeyEpoch(
    fixture.account.accountId,
    fixture.mobile.deviceId,
    2,
  );

  assert.equal(rotated.keyEpoch, 2);
  assert.equal(observedPersistedState, true);
  assert.deepEqual(connectionRevocations, [
    {
      routeIds: [fixture.route.routeId, secondRoute.routeId].sort(),
      reason: "device_key_rotated",
    },
  ]);
  assert.equal(plane.getRouteView(fixture.account.accountId, fixture.route.routeId).status, "active");
  assert.equal(plane.getRouteView(fixture.account.accountId, secondRoute.routeId).status, "active");
  const views = plane.listJoinCredentials(
    fixture.account.accountId,
    fixture.route.routeId,
  );
  const rotatedMobile = views.find(
    (credential) => credential.credentialId === fixture.mobileCredential.credentialId,
  );
  const unaffectedGateway = views.find(
    (credential) => credential.credentialId === fixture.gatewayCredential.credentialId,
  );
  assert.equal(rotatedMobile?.status, "revoked");
  assert.equal(rotatedMobile?.revokedReason, "key_rotated");
  assert.equal(unaffectedGateway?.status, "active");
  const push = plane.listPushCredentials(fixture.account.accountId)[0];
  assert.equal(push?.status, "revoked");
  assert.equal(push?.invalidatedReason, "key_rotated");
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    null,
  );
  assert.deepEqual(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, fixture.mobileCredential.token)),
    { allowed: false, reason: "credential_revoked" },
  );

  const replacement = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
  );
  assert.equal(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, replacement.token)).allowed,
    true,
  );
});

test("failed key-epoch persistence rolls back and does not notify live peers", () => {
  let failPersistence = false;
  const connectionRevocations: unknown[] = [];
  const plane = new PublicRelayControlPlane({
    now: () => 40_000,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
    onPersist: () => {
      if (failPersistence) throw new Error("disk_full");
    },
    onConnectionRevoked: (event) => {
      connectionRevocations.push(event);
    },
  });
  const fixture = seedFull(plane, "key-rotation-failure");
  failPersistence = true;

  expectRelayError(
    () => plane.rotateDeviceKeyEpoch(fixture.account.accountId, fixture.mobile.deviceId, 2),
    "persistence_failed",
  );
  assert.equal(plane.listDevices(fixture.account.accountId)[1]?.keyEpoch, 1);
  assert.deepEqual(connectionRevocations, []);
});

test("route revocation cascades to join credentials and push credentials", () => {
  const now = 40_000;
  const plane = createPlane(() => now);
  const fixture = seedFull(plane, "route-revoke");
  const route = plane.revokeRoute(fixture.account.accountId, fixture.route.routeId);

  assert.equal(route.status, "revoked");
  for (const credential of plane.listJoinCredentials(
    fixture.account.accountId,
    fixture.route.routeId,
  )) {
    assert.equal(credential.status, "revoked");
    assert.equal(credential.revokedReason, "route_revoked");
  }
  const push = plane.listPushCredentials(fixture.account.accountId)[0];
  assert.equal(push?.status, "revoked");
  assert.equal(push?.invalidatedReason, "route_revoked");
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    null,
  );
  assert.deepEqual(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, fixture.mobileCredential.token)),
    { allowed: false, reason: "route_inactive" },
  );
  expectRelayError(
    () =>
      plane.issueJoinCredential(
        fixture.account.accountId,
        fixture.route.routeId,
        "mobile",
      ),
    "route_inactive",
  );
});

test("device revocation cascades to routes, join credentials, and push credentials", () => {
  const now = 50_000;
  const plane = createPlane(() => now);
  const fixture = seedFull(plane, "device-revoke");
  const device = plane.revokeDevice(fixture.account.accountId, fixture.mobile.deviceId);

  assert.equal(device.status, "revoked");
  assert.equal(plane.getRouteView(fixture.account.accountId, fixture.route.routeId).status, "revoked");
  for (const credential of plane.listJoinCredentials(
    fixture.account.accountId,
    fixture.route.routeId,
  )) {
    assert.equal(credential.status, "revoked");
    assert.equal(credential.revokedReason, "device_revoked");
  }
  const push = plane.listPushCredentials(fixture.account.accountId)[0];
  assert.equal(push?.status, "revoked");
  assert.equal(push?.invalidatedReason, "device_revoked");
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    null,
  );
  assert.deepEqual(
    plane.authorizeJoin(joinRequest(fixture.route.routeId, fixture.gatewayCredential.token)),
    { allowed: false, reason: "route_inactive" },
  );
  expectRelayError(
    () =>
      plane.registerRoute(fixture.account.accountId, {
        gatewayDeviceId: fixture.gateway.deviceId,
        mobileDeviceId: fixture.mobile.deviceId,
      }),
    "device_inactive",
  );
});

test("account revocation cascades to owned resources without affecting another tenant", () => {
  const now = 60_000;
  const plane = createPlane(() => now);
  const revoked = seedFull(plane, "account-revoke");
  const healthy = seedFull(plane, "account-healthy");

  const account = plane.revokeAccount(revoked.account.accountId);
  assert.equal(account.status, "revoked");
  assert.ok(plane.listDevices(revoked.account.accountId).every((device) => device.status === "revoked"));
  assert.ok(plane.listRoutes(revoked.account.accountId).every((route) => route.status === "revoked"));
  assert.ok(
    plane
      .listJoinCredentials(revoked.account.accountId)
      .every(
        (credential) =>
          credential.status === "revoked" && credential.revokedReason === "account_action",
      ),
  );
  assert.ok(
    plane
      .listPushCredentials(revoked.account.accountId)
      .every(
        (push) => push.status === "revoked" && push.invalidatedReason === "account_action",
      ),
  );
  assert.deepEqual(
    plane.authorizeJoin(joinRequest(revoked.route.routeId, revoked.mobileCredential.token)),
    { allowed: false, reason: "account_inactive" },
  );
  assert.equal(
    plane.resolvePushCredential(revoked.account.accountId, revoked.mobile.deviceId, "ios"),
    null,
  );
  expectRelayError(
    () =>
      plane.issueJoinCredential(
        revoked.account.accountId,
        revoked.route.routeId,
        "mobile",
      ),
    "account_inactive",
  );

  assert.equal(plane.getRouteView(healthy.account.accountId, healthy.route.routeId).status, "active");
  assert.equal(
    plane.authorizeJoin(joinRequest(healthy.route.routeId, healthy.mobileCredential.token)).allowed,
    true,
  );
});
