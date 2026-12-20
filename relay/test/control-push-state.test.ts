import assert from "node:assert/strict";
import test from "node:test";
import {
  PublicRelayControlPlane,
  PublicRelayError,
  type PublicAccountView,
  type PublicDeviceView,
  type PublicPushCredentialView,
  type PublicRelayStateSnapshot,
  type PublicRouteView,
} from "../src/control/index.js";
import {
  PublicKeyRotationError,
  rotatePublicPushEncryptionKey,
} from "../src/ops/keyRotation.js";

const METADATA_KEY = Buffer.alloc(32, 0x71);
const PUSH_KEY = Buffer.alloc(32, 0x72);
const ROTATED_PUSH_KEY = Buffer.alloc(32, 0x73);

type MutableState = {
  -readonly [K in keyof PublicRelayStateSnapshot]:
    PublicRelayStateSnapshot[K] extends readonly (infer T)[]
      ? Array<{ -readonly [P in keyof T]: T[P] }>
      : PublicRelayStateSnapshot[K];
};

interface BaseFixture {
  readonly account: PublicAccountView;
  readonly adminToken: string;
  readonly gateway: PublicDeviceView;
  readonly mobile: PublicDeviceView;
  readonly route: PublicRouteView;
}

function createPlane(
  now: () => number,
  onPersist?: (snapshot: PublicRelayStateSnapshot) => void,
): PublicRelayControlPlane {
  return new PublicRelayControlPlane({
    now,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: PUSH_KEY,
    ...(onPersist === undefined ? {} : { onPersist }),
  });
}

function fromSnapshot(
  snapshot: PublicRelayStateSnapshot,
  now: () => number,
  key: Uint8Array = PUSH_KEY,
): PublicRelayControlPlane {
  return PublicRelayControlPlane.fromSnapshot(snapshot, {
    now,
    metadataHmacKey: METADATA_KEY,
    pushEncryptionKey: key,
  });
}

function mutableCopy(snapshot: PublicRelayStateSnapshot): MutableState {
  return structuredClone(snapshot) as MutableState;
}

function seedBase(plane: PublicRelayControlPlane, label: string): BaseFixture {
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
  return { account: created.account, adminToken: created.adminToken, gateway, mobile, route };
}

function altBase64UrlCharacter(value: string): string {
  return value.startsWith("A") ? `B${value.slice(1)}` : `A${value.slice(1)}`;
}

function recursiveStrings(value: unknown, output: string[] = []): string[] {
  if (typeof value === "string") {
    output.push(value);
  } else if (Array.isArray(value)) {
    for (const entry of value) recursiveStrings(entry, output);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, entry] of Object.entries(value)) {
      output.push(key);
      recursiveStrings(entry, output);
    }
  }
  return output;
}

test("AES-GCM envelopes bind tenant and credential metadata and reject wrong keys or tampering", () => {
  const now = 120_000;
  const plane = createPlane(() => now);
  const alpha = seedBase(plane, "crypto-alpha");
  const beta = seedBase(plane, "crypto-beta");
  const token = "push-secret-alpha-0123456789abcdef";
  const registered = plane.registerPushCredential(alpha.account.accountId, {
    deviceId: alpha.mobile.deviceId,
    routeId: alpha.route.routeId,
    platform: "ios",
    token,
  });
  const state = plane.exportState();
  const stored = state.pushCredentials[0]!;
  const serialized = JSON.stringify(state);

  assert.equal(serialized.includes(token), false);
  assert.match(stored.tokenFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(stored.tokenHint, `****${token.slice(-4)}`);
  assert.match(stored.tokenCiphertext.iv, /^[A-Za-z0-9_-]+$/);
  assert.match(stored.tokenCiphertext.ciphertext, /^[A-Za-z0-9_-]+$/);
  assert.match(stored.tokenCiphertext.tag, /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(stored.tokenCiphertext.iv, "base64url").byteLength, 12);
  assert.equal(Buffer.from(stored.tokenCiphertext.tag, "base64url").byteLength, 16);
  assert.equal(registered.revision, 1);

  const reopened = fromSnapshot(state, () => now);
  assert.equal(
    reopened.resolvePushCredential(alpha.account.accountId, alpha.mobile.deviceId, "ios")?.token,
    token,
  );
  assert.throws(
    () => fromSnapshot(state, () => now, Buffer.alloc(32, 0xa5)),
    (error: unknown) => {
      assert.ok(error instanceof PublicRelayError);
      assert.equal(error.code, "state_invalid");
      return true;
    },
  );
  assert.throws(
    () =>
      PublicRelayControlPlane.fromSnapshot(state, {
        now: () => now,
        metadataHmacKey: METADATA_KEY,
      }),
    (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
  );

  const wrongTag = mutableCopy(state);
  wrongTag.pushCredentials[0]!.tokenCiphertext = {
    ...wrongTag.pushCredentials[0]!.tokenCiphertext,
    tag: altBase64UrlCharacter(wrongTag.pushCredentials[0]!.tokenCiphertext.tag),
  };
  assert.throws(
    () => fromSnapshot(wrongTag, () => now),
    (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
  );

  const wrongFingerprint = mutableCopy(state);
  wrongFingerprint.pushCredentials[0]!.tokenFingerprint = "0".repeat(64);
  assert.throws(
    () => fromSnapshot(wrongFingerprint, () => now),
    (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
  );

  const secondMobile = plane.registerDevice(alpha.account.accountId, {
    kind: "mobile",
    displayName: "crypto-alpha-mobile-2",
  });
  const secondRoute = plane.registerRoute(alpha.account.accountId, {
    gatewayDeviceId: alpha.gateway.deviceId,
    mobileDeviceId: secondMobile.deviceId,
    label: "crypto-alpha-route-2",
  });
  plane.registerPushCredential(alpha.account.accountId, {
    deviceId: secondMobile.deviceId,
    routeId: secondRoute.routeId,
    platform: "ios",
    token: "push-secret-alpha-second-0123456789",
  });
  const swapped = mutableCopy(plane.exportState());
  const firstCiphertext = swapped.pushCredentials[0]!.tokenCiphertext;
  swapped.pushCredentials[0]!.tokenCiphertext = swapped.pushCredentials[1]!.tokenCiphertext;
  swapped.pushCredentials[1]!.tokenCiphertext = firstCiphertext;
  assert.throws(
    () => fromSnapshot(swapped, () => now),
    (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
  );

  const crossTenant = mutableCopy(state);
  crossTenant.pushCredentials[0]!.accountId = beta.account.accountId;
  assert.throws(
    () => fromSnapshot(crossTenant, () => now),
    (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
  );
});

test("re-registering the same push token on another route advances revision and moves binding", () => {
  const now = 130_000;
  const plane = createPlane(() => now);
  const fixture = seedBase(plane, "route-rebind");
  const route2 = plane.registerRoute(fixture.account.accountId, {
    gatewayDeviceId: fixture.gateway.deviceId,
    mobileDeviceId: fixture.mobile.deviceId,
    label: "route-rebind-2",
  });
  const token = "push-secret-rebind-0123456789abcdef";
  const first = plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "ios",
    token,
  });
  const second = plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: route2.routeId,
    platform: "ios",
    token,
  });

  assert.equal(first.routeId, fixture.route.routeId);
  assert.equal(second.routeId, route2.routeId);
  assert.equal(second.revision, 2);
  assert.equal(second.credentialId, first.credentialId);
  assert.deepEqual(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    { token, routeId: route2.routeId, revision: 2 },
  );

  plane.revokeRoute(fixture.account.accountId, fixture.route.routeId);
  assert.equal(plane.listPushCredentials(fixture.account.accountId)[0]?.status, "active");
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios")?.routeId,
    route2.routeId,
  );
  const nextToken = "push-secret-rebind-next-0123456789abcdef";
  const rotated = plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: route2.routeId,
    platform: "ios",
    token: nextToken,
  });
  assert.equal(rotated.revision, 3);
  assert.deepEqual(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    { token: nextToken, routeId: route2.routeId, revision: 3 },
  );
  plane.revokeRoute(fixture.account.accountId, route2.routeId);
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    null,
  );
});

test("explicit push revocation is terminal until a new registration reactivates the binding", () => {
  const now = 140_000;
  const plane = createPlane(() => now);
  const fixture = seedBase(plane, "push-revoke");
  const firstToken = "push-secret-first-0123456789abcdef";
  plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "ios",
    token: firstToken,
  });
  const revoked = plane.revokePushCredential(
    fixture.account.accountId,
    fixture.mobile.deviceId,
    "ios",
  );

  assert.equal(revoked.status, "revoked");
  assert.equal(revoked.invalidatedReason, "account_action");
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios"),
    null,
  );
  const replacementToken = "push-secret-replacement-0123456789";
  const replacement = plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "ios",
    token: replacementToken,
  });
  assert.equal(replacement.status, "active");
  assert.equal(replacement.revision, 2);
  assert.equal(replacement.credentialId, revoked.credentialId);
  assert.equal(
    plane.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios")?.token,
    replacementToken,
  );
});

test("push encryption key rotation re-encrypts active and tombstone records without exposing plaintext", () => {
  const now = 150_000;
  const plane = createPlane(() => now);
  const fixture = seedBase(plane, "key-rotate");
  const activeToken = "push-secret-keyrotate-active-0123456789";
  const tombstoneToken = "push-secret-keyrotate-tombstone-0123456789";
  plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "ios",
    token: activeToken,
  });
  plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "android",
    token: tombstoneToken,
  });
  plane.revokePushCredential(
    fixture.account.accountId,
    fixture.mobile.deviceId,
    "android",
  );
  const before = plane.exportState();
  const rotated = rotatePublicPushEncryptionKey(before, {
    oldKey: PUSH_KEY,
    newKey: ROTATED_PUSH_KEY,
  });
  const rotatedJson = JSON.stringify(rotated);

  assert.equal(rotatedJson.includes(activeToken), false);
  assert.equal(rotatedJson.includes(tombstoneToken), false);
  assert.notDeepEqual(
    rotated.pushCredentials.map((push) => push.tokenCiphertext),
    before.pushCredentials.map((push) => push.tokenCiphertext),
  );
  const reopened = fromSnapshot(rotated, () => now, ROTATED_PUSH_KEY);
  assert.equal(
    reopened.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "ios")?.token,
    activeToken,
  );
  assert.equal(
    reopened.resolvePushCredential(fixture.account.accountId, fixture.mobile.deviceId, "android"),
    null,
  );
  assert.throws(
    () => fromSnapshot(rotated, () => now, PUSH_KEY),
    (error: unknown) => error instanceof PublicRelayError && error.code === "state_invalid",
  );
  assert.throws(
    () =>
      rotatePublicPushEncryptionKey(before, {
        oldKey: Buffer.alloc(32, 0xde),
        newKey: ROTATED_PUSH_KEY,
      }),
    (error: unknown) =>
      error instanceof PublicKeyRotationError && error.code === "token_decrypt_failed",
  );
});

test("persistence failures roll back state, audit, and push side effects", () => {
  const now = 160_000;
  let failPersist = false;
  let persistCalls = 0;
  const plane = createPlane(
    () => now,
    () => {
      if (failPersist) throw new Error("simulated disk failure");
      persistCalls += 1;
    },
  );
  const fixture = seedBase(plane, "rollback");
  const credential = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
  );
  plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "ios",
    token: "push-secret-rollback-0123456789abcdef",
  });
  const before = plane.exportState();
  const beforeAudit = plane.queryOpsAudit(200);

  failPersist = true;
  for (const operation of [
    () => plane.createAccount({ displayName: "should-rollback-account" }),
    () =>
      plane.registerDevice(fixture.account.accountId, {
        kind: "gateway",
        displayName: "should-rollback-device",
      }),
    () => plane.issueJoinCredential(fixture.account.accountId, fixture.route.routeId, "gateway"),
    () =>
      plane.registerPushCredential(fixture.account.accountId, {
        deviceId: fixture.mobile.deviceId,
        routeId: fixture.route.routeId,
        platform: "android",
        token: "push-secret-rollback-android-0123456789",
      }),
    () => plane.revokeDevice(fixture.account.accountId, fixture.mobile.deviceId),
    () => plane.revokeAccount(fixture.account.accountId),
  ]) {
    assert.throws(
      operation,
      (error: unknown) => error instanceof PublicRelayError && error.code === "persistence_failed",
    );
  }

  assert.deepEqual(plane.exportState(), before);
  assert.deepEqual(plane.queryOpsAudit(200), beforeAudit);
  assert.equal(plane.metrics().persistenceFailures, 6);
  assert.equal(plane.metrics().accounts.total, 1);
  assert.equal(plane.metrics().devices.total, 2);
  assert.equal(plane.metrics().routes.total, 1);
  assert.equal(plane.metrics().credentials.active, 1);
  assert.equal(plane.metrics().pushCredentials.active, 1);

  failPersist = false;
  const persistedBefore = persistCalls;
  plane.revokeDevice(fixture.account.accountId, fixture.mobile.deviceId);
  assert.equal(persistCalls, persistedBefore + 1);
  assert.equal(plane.getRouteView(fixture.account.accountId, fixture.route.routeId).status, "revoked");
  assert.equal(
    plane.listJoinCredentials(fixture.account.accountId)[0]?.status,
    "revoked",
  );
  assert.equal(plane.listPushCredentials(fixture.account.accountId)[0]?.status, "revoked");

  const second = seedBase(plane, "join-rollback");
  const joinCredential = plane.issueJoinCredential(
    second.account.accountId,
    second.route.routeId,
    "mobile",
  );
  failPersist = true;
  const failedDecision = plane.authorizeJoin({
    connectionId: "conn-rollback",
    role: "mobile",
    routeId: second.route.routeId,
    credential: Buffer.from(joinCredential.token, "utf8"),
    remoteAddress: "198.51.100.40",
  });
  assert.deepEqual(failedDecision, { allowed: false, reason: "internal_error" });
  assert.equal(
    plane.listJoinCredentials(second.account.accountId, second.route.routeId)[0]?.status,
    "active",
  );
  failPersist = false;
  assert.equal(
    plane.authorizeJoin({
      connectionId: "conn-rollback-retry",
      role: "mobile",
      routeId: second.route.routeId,
      credential: Buffer.from(joinCredential.token, "utf8"),
      remoteAddress: "198.51.100.41",
    }).allowed,
    true,
  );
});

test("plaintext tokens, raw IPs, absolute paths, and key material stay out of audit, metrics, views, and state", () => {
  const now = 170_000;
  const persisted: PublicRelayStateSnapshot[] = [];
  const plane = createPlane(() => now, (snapshot) => {
    persisted.push(snapshot);
  });
  const fixture = seedBase(plane, "privacy");
  const credential = plane.issueJoinCredential(
    fixture.account.accountId,
    fixture.route.routeId,
    "mobile",
  );
  const pushToken = "push-secret-PRIVACY-0123456789abcdef";
  const push = plane.registerPushCredential(fixture.account.accountId, {
    deviceId: fixture.mobile.deviceId,
    routeId: fixture.route.routeId,
    platform: "ios",
    token: pushToken,
  });
  const rawIps = ["203.0.113.77", "2001:db8::dead:beef"];
  plane.authorizeJoin({
    connectionId: "conn-privacy-allowed",
    role: "mobile",
    routeId: fixture.route.routeId,
    credential: Buffer.from(credential.token, "utf8"),
    remoteAddress: rawIps[0]!,
  });
  plane.authorizeJoin({
    connectionId: "conn-privacy-denied",
    role: "mobile",
    routeId: fixture.route.routeId,
    credential: Buffer.from(credential.token, "utf8"),
    remoteAddress: rawIps[1]!,
  });
  plane.recordOpsAccess("allowed", "ops_privacy_check");

  const state = plane.exportState();
  const audit = plane.queryOpsAudit(200);
  const metrics = plane.metrics();
  const views = {
    accounts: plane.listAccounts().accounts,
    devices: plane.listDevices(fixture.account.accountId),
    routes: plane.listRoutes(fixture.account.accountId),
    credentials: plane.listJoinCredentials(fixture.account.accountId),
    push: plane.listPushCredentials(fixture.account.accountId),
  };
  const allStrings = [
    ...recursiveStrings(state),
    ...recursiveStrings(audit),
    ...recursiveStrings(metrics),
    ...recursiveStrings(views),
    ...recursiveStrings(persisted),
  ];
  const forbidden = [
    fixture.adminToken,
    credential.token,
    pushToken,
    METADATA_KEY.toString("hex"),
    METADATA_KEY.toString("base64"),
    "/home/alice/private/workspace",
    ...rawIps,
  ];
  for (const secret of forbidden) {
    assert.equal(
      allStrings.some((entry) => entry.includes(secret)),
      false,
      `unexpected sensitive value in control output: ${secret}`,
    );
  }
  assert.equal(JSON.stringify(state).includes("\"token\":"), false);
});
