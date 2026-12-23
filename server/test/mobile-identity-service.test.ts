import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { ensureMobileIdentitySchema } from "../src/db/mobileIdentitySchema.js";
import {
  deviceKeyFingerprint,
  type DevicePublicBundle,
} from "../src/deviceTranscript.js";
import {
  normalizeMobileGrants,
} from "../src/mobile/identity/capabilities.js";
import type {
  MobileIdentityIdFactory,
  MobileIdentityRepository,
  MobileResourceAuthorizer,
} from "../src/mobile/identity/repository.js";
import {
  MobileIdentityService,
  type RedeemPairingRequestInput,
} from "../src/mobile/identity/service.js";
import { SqliteMobileIdentityRepository } from "../src/mobile/identity/sqliteRepository.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type {
  GatewayPublicBundle,
  MobileGrant,
  MobilePairingBootstrap,
  MobileRoute,
} from "../src/mobile/identity/types.js";
import {
  MobileRouteCompatibilityError,
  gatewayKeyFingerprint,
  hashMobilePairingCode,
} from "../src/mobile/identity/validation.js";

const START = 1_800_000_000_000;

class TestClock {
  value = START;
  now(): number {
    return this.value;
  }
  advance(ms: number): void {
    this.value += ms;
  }
}

class TestIds implements MobileIdentityIdFactory {
  private counters = new Map<string, number>();
  next(kind: Parameters<MobileIdentityIdFactory["next"]>[0]): string {
    const next = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, next);
    const suffix = next.toString(16).padStart(12, "0");
    if (kind === "intent") return `mpi:v1:00000000-0000-4000-8000-${suffix}`;
    if (kind === "request") return `mpr:v1:00000000-0000-4000-8000-${suffix}`;
    return `${kind}:${suffix}`;
  }
}

function gatewayBundle(): GatewayPublicBundle {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  return {
    version: "gateway-public-bundle-v1",
    gatewayId: `gw:v1:${crypto.randomUUID()}`,
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 1,
    createdAt: START - 10_000,
  };
}

function deviceFixture(): {
  bundle: DevicePublicBundle;
  privateKey: crypto.KeyObject;
} {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1",
      deviceId: `dev:v1:${crypto.randomUUID()}`,
      ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
      x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 1,
      createdAt: START - 1_000,
    },
  };
}

function defaultGrants(): MobileGrant[] {
  return [
    {
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: {},
    },
    {
      capability: "sessions.send",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: {},
    },
  ];
}

function grants(extra: MobileGrant[] = []): MobileGrant[] {
  return [...defaultGrants(), ...extra];
}

function databaseFixture(options: { gatewayHttpPort?: number } = {}): {
  database: DatabaseSync;
  repository: SqliteMobileIdentityRepository;
  clock: TestClock;
  ids: TestIds;
  owner: string;
  owns: Set<string>;
  service: MobileIdentityService;
  gateway: GatewayPublicBundle;
} {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  ensureMobileIdentitySchema(database);
  ensureMobileIdentitySchema(database);
  const repository = new SqliteMobileIdentityRepository(database);
  const clock = new TestClock();
  const ids = new TestIds();
  const owner = "user-owner-1";
  const owns = new Set<string>([
    `${owner}:conversation:conv-1`,
    `${owner}:workspace:workspace-1`,
  ]);
  const authorizer: MobileResourceAuthorizer = {
    isOwnedByUser: (userId, resource) => owns.has(`${userId}:${resource.kind}:${resource.id}`),
  };
  const service = new MobileIdentityService({
    repository,
    gatewayHttpPort: options.gatewayHttpPort,
    clock,
    ids,
    resourceAuthorizer: authorizer,
    featureEnabled: () => true,
  });
  return { database, repository, clock, ids, owner, owns, service, gateway: gatewayBundle() };
}

function signedRedeem(
  bootstrap: MobilePairingBootstrap,
  device: ReturnType<typeof deviceFixture>,
  requestedGrants: MobileGrant[],
  issuedAt: number,
  nonce = crypto.randomBytes(24).toString("base64url"),
): RedeemPairingRequestInput {
  const transcript = buildMobilePairingTranscript({
    gatewayId: bootstrap.gateway.id,
    gatewayFingerprint: bootstrap.gateway.keyFingerprint,
    intentId: bootstrap.intentId,
    pairingCodeHash: hashMobilePairingCode(bootstrap.pairingCode),
    deviceBundle: device.bundle,
    deviceFingerprint: deviceKeyFingerprint(device.bundle),
    grants: requestedGrants,
    nonce,
    issuedAt,
  });
  return {
    bootstrap,
    devicePublicBundle: device.bundle,
    platform: "ios",
    displayLabel: "Owner iPhone",
    requestedGrants,
    nonce,
    issuedAt,
    signature: crypto.sign(null, transcript, device.privateKey).toString("base64url"),
  };
}

function createIntent(
  fixture: ReturnType<typeof databaseFixture>,
  requestedGrants: MobileGrant[] = defaultGrants(),
  userId = fixture.owner,
) {
  const result = fixture.service.createPairingIntent({
    userId,
    gatewayDisplayName: "Windows Studio",
    gatewayPublicBundle: fixture.gateway,
    routes: [{
      kind: "relay",
      origin: "wss://relay.example",
      routeId: "route_0123456789abcdef",
    }],
    requestedGrants,
    ttlMs: 10 * 60_000,
    operationId: "op-create-intent",
  });
  assert.equal(result.ok, true, result.ok ? "" : result.error.code);
  return (result as Extract<typeof result, { ok: true }>).value;
}

test("pairing routes use the trusted Gateway HTTP port and surface compatibility errors", () => {
  const fixture = databaseFixture({ gatewayHttpPort: 19_000 });
  const baseInput = {
    userId: fixture.owner,
    gatewayDisplayName: "Windows Studio",
    gatewayPublicBundle: fixture.gateway,
    requestedGrants: defaultGrants(),
    ttlMs: 10 * 60_000,
    operationId: "op-route-validation",
  };
  const conflicting = fixture.service.createPairingIntent({
    ...baseInput,
    routes: [{
      kind: "ssh",
      host: "studio.example",
      port: 22222,
      username: "sovrel-mobile-test",
      hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGH12345",
      mobileProtocolPort: 19_000,
    }],
  });
  assert.equal(conflicting.ok, false);
  assert.equal(conflicting.ok ? "" : conflicting.error.code, "mobile_protocol_port_conflict");

  const legacyRoute = {
    kind: "ssh",
    host: "studio.example",
    port: 22222,
    username: "sovrel-mobile-test",
    hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGH12345",
  };
  const legacy = fixture.service.createPairingIntent({
    ...baseInput,
    operationId: "op-route-legacy",
    routes: [legacyRoute as unknown as MobileRoute],
  });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.ok ? "" : legacy.error.code, "legacy_ssh_route_upgrade_required");

  const intent = createIntent(fixture);
  fixture.database
    .prepare("UPDATE mobile_pairing_intents SET routes_json = ? WHERE id = ?")
    .run(JSON.stringify([legacyRoute]), intent.intentId);
  assert.throws(
    () => fixture.repository.findIntentById(intent.intentId),
    (error) =>
      error instanceof MobileRouteCompatibilityError &&
      error.code === "legacy_ssh_route_upgrade_required",
  );
});

test("list reports legacy routes and deny safely cleans legacy or corrupt pending records", () => {
  for (const storedRoutes of [
    JSON.stringify([{
      kind: "ssh",
      host: "studio.example",
      port: 22222,
      username: "sovrel-mobile-test",
      hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGH12345",
    }]),
    "{not-json",
  ]) {
    const fixture = databaseFixture();
    const pending = createPending(fixture);
    fixture.database
      .prepare("UPDATE mobile_pairing_intents SET routes_json = ? WHERE id = ?")
      .run(storedRoutes, pending.intent.intentId);

    if (storedRoutes !== "{not-json") {
      const listed = fixture.service.listPendingPairingRequests(fixture.owner);
      assert.equal(listed.ok, false);
      assert.equal(
        listed.ok ? "" : listed.error.code,
        "legacy_ssh_route_upgrade_required",
      );
    }

    const denied = fixture.service.denyPairingRequest({
      requestId: pending.request.id,
      actorUserId: fixture.owner,
      operationId: "op-cleanup-denied-route",
    });
    assert.equal(denied.ok, true);
    assert.equal(
      (fixture.database.prepare(
        "SELECT status FROM mobile_pairing_requests WHERE id = ?",
      ).get(pending.request.id) as { status: string }).status,
      "denied",
    );
  }
});

test("list and approve revalidate stored routes against the current trusted HTTP port", () => {
  const fixture = databaseFixture();
  const pending = createPending(fixture);
  fixture.database
    .prepare("UPDATE mobile_pairing_intents SET routes_json = ? WHERE id = ?")
    .run(
      JSON.stringify([{
        kind: "ssh",
        host: "studio.example",
        port: 22222,
        username: "sovrel-mobile-test",
        hostKeyFingerprint: "SHA256:abcdefghijklmnopqrstuvwxyzABCDEFGH12345",
        mobileProtocolPort: 19_000,
      }]),
      pending.intent.intentId,
    );
  const currentService = new MobileIdentityService({
    repository: fixture.repository,
    clock: fixture.clock,
    ids: fixture.ids,
    resourceAuthorizer: {
      isOwnedByUser: (userId, resource) =>
        fixture.owns.has(`${userId}:${resource.kind}:${resource.id}`),
    },
    featureEnabled: () => true,
    gatewayHttpPort: 19_000,
  });

  const listed = currentService.listPendingPairingRequests(fixture.owner);
  assert.equal(listed.ok, false);
  assert.equal(
    listed.ok ? "" : listed.error.code,
    "mobile_protocol_port_conflict",
  );
  const approved = currentService.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: defaultGrants(),
    operationId: "op-approve-conflicting-route",
  });
  assert.equal(approved.ok, false);
  assert.equal(
    approved.ok ? "" : approved.error.code,
    "mobile_protocol_port_conflict",
  );
  assert.equal(countRows(fixture.database, "mobile_devices"), 0);
  assert.equal(
    (fixture.database.prepare(
      "SELECT status FROM mobile_pairing_requests WHERE id = ?",
    ).get(pending.request.id) as { status: string }).status,
    "pending_owner_confirmation",
  );
});

function createPending(
  fixture: ReturnType<typeof databaseFixture>,
  requestedGrants: MobileGrant[] = defaultGrants(),
) {
  const intent = createIntent(fixture, requestedGrants);
  const device = deviceFixture();
  const redeemInput = signedRedeem(
    intent.bootstrap,
    device,
    requestedGrants,
    fixture.clock.now(),
  );
  const redeemed = fixture.service.redeemPairingRequest(redeemInput);
  assert.equal(redeemed.ok, true, redeemed.ok ? "" : redeemed.error.code);
  const request = (redeemed as Extract<typeof redeemed, { ok: true }>).value;
  return { intent, device, redeemInput, request };
}

function countRows(database: DatabaseSync, table: string): number {
  const allowed = new Set([
    "mobile_pairing_intents",
    "mobile_pairing_requests",
    "mobile_devices",
    "mobile_device_grants",
    "mobile_device_audit",
  ]);
  assert.equal(allowed.has(table), true);
  return Number((database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as {
    count: number;
  }).count);
}

function auditContains(database: DatabaseSync, needle: string): boolean {
  const rows = database.prepare("SELECT * FROM mobile_device_audit").all();
  return JSON.stringify(rows).includes(needle);
}

function proxiedRepository(
  target: SqliteMobileIdentityRepository,
  overrides: Partial<MobileIdentityRepository>,
): MobileIdentityRepository {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (typeof property === "string" && property in overrides) {
        return overrides[property as keyof MobileIdentityRepository];
      }
      const value = Reflect.get(object, property, receiver);
      return typeof value === "function" ? value.bind(object) : value;
    },
  });
}

test("mobile identity feature gate defaults closed and full pairing lifecycle grants only approved scope", () => {
  const closed = new MobileIdentityService({
    repository: new SqliteMobileIdentityRepository((() => {
      const db = new DatabaseSync(":memory:");
      ensureMobileIdentitySchema(db);
      return db;
    })()),
    featureEnabled: () => false,
  });
  const disabled = closed.listDevices("user-owner-1");
  assert.equal(disabled.ok, false);
  assert.equal(!disabled.ok && disabled.error.code, "feature_disabled");

  const fixture = databaseFixture();
  const intent = createIntent(fixture);
  const code = intent.bootstrap.pairingCode;
  const rawIntent = fixture.database.prepare(
    "SELECT * FROM mobile_pairing_intents WHERE id = ?",
  ).get(intent.intentId);
  assert.equal(JSON.stringify(rawIntent).includes(code), false);
  assert.equal(
    (rawIntent as { code_hash: string }).code_hash,
    hashMobilePairingCode(code),
  );

  const device = deviceFixture();
  const redeemInput = signedRedeem(intent.bootstrap, device, defaultGrants(), fixture.clock.now());
  const redeemed = fixture.service.redeemPairingRequest(redeemInput);
  assert.equal(redeemed.ok, true);
  const pending = (redeemed as Extract<typeof redeemed, { ok: true }>).value;
  assert.equal(pending.status, "pending_owner_confirmation");
  assert.equal(countRows(fixture.database, "mobile_devices"), 0);
  assert.equal(countRows(fixture.database, "mobile_device_grants"), 0);

  const approved = fixture.service.approvePairingRequest({
    requestId: pending.id,
    actorUserId: fixture.owner,
    approvedGrants: [defaultGrants()[0]],
    operationId: "op-approve",
  });
  assert.equal(approved.ok, true, approved.ok ? "" : approved.error.code);
  const deviceView = (approved as Extract<typeof approved, { ok: true }>).value;
  assert.equal(deviceView.status, "active");
  assert.equal(deviceView.grants.length, 1);
  assert.equal(countRows(fixture.database, "mobile_devices"), 1);
  assert.equal(countRows(fixture.database, "mobile_device_grants"), 1);
  const auth = fixture.service.authContextForDevice(fixture.owner, deviceView.id);
  assert.deepEqual(auth?.grants, ["transcripts.read"]);
  assert.deepEqual(auth?.grantScopes, [
    {
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: {},
    },
  ]);

  const allowed = fixture.service.authorizeGrant({
    userId: fixture.owner,
    deviceId: deviceView.id,
    capability: "transcripts.read",
    resource: { kind: "conversation", id: "conv-1" },
  });
  assert.equal(allowed.ok, true);
  assert.equal(
    fixture.service.authorizeGrant({
      userId: fixture.owner,
      deviceId: deviceView.id,
      capability: "sessions.send",
      resource: { kind: "conversation", id: "conv-1" },
    }).ok,
    false,
  );
  assert.equal(
    fixture.service.authorizeGrant({
      userId: fixture.owner,
      deviceId: deviceView.id,
      capability: "not-a-capability",
      resource: { kind: "conversation", id: "conv-1" },
    }).ok,
    false,
  );
  assert.equal(
    fixture.service.authorizeGrant({
      userId: "another-user",
      deviceId: deviceView.id,
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "conv-1" },
    }).ok,
    false,
  );
  assert.equal(
    fixture.service.authorizeGrant({
      userId: fixture.owner,
      deviceId: deviceView.id,
      capability: "transcripts.read",
      resource: { kind: "conversation", id: "conv-2" },
    }).ok,
    false,
  );

  assert.equal(auditContains(fixture.database, code), false);
  assert.equal(auditContains(fixture.database, String(redeemInput.signature)), false);
  assert.equal(JSON.stringify(fixture.database.prepare(
    "SELECT * FROM mobile_pairing_requests",
  ).all()).includes(code), false);
  assert.equal(JSON.stringify(fixture.database.prepare(
    "SELECT * FROM mobile_pairing_requests",
  ).all()).includes(String(redeemInput.signature)), false);
});

test("intent lifecycle rejects duplicate active intent, signature tamper, replay and denial", () => {
  const fixture = databaseFixture();
  const intent = createIntent(fixture);
  const duplicateIntent = fixture.service.createPairingIntent({
    userId: fixture.owner,
    gatewayDisplayName: "Windows Studio",
    gatewayPublicBundle: fixture.gateway,
    routes: intent.bootstrap.routes,
    requestedGrants: defaultGrants(),
  });
  assert.equal(duplicateIntent.ok, false);
  assert.equal(!duplicateIntent.ok && duplicateIntent.error.code, "pairing_intent_active");

  const device = deviceFixture();
  const bad = signedRedeem(intent.bootstrap, device, defaultGrants(), fixture.clock.now());
  const originalSignature = String(bad.signature);
  const signatureBytes = Buffer.from(originalSignature, "base64url");
  signatureBytes[0] = (signatureBytes[0] ?? 0) ^ 0x01;
  const badSignature = signatureBytes.toString("base64url");
  const rejected = fixture.service.redeemPairingRequest({ ...bad, signature: badSignature });
  assert.equal(rejected.ok, false);
  assert.equal(!rejected.ok && rejected.error.code, "pairing_signature_invalid");
  assert.equal(countRows(fixture.database, "mobile_pairing_requests"), 0);

  const good = signedRedeem(intent.bootstrap, device, defaultGrants(), fixture.clock.now());
  const redeemed = fixture.service.redeemPairingRequest(good);
  assert.equal(redeemed.ok, true);
  const replay = fixture.service.redeemPairingRequest(good);
  assert.equal(replay.ok, false);
  assert.equal(!replay.ok && replay.error.code, "pairing_replay_detected");
  assert.equal(countRows(fixture.database, "mobile_pairing_requests"), 1);

  const denied = fixture.service.denyPairingRequest({
    requestId: (redeemed as Extract<typeof redeemed, { ok: true }>).value.id,
    actorUserId: fixture.owner,
    operationId: "op-deny",
  });
  assert.equal(denied.ok, true);
  const deniedAgain = fixture.service.denyPairingRequest({
    requestId: (redeemed as Extract<typeof redeemed, { ok: true }>).value.id,
    actorUserId: fixture.owner,
    operationId: "op-deny-again",
  });
  assert.equal(deniedAgain.ok, false);
  assert.equal(!deniedAgain.ok && deniedAgain.error.code, "pairing_request_not_pending");
  assert.equal(countRows(fixture.database, "mobile_devices"), 0);
  assert.equal(countRows(fixture.database, "mobile_device_grants"), 0);
});

test("expired intent and pending request fail closed on both redeem and approval paths", () => {
  const first = databaseFixture();
  const intent = createIntent(first);
  const device = deviceFixture();
  const input = signedRedeem(intent.bootstrap, device, defaultGrants(), first.clock.now());
  first.clock.advance(10 * 60_000 + 1);
  const expiredRedeem = first.service.redeemPairingRequest(input);
  assert.equal(expiredRedeem.ok, false);
  assert.equal(!expiredRedeem.ok && expiredRedeem.error.code, "pairing_intent_expired");
  assert.equal(countRows(first.database, "mobile_pairing_requests"), 0);

  const second = databaseFixture();
  const pending = createPending(second);
  second.clock.advance(10 * 60_000 + 1);
  const expiredApproval = second.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: second.owner,
    approvedGrants: defaultGrants(),
    operationId: "op-expired-approval",
  });
  assert.equal(expiredApproval.ok, false);
  assert.equal(!expiredApproval.ok && expiredApproval.error.code, "pairing_request_expired");
  assert.equal(countRows(second.database, "mobile_devices"), 0);
  assert.equal(
    (second.database.prepare(
      "SELECT status FROM mobile_pairing_requests WHERE id = ?",
    ).get(pending.request.id) as { status: string }).status,
    "expired",
  );
});

test("redeem binds bootstrap expiry to the stored intent", () => {
  const fixture = databaseFixture();
  const intent = createIntent(fixture);
  const device = deviceFixture();
  const extended = {
    ...intent.bootstrap,
    expiresAt: intent.bootstrap.expiresAt + 60_000,
  };
  const input = signedRedeem(extended, device, defaultGrants(), fixture.clock.now());
  const result = fixture.service.redeemPairingRequest(input);
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error.code, "invalid_pairing_bootstrap");
  assert.equal(countRows(fixture.database, "mobile_pairing_requests"), 0);
});

test("a supplied request id collision does not burn the new pairing intent", () => {
  const fixture = databaseFixture();
  const existing = createPending(fixture);
  const secondIntent = createIntent(fixture, defaultGrants(), "user-other-1");
  const secondDevice = deviceFixture();
  const colliding = fixture.service.redeemPairingRequest({
    ...signedRedeem(secondIntent.bootstrap, secondDevice, defaultGrants(), fixture.clock.now()),
    requestId: existing.request.id,
  });
  assert.equal(colliding.ok, false);
  assert.equal(!colliding.ok && colliding.error.code, "pairing_replay_detected");
  assert.equal(
    (fixture.database.prepare(
      "SELECT status FROM mobile_pairing_intents WHERE id = ?",
    ).get(secondIntent.intentId) as { status: string }).status,
    "pending",
  );
  assert.equal(countRows(fixture.database, "mobile_pairing_requests"), 1);
});

test("owner approval enforces subset, ownership, cross-user isolation and concurrent decision fence", () => {
  const fixture = databaseFixture();
  const pending = createPending(fixture);

  const crossUser = fixture.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: "user-other-1",
    approvedGrants: [defaultGrants()[0]],
  });
  assert.equal(crossUser.ok, false);
  assert.equal(!crossUser.ok && crossUser.error.code, "pairing_request_not_found");

  const notSubset = fixture.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: [{
      capability: "sessions.interrupt",
      resource: { kind: "conversation", id: "conv-1" },
      constraints: {},
    }],
  });
  assert.equal(notSubset.ok, false);
  assert.equal(!notSubset.ok && notSubset.error.code, "pairing_scope_not_subset");

  const racingRepository = proxiedRepository(fixture.repository, {
    decidePairingRequest: () => false,
  });
  const racingService = new MobileIdentityService({
    repository: racingRepository,
    clock: fixture.clock,
    ids: fixture.ids,
    resourceAuthorizer: {
      isOwnedByUser: (userId, resource) =>
        fixture.owns.has(`${userId}:${resource.kind}:${resource.id}`),
    },
    featureEnabled: () => true,
  });
  const raced = racingService.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: [defaultGrants()[0]],
  });
  assert.equal(raced.ok, false);
  assert.equal(!raced.ok && raced.error.code, "pairing_request_not_pending");
  assert.equal(countRows(fixture.database, "mobile_devices"), 0);
  assert.equal(countRows(fixture.database, "mobile_device_grants"), 0);

  const approved = fixture.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: [defaultGrants()[0]],
  });
  assert.equal(approved.ok, true);
  const duplicate = fixture.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: [defaultGrants()[0]],
  });
  assert.equal(duplicate.ok, false);
  assert.equal(!duplicate.ok && duplicate.error.code, "pairing_request_not_pending");
  assert.equal(countRows(fixture.database, "mobile_devices"), 1);
  assert.equal(countRows(fixture.database, "mobile_device_grants"), 1);

  const unowned = databaseFixture();
  const foreignGrants = [{
    capability: "hosts.read" as const,
    resource: { kind: "host" as const, id: "host-not-owned" },
    constraints: {},
  }];
  const foreignIntent = createIntent(unowned, foreignGrants);
  const foreignDevice = deviceFixture();
  const foreignReply = unowned.service.redeemPairingRequest(
    signedRedeem(foreignIntent.bootstrap, foreignDevice, foreignGrants, unowned.clock.now()),
  );
  assert.equal(foreignReply.ok, true);
  const foreignRequest = (foreignReply as Extract<typeof foreignReply, { ok: true }>).value;
  const denied = unowned.service.approvePairingRequest({
    requestId: foreignRequest.id,
    actorUserId: unowned.owner,
    approvedGrants: foreignGrants,
  });
  assert.equal(denied.ok, false);
  assert.equal(!denied.ok && denied.error.code, "resource_not_authorized");
  assert.equal(countRows(unowned.database, "mobile_devices"), 0);
  assert.equal(unowned.service.listPendingPairingRequests(unowned.owner).ok, true);
});

test("expired constraints deny access and revocation rolls back atomically on audit failure", () => {
  const fixture = databaseFixture();
  const expiring = [{
    capability: "transcripts.read" as const,
    resource: { kind: "conversation" as const, id: "conv-1" },
    constraints: { expiresAt: START + 5 * 60_000 },
  }];
  const pending = createPending(fixture, expiring);
  const approved = fixture.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: expiring,
  });
  assert.equal(approved.ok, true);
  const device = (approved as Extract<typeof approved, { ok: true }>).value;
  fixture.clock.advance(6 * 60_000);
  assert.equal(fixture.service.authorizeGrant({
    userId: fixture.owner,
    deviceId: device.id,
    capability: "transcripts.read",
    resource: { kind: "conversation", id: "conv-1" },
  }).ok, false);

  const failingAudit = proxiedRepository(fixture.repository, {
    appendAudit: (record) => {
      if (record.action === "device_revoke") throw new Error("simulated audit failure");
      fixture.repository.appendAudit(record);
    },
  });
  const failingService = new MobileIdentityService({
    repository: failingAudit,
    clock: fixture.clock,
    ids: fixture.ids,
    resourceAuthorizer: {
      isOwnedByUser: (userId, resource) =>
        fixture.owns.has(`${userId}:${resource.kind}:${resource.id}`),
    },
    featureEnabled: () => true,
  });
  assert.throws(() => failingService.revokeDevice({
    deviceId: device.id,
    actorUserId: fixture.owner,
    operationId: "op-revoke-fail",
  }), /simulated audit failure/);
  assert.equal(fixture.repository.findDeviceById(device.id)?.status, "active");
  assert.equal(fixture.repository.listActiveGrants(device.id, fixture.owner).length, 1);

  const revoked = fixture.service.revokeDevice({
    deviceId: device.id,
    actorUserId: fixture.owner,
    operationId: "op-revoke",
  });
  assert.equal(revoked.ok, true);
  assert.equal((revoked as Extract<typeof revoked, { ok: true }>).value.status, "revoked");
  assert.equal(fixture.repository.listActiveGrants(device.id, fixture.owner).length, 0);
  assert.equal(fixture.service.authorizeGrant({
    userId: fixture.owner,
    deviceId: device.id,
    capability: "transcripts.read",
    resource: { kind: "conversation", id: "conv-1" },
  }).ok, false);
  const auditsBefore = countRows(fixture.database, "mobile_device_audit");
  const idempotent = fixture.service.revokeDevice({
    deviceId: device.id,
    actorUserId: fixture.owner,
    operationId: "op-revoke-repeat",
  });
  assert.equal(idempotent.ok, true);
  assert.equal(countRows(fixture.database, "mobile_device_audit"), auditsBefore);
});

test("audit summaries are append-only and contain no pairing code, signature or private material", () => {
  const fixture = databaseFixture();
  const pending = createPending(fixture);
  const approved = fixture.service.approvePairingRequest({
    requestId: pending.request.id,
    actorUserId: fixture.owner,
    approvedGrants: defaultGrants(),
  });
  assert.equal(approved.ok, true);
  assert.equal(auditContains(fixture.database, pending.intent.bootstrap.pairingCode), false);
  assert.equal(auditContains(fixture.database, String(pending.redeemInput.signature)), false);
  assert.equal(
    auditContains(fixture.database, pending.device.bundle.ed25519PublicKey),
    false,
    "audit uses a bounded fingerprint prefix, not the full key bundle",
  );

  const auditBefore = fixture.database.prepare(
    "SELECT * FROM mobile_device_audit ORDER BY at, id",
  ).all();
  assert.throws(() => fixture.database.exec(
    "UPDATE mobile_device_audit SET result = 'tampered'",
  ), /append-only/);
  assert.throws(() => fixture.database.exec(
    "DELETE FROM mobile_device_audit",
  ), /append-only/);
  assert.deepEqual(
    fixture.database.prepare("SELECT * FROM mobile_device_audit ORDER BY at, id").all(),
    auditBefore,
  );
});
