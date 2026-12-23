import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { encodeCandidateTicketDigestInput } from "@sovrel/p2p-transport";

import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import type { GatewayNoiseHandshake } from "../src/mobile/gateway/noiseTransport.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { createGatewayP2pRuntimeAuthority } from "../src/mobile/p2p/runtimeAuthority.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger.js";
import {
  CONNECTION_ID,
  DEVICE_ID,
  GATEWAY_ID,
  ISSUED_AT,
  MockNoiseEngine,
  ROUTE_ID,
  USER_ID,
  deferred,
  makeProjection,
  makeTicketFixture,
} from "./p2p-test-helpers.js";

const unusedNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("unused in runtime hook test");
  },
};

test("Gateway runtime keeps P2P disabled by default and wires an explicit adapter", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    const defaultRuntime = createMobileGatewayRuntime({
      database,
      masterSecret: Buffer.alloc(32, 1),
      gatewayVersion: "0.1.73-test",
      enabled: false,
      noiseEngine: unusedNoiseEngine,
    });
    assert.equal(defaultRuntime.p2p, null);
    await defaultRuntime.close();

    const p2pRuntime = createMobileGatewayRuntime({
      database,
      masterSecret: Buffer.alloc(32, 1),
      gatewayVersion: "0.1.73-test",
      enabled: true,
      noiseEngine: unusedNoiseEngine,
      p2p: {
        enabled: true,
        authority: { inspect: () => null },
        noiseEngine: new MockNoiseEngine(),
      },
    });
    assert.ok(p2pRuntime.p2p);
    assert.equal(p2pRuntime.p2p.enabled, true);
    assert.deepEqual(p2pRuntime.p2p.stats(), {
      attempts: 0,
      activeSessions: 0,
      cleanupBlocked: false,
      runtimeLoaded: false,
    });
    await p2pRuntime.close();
    assert.equal(p2pRuntime.p2p.enabled, false);
  } finally {
    database.close();
  }
});

test("runtime authority verifies the Gateway ticket and re-reads device, grant, route and policy state", async () => {
  const grants = [
    {
      id: "mg:v1:runtime-authority-grant",
      deviceId: DEVICE_ID,
      userId: USER_ID,
      capability: "sessions.read",
      resource: { kind: "gateway", id: GATEWAY_ID },
      constraints: {},
      grantRevision: 1,
      createdAt: 1_799_999_999_000,
      revokedAt: null,
    },
  ] as const;
  const capabilitySetDigest = mobileGrantSetDigest(
    grants.map(({ capability, resource, constraints }) => ({
      capability,
      resource,
      constraints,
    })),
  );
  const fixture = makeTicketFixture({ capabilitySetDigest });
  const projection = makeProjection(fixture);
  const gatewayPublicBundle = {
    version: "gateway-public-bundle-v1",
    gatewayId: GATEWAY_ID,
    ed25519PublicKey: Buffer.from(fixture.gatewayEdPublicKey).toString("base64url"),
    x25519PublicKey: Buffer.alloc(32, 2).toString("base64url"),
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 1,
    createdAt: 1_799_999_999_000,
  } as const;
  let deviceStatus: "active" | "revoked" = "active";
  let policyGate: Promise<void> | null = null;
  let policyStarted: (() => void) | null = null;
  let policy = {
    relayRouteId: ROUTE_ID,
    relaySessionId: CONNECTION_ID,
    routeGeneration: fixture.ticket.routeGeneration,
    p2pPolicyRevision: fixture.ticket.p2pPolicyRevision,
    killGeneration: fixture.ticket.killGeneration,
    relayHealthy: true,
    lease: {
      sessionStartedAt: fixture.issuedAt,
      issuedAt: fixture.issuedAt,
      expiresAt: fixture.issuedAt + 60_000,
      absoluteExpiresAt: fixture.issuedAt + 8 * 60 * 60 * 1_000,
    },
  };
  const device = {
    id: DEVICE_ID,
    userId: USER_ID,
    publicBundle: {
      version: "device-public-bundle-v1",
      deviceId: DEVICE_ID,
      ed25519PublicKey: Buffer.alloc(32, 3).toString("base64url"),
      x25519PublicKey: fixture.deviceX25519PublicKey,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: fixture.ticket.deviceKeyEpoch,
      createdAt: 1_799_999_999_000,
    },
    keyFingerprint: "runtime-authority-device",
    displayLabel: "Runtime Phone",
    status: deviceStatus,
    createdAt: 1_799_999_999_000,
    revokedAt: null,
  };
  const authority = createGatewayP2pRuntimeAuthority({
    enabled: true,
    gateway: {
      gatewayId: GATEWAY_ID,
      displayName: "Runtime Gateway",
      publicBundle: gatewayPublicBundle,
      keyFingerprint: "runtime-gateway",
      keyEpoch: 1,
      createdAt: 1_799_999_999_000,
      ed25519Seed: Buffer.alloc(32, 1),
      x25519Seed: Buffer.alloc(32, 2),
    } as never,
    identityRepository: {
      findDeviceById: (id: string) => (id === DEVICE_ID ? { ...device, status: deviceStatus } : null),
      listActiveGrants: () => (deviceStatus === "active" ? grants : []),
    } as never,
    identityService: {
      authContextForDevice: () =>
        deviceStatus === "active"
          ? {
              userId: USER_ID,
              deviceId: DEVICE_ID,
              grantRevision: "1",
              grants: ["sessions.read"],
            }
          : null,
    } as never,
    relayCredentials: {
      routeBindingContext: (routeId: string, deviceId: string) =>
        deviceStatus === "active" && routeId === ROUTE_ID && deviceId === DEVICE_ID
          ? {
              gatewayId: GATEWAY_ID,
              origin: "wss://relay.example.test",
              pending: null,
              approved: {
                userId: USER_ID,
                bootstrapDigest: fixture.ticket.bootstrapDigest,
              },
            }
          : null,
    } as never,
    policy: {
      inspect: async () => {
        const started = policyStarted;
        policyStarted = null;
        started?.();
        if (policyGate) await policyGate;
        return policy;
      },
    },
    now: () => fixture.issuedAt,
  });

  assert.equal(
    authority.verifyTicket(fixture.ticket, encodeCandidateTicketDigestInput(fixture.ticket)),
    true,
  );
  const input = {
    ticket: fixture.ticket,
    candidateTicketDigest: projection.candidateTicketDigest,
    sessionScopeDigest: projection.sessionScopeDigest,
    stage: "ticket" as const,
    routeId: ROUTE_ID,
    connectionId: CONNECTION_ID,
  };
  const snapshot = await authority.authorize(input);
  assert.ok(snapshot);
  assert.equal(snapshot.grantRevision, fixture.ticket.grantRevision);
  assert.equal(snapshot.capabilitySetDigest, capabilitySetDigest);
  assert.equal(snapshot.expectedDeviceX25519PublicKey.byteLength, 32);

  policy = { ...policy, relaySessionId: "other-connection" };
  assert.equal(await authority.authorize(input), null);
  policy = { ...policy, relaySessionId: CONNECTION_ID };
  deviceStatus = "revoked";
  assert.equal(await authority.authorize(input), null);
  deviceStatus = "active";
  policy = { ...policy, routeGeneration: policy.routeGeneration + 1 };
  assert.equal(await authority.authorize(input), null);
  policy = { ...policy, routeGeneration: fixture.ticket.routeGeneration, relayHealthy: false };
  assert.equal(await authority.authorize(input), null);

  policy = { ...policy, relayHealthy: true };
  const started = deferred<void>();
  const hold = deferred<void>();
  policyStarted = () => started.resolve();
  policyGate = hold.promise;
  const racing = authority.authorize(input);
  await started.promise;
  deviceStatus = "revoked";
  hold.resolve();
  policyGate = null;
  assert.equal(await racing, null);
});

test("MobileProtocolConnection exposes durable outcome_unknown state without a zero fallback", async () => {
  const database = new DatabaseSync(":memory:");
  const ledger = new SqliteMobileOperationLedger(database);
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: async () => {},
    auth: {
      userId: USER_ID,
      deviceId: DEVICE_ID,
      grantRevision: "1",
      grants: ["sessions.read"],
    },
    gatewayId: GATEWAY_ID,
    gatewayVersion: "0.1.73-test",
    registry: new MobileProtocolRegistry(),
    operationLedger: ledger,
    now: () => ISSUED_AT,
  });
  const operationId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await ledger.begin({
    userId: USER_ID,
    deviceId: DEVICE_ID,
    operationId,
    method: "p2p.write",
    capabilityId: "p2p.write",
    methodRevision: 1,
    fingerprint: "sha256:test",
    createdAt: ISSUED_AT,
  });
  await ledger.finish({
    userId: USER_ID,
    deviceId: DEVICE_ID,
    operationId,
    state: "outcome_unknown",
    error: {
      code: "internal_error",
      messageKey: "mobile.error.internal_error",
      safeToRetrySameOperation: false,
    },
    settledAt: ISSUED_AT + 1,
  });
  try {
    assert.equal(connection.inFlightCount(), 0);
    assert.equal(connection.outcomeUnknownCount(), 1);
    assert.equal(
      ledger.countOutcomeUnknown({ userId: USER_ID, deviceId: DEVICE_ID }, ISSUED_AT),
      1,
    );
  } finally {
    database.close();
  }
});

test("durable begin-only rows recover as outcome_unknown after restart", async () => {
  const database = new DatabaseSync(":memory:");
  const operationId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const registration = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    operationId,
    method: "p2p.write",
    capabilityId: "p2p.write",
    methodRevision: 1,
    fingerprint: "sha256:crash-recovery",
    createdAt: ISSUED_AT,
  };
  try {
    const first = new SqliteMobileOperationLedger(database);
    const begun = await first.begin(registration);
    assert.equal(begun.kind, "new");
    assert.equal(
      first.countOutcomeUnknown({ userId: USER_ID, deviceId: DEVICE_ID }, ISSUED_AT),
      1,
    );

    const recovered = new SqliteMobileOperationLedger(database);
    const status = await recovered.get(
      { userId: USER_ID, deviceId: DEVICE_ID, operationId },
      ISSUED_AT + 10,
    );
    assert.equal(status.state, "outcome_unknown");
    assert.equal(
      (status as { readonly error?: { readonly code?: string } }).error?.code,
      "internal_error",
    );
    const replay = await recovered.begin(registration);
    assert.equal(replay.kind, "existing");
    if (replay.kind === "existing") {
      assert.equal(replay.receipt.state, "outcome_unknown");
      assert.equal(replay.receipt.safeToResendSameOperationId, false);
    }
    assert.equal(
      recovered.countOutcomeUnknown({ userId: USER_ID, deviceId: DEVICE_ID }, ISSUED_AT + 20),
      1,
    );
  } finally {
    database.close();
  }
});

