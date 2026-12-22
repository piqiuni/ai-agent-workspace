import assert from "node:assert/strict";
import test from "node:test";
import {
  PublicRelayControlPlane,
  PublicRelayError,
  type IssuedJoinCredential,
  type PublicAccountView,
  type PublicDeviceView,
  type PublicPushCredentialView,
  type PublicRouteView,
} from "../src/control/index.js";

const METADATA_KEY = Buffer.alloc(32, 0x41);
const PUSH_KEY = Buffer.alloc(32, 0x42);
const NOW = 1_000_000;

interface TenantFixture {
  readonly account: PublicAccountView;
  readonly adminToken: string;
  readonly gateway: PublicDeviceView;
  readonly mobile: PublicDeviceView;
  readonly route: PublicRouteView;
  readonly credential: IssuedJoinCredential;
  readonly pushToken: string;
  readonly push: PublicPushCredentialView;
}

function createPlane(): PublicRelayControlPlane {
  return new PublicRelayControlPlane({
    now: () => NOW,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
  });
}

function seedTenant(plane: PublicRelayControlPlane, label: string): TenantFixture {
  const created = plane.createAccount({ displayName: `${label}-account` });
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
  const credential = plane.issueJoinCredential(
    created.account.accountId,
    route.routeId,
    "mobile",
    { ttlMs: 60_000 },
  );
  const pushToken = `push-token-${label}-0123456789abcdef`;
  const push = plane.registerPushCredential(created.account.accountId, {
    deviceId: mobile.deviceId,
    routeId: route.routeId,
    platform: "ios",
    token: pushToken,
  });
  return {
    account: created.account,
    adminToken: created.adminToken,
    gateway,
    mobile,
    route,
    credential,
    pushToken,
    push,
  };
}

function expectRelayError(operation: () => unknown, code: string): void {
  assert.throws(operation, (error: unknown) => {
    assert.ok(error instanceof PublicRelayError);
    assert.equal(error.code, code);
    return true;
  });
}

test("tenant A cannot read, mutate, revoke, or authorize with tenant B resources", () => {
  const plane = createPlane();
  const alpha = seedTenant(plane, "alpha");
  const beta = seedTenant(plane, "beta");
  const alphaId = alpha.account.accountId;
  const betaId = beta.account.accountId;

  assert.deepEqual(
    plane.listDevices(alphaId).map((device) => device.deviceId),
    [alpha.gateway.deviceId, alpha.mobile.deviceId].sort(),
  );
  assert.deepEqual(
    plane.listRoutes(alphaId).map((route) => route.routeId),
    [alpha.route.routeId],
  );
  assert.deepEqual(
    plane.listJoinCredentials(alphaId).map((credential) => credential.credentialId),
    [alpha.credential.credentialId],
  );
  assert.deepEqual(
    plane.listPushCredentials(alphaId).map((push) => push.credentialId),
    [alpha.push.credentialId],
  );

  expectRelayError(
    () =>
      plane.registerRoute(alphaId, {
        gatewayDeviceId: alpha.gateway.deviceId,
        mobileDeviceId: beta.mobile.deviceId,
      }),
    "not_found",
  );
  expectRelayError(() => plane.revokeDevice(alphaId, beta.gateway.deviceId), "not_found");
  expectRelayError(
    () => plane.rotateDeviceKeyEpoch(alphaId, beta.mobile.deviceId, 2),
    "not_found",
  );
  expectRelayError(() => plane.getRouteView(alphaId, beta.route.routeId), "not_found");
  expectRelayError(() => plane.revokeRoute(alphaId, beta.route.routeId), "not_found");
  expectRelayError(
    () => plane.issueJoinCredential(alphaId, beta.route.routeId, "mobile"),
    "not_found",
  );
  expectRelayError(
    () => plane.rotateJoinCredential(alphaId, beta.route.routeId, "gateway"),
    "not_found",
  );
  expectRelayError(() => plane.listJoinCredentials(alphaId, beta.route.routeId), "not_found");
  expectRelayError(
    () => plane.revokeCredential(alphaId, beta.credential.credentialId),
    "not_found",
  );
  expectRelayError(
    () =>
      plane.registerPushCredential(alphaId, {
        deviceId: beta.mobile.deviceId,
        routeId: beta.route.routeId,
        platform: "android",
        token: "cross-tenant-push-token-0123456789",
      }),
    "not_found",
  );
  expectRelayError(
    () =>
      plane.registerPushCredential(alphaId, {
        deviceId: alpha.mobile.deviceId,
        routeId: beta.route.routeId,
        platform: "android",
        token: "cross-tenant-route-token-0123456789",
      }),
    "not_found",
  );
  expectRelayError(
    () => plane.revokePushCredential(alphaId, beta.mobile.deviceId, "ios"),
    "not_found",
  );
  assert.equal(plane.resolvePushCredential(alphaId, beta.mobile.deviceId, "ios"), null);

  assert.equal(plane.getRouteView(betaId, beta.route.routeId).status, "active");
  assert.equal(plane.listJoinCredentials(betaId, beta.route.routeId)[0]?.status, "active");
  assert.equal(plane.resolvePushCredential(betaId, beta.mobile.deviceId, "ios")?.token, beta.pushToken);
  const decision = plane.authorizeJoin({
    connectionId: "conn-tenant-beta",
    role: "mobile",
    routeId: beta.route.routeId,
    credential: Buffer.from(beta.credential.token, "utf8"),
    remoteAddress: "198.51.100.10",
  });
  assert.equal(decision.allowed, true);
});

test("a push token already bound in one tenant cannot be claimed by another tenant", () => {
  const plane = createPlane();
  const alpha = seedTenant(plane, "alpha");
  const beta = seedTenant(plane, "beta");

  expectRelayError(
    () =>
      plane.registerPushCredential(beta.account.accountId, {
        deviceId: beta.mobile.deviceId,
        routeId: beta.route.routeId,
        platform: "android",
        token: alpha.pushToken,
      }),
    "token_already_bound",
  );
  assert.deepEqual(
    plane.listPushCredentials(beta.account.accountId).map((push) => push.platform),
    ["ios"],
  );
  assert.equal(
    plane.resolvePushCredential(
      alpha.account.accountId,
      alpha.mobile.deviceId,
      "ios",
    )?.token,
    alpha.pushToken,
  );
});

test("account token lookup is exact and never cross-authenticates another tenant", () => {
  const plane = createPlane();
  const alpha = seedTenant(plane, "alpha");
  const beta = seedTenant(plane, "beta");

  assert.equal(
    plane.authenticateAccountToken(alpha.adminToken)?.accountId,
    alpha.account.accountId,
  );
  assert.equal(
    plane.authenticateAccountToken(beta.adminToken)?.accountId,
    beta.account.accountId,
  );
  assert.equal(plane.authenticateAccountToken(`${alpha.adminToken}x`), null);
  assert.equal(plane.authenticateAccountToken(""), null);
  assert.equal(plane.authenticateAccountToken("not-a-valid-token"), null);
});
