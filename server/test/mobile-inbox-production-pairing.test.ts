import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";

import { conversationIdentityKey } from "../src/contracts.js";
import {
  deviceKeyFingerprint,
  type DevicePublicBundle,
} from "../src/deviceTranscript.js";
import { createGatewayMobileInboxAuthority } from "../src/mobile/inbox/authority.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import type {
  GatewayNoiseEngine,
  GatewayNoiseHandshake,
} from "../src/mobile/gateway/noiseTransport.js";
import { gatewaySessionId } from "../src/mobile/protocol/sessionProjection.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type {
  GatewayPublicBundle,
  MobileGrant,
  MobilePairingBootstrap,
} from "../src/mobile/identity/types.js";
import {
  hashMobilePairingCode,
} from "../src/mobile/identity/validation.js";
import { createMobileIdentityRouter } from "../src/routes/mobileIdentity.js";
import type { PendingRequest } from "../src/rpc/host-connection.js";
import { taskIdFor } from "../src/taskProjection.js";

const NOW = 1_800_000_000_000;
const OWNER = "64b000000000000000000450";
const OTHER = "64b000000000000000000451";
const HOST_ID = "host-450-inbox";
const OTHER_HOST_ID = "host-451-inbox";
const NATIVE_THREAD = "thread-450-inbox";
const TURN_ID = "turn-450-inbox";
const SESSION_ID = gatewaySessionId(HOST_ID, "codex", NATIVE_THREAD);
const CONVERSATION_KEY = conversationIdentityKey({
  providerId: "codex",
  hostId: HOST_ID,
  nativeId: NATIVE_THREAD,
});
const TASK_ID = taskIdFor("turn", [HOST_ID, NATIVE_THREAD, TURN_ID]);
const OTHER_SESSION_ID = gatewaySessionId(OTHER_HOST_ID, "codex", "other-thread");

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_production_pairing_test");
  },
};

function deviceFixture(): { bundle: DevicePublicBundle; privateKey: crypto.KeyObject } {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  return {
    privateKey: signing.privateKey,
    bundle: {
      version: "device-public-bundle-v1",
      deviceId: "dev:v1:66666666-6666-4666-8666-666666666666",
      ed25519PublicKey: (
        signing.publicKey.export({ format: "jwk" }) as { x: string }
      ).x,
      x25519PublicKey: (
        encryption.publicKey.export({ format: "jwk" }) as { x: string }
      ).x,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 1,
      createdAt: NOW - 1_000,
    },
  };
}

function signedRedeem(
  bootstrap: MobilePairingBootstrap,
  device: ReturnType<typeof deviceFixture>,
  requestedGrants: readonly MobileGrant[],
) {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const transcript = buildMobilePairingTranscript({
    gatewayId: bootstrap.gateway.id,
    gatewayFingerprint: bootstrap.gateway.keyFingerprint,
    intentId: bootstrap.intentId,
    pairingCodeHash: hashMobilePairingCode(bootstrap.pairingCode),
    deviceBundle: device.bundle,
    deviceFingerprint: deviceKeyFingerprint(device.bundle),
    grants: requestedGrants,
    nonce,
    issuedAt: NOW,
  });
  return {
    bootstrap,
    devicePublicBundle: device.bundle,
    platform: "ios" as const,
    displayLabel: "Isolated pairing phone",
    requestedGrants,
    nonce,
    issuedAt: NOW,
    signature: crypto.sign(null, transcript, device.privateKey).toString("base64url"),
  };
}

function approvalRequest(): PendingRequest {
  return {
    id: "production-approval-1",
    hostId: HOST_ID,
    userId: OWNER,
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: NATIVE_THREAD,
      turnId: TURN_ID,
      itemId: "command-1",
      reason: "Synthetic pairing integration approval",
    },
    at: NOW - 100,
  };
}

function userInputRequest(): PendingRequest {
  return {
    id: "production-input-1",
    hostId: HOST_ID,
    userId: OWNER,
    method: "item/tool/requestUserInput",
    params: {
      threadId: NATIVE_THREAD,
      turnId: TURN_ID,
      itemId: "input-1",
      isBlocking: true,
      questions: [
        {
          id: "scope",
          header: "Scope",
          question: "Choose a scope",
          isOther: false,
          isSecret: false,
          options: [
            { label: "Staging", description: "Isolated staging" },
            { label: "Workspace", description: "Isolated workspace" },
          ],
        },
      ],
    },
    at: NOW - 80,
  };
}

async function listen(app: express.Express): Promise<{
  server: Server;
  baseUrl: string;
}> {
  const server = await new Promise<Server>((resolve, reject) => {
    const started = app.listen(0, "127.0.0.1", () => resolve(started));
    started.once("error", reject);
  });
  const port = (server.address() as AddressInfo).port;
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test("HTTP pairing approval uses production startup resource ownership and grants inbox writes", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    CREATE TABLE hosts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      config TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE conversation_state (
      user_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      host_id TEXT NOT NULL,
      native_id TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0,
      last_read_at INTEGER NOT NULL DEFAULT 0,
      custom_title TEXT,
      marked_unread INTEGER NOT NULL DEFAULT 0,
      tags TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, conversation_id)
    );
  `);
  for (const [id, username] of [[OWNER, "owner"], [OTHER, "other"]] as const) {
    database
      .prepare("INSERT INTO users (id, username) VALUES (?, ?)")
      .run(id, username);
  }
  for (const [hostId, userId, name, createdAt] of [
    [HOST_ID, OWNER, "Owner Host", NOW],
    [OTHER_HOST_ID, OTHER, "Other Host", NOW - 10],
  ] as const) {
    database
      .prepare(
        "INSERT INTO hosts (id, user_id, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(hostId, userId, JSON.stringify({ name, kind: "local", enabled: true }), createdAt, createdAt);
  }
  for (const [userId, conversationId, hostId, nativeId, updatedAt] of [
    [OWNER, CONVERSATION_KEY, HOST_ID, NATIVE_THREAD, NOW],
    [
      OTHER,
      conversationIdentityKey({
        providerId: "codex",
        hostId: OTHER_HOST_ID,
        nativeId: "other-thread",
      }),
      OTHER_HOST_ID,
      "other-thread",
      NOW,
    ],
  ] as const) {
    database
      .prepare(
        `INSERT INTO conversation_state
          (user_id, conversation_id, provider, host_id, native_id, updated_at)
         VALUES (?, ?, 'codex', ?, ?, ?)`,
      )
      .run(userId, conversationId, hostId, nativeId, updatedAt);
  }

  let now = NOW;
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x45),
    gatewayVersion: "0.1.73-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
    now: () => now,
  });
  assert.ok(runtime.resourceAuthorizer);

  const gatewayPublicBundle: GatewayPublicBundle = {
    ...runtime.gateway.publicBundle,
    version: "gateway-public-bundle-v1",
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
  };
  const requestedGrants: MobileGrant[] = [
    {
      capability: "approvals.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: { readOnly: true },
    },
    {
      capability: "approvals.decide",
      resource: { kind: "conversation", id: SESSION_ID },
      constraints: { expiresAt: NOW + 10_000 },
    },
    {
      capability: "user_input.respond",
      resource: { kind: "task", id: TASK_ID },
      constraints: { expiresAt: NOW + 10_000 },
    },
  ];
  const created = runtime.identityService.createPairingIntent({
    userId: OWNER,
    operationId: "70000000-0000-4000-8000-000000000001",
    gatewayDisplayName: "Isolated Gateway",
    gatewayPublicBundle,
    routes: [
      {
        kind: "relay",
        origin: "wss://relay.example",
        routeId: "route_0123456789abcdef",
      },
    ],
    requestedGrants,
    pairingCode: Buffer.alloc(32, 0x42).toString("base64url"),
    ttlMs: 10 * 60_000,
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error(created.error.code);
  const device = deviceFixture();
  const redeemed = runtime.identityService.redeemPairingRequest(
    signedRedeem(created.value.bootstrap, device, requestedGrants),
  );
  assert.equal(redeemed.ok, true);
  if (!redeemed.ok) throw new Error(redeemed.error.code);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as unknown as { user: { id: string } }).user = { id: OWNER };
    next();
  });
  app.use(
    "/api/mobile",
    createMobileIdentityRouter({
      service: runtime.identityService,
      requireOwner: (_req, _res, next) => next(),
      csrfProtection: (_req, _res, next) => next(),
      gateway: runtime.gateway,
      enabled: () => runtime.enabled,
    }),
  );
  const http = await listen(app);
  try {
    const pending = redeemed.value;
    const response = await fetch(
      `${http.baseUrl}/api/mobile/pairing-requests/${encodeURIComponent(pending.id)}/approve`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          approvedGrants: requestedGrants,
          operationId: "70000000-0000-4000-8000-000000000002",
        }),
      },
    );
    assert.equal(response.status, 200);
    const approvedBody = (await response.json()) as {
      ok: boolean;
      value: { id: string; status: string; grants: unknown[] };
    };
    assert.equal(approvedBody.ok, true);
    assert.equal(approvedBody.value.status, "active");
    const deviceId = approvedBody.value.id;

    assert.equal(
      runtime.resourceAuthorizer!.isOwnedByUser(OWNER, {
        kind: "conversation",
        id: SESSION_ID,
      }),
      true,
    );
    assert.equal(
      runtime.resourceAuthorizer!.isOwnedByUser(OWNER, {
        kind: "task",
        id: TASK_ID,
      }),
      true,
    );
    assert.equal(
      runtime.resourceAuthorizer!.isOwnedByUser(OWNER, {
        kind: "conversation",
        id: OTHER_SESSION_ID,
      }),
      false,
    );
    assert.equal(
      runtime.resourceAuthorizer!.isOwnedByUser(OTHER, {
        kind: "conversation",
        id: SESSION_ID,
      }),
      false,
    );

    const authorizedConversation = runtime.identityService.authorizeGrant({
      userId: OWNER,
      deviceId,
      capability: "approvals.decide",
      resource: { kind: "conversation", id: SESSION_ID },
    });
    const authorizedTask = runtime.identityService.authorizeGrant({
      userId: OWNER,
      deviceId,
      capability: "user_input.respond",
      resource: { kind: "task", id: TASK_ID },
    });
    assert.equal(authorizedConversation.ok, true);
    assert.equal(authorizedTask.ok, true);

    const auth = runtime.identityService.authContextForDevice(OWNER, deviceId);
    assert.ok(auth);
    assert.equal(auth?.grantScopes?.length, requestedGrants.length);

    const pendingRequests: PendingRequest[] = [approvalRequest(), userInputRequest()];
    const dispatches: unknown[] = [];
    const authority = createGatewayMobileInboxAuthority({
      identityRepository: runtime.identityRepository,
      gatewayId: runtime.gateway.gatewayId,
      now: () => now,
      listHosts: () => [
        {
          id: HOST_ID,
          userId: OWNER,
          config: { name: "Owner Host", kind: "local", enabled: true },
          createdAt: NOW,
          updatedAt: NOW,
        },
      ],
      listWorkspaces: () => [],
      listProjects: () => [],
      discoverIndexedSessions: (async () => ({
        sessions: [
          {
            hostId: HOST_ID,
            workspaceId: null,
            provider: "codex",
            nativeId: NATIVE_THREAD,
            title: "Paired conversation",
            status: "waiting",
            updatedAt: NOW,
          },
        ],
        warnings: [],
      })) as never,
      pendingRequestsSnapshotFor: () => ({
        requests: [...pendingRequests],
        connected: true,
        hostStatus: "online",
      }),
      pendingAcpPermissionsFor: () => [],
      respondToRequest: (_userId, _hostId, requestId, result) => {
        dispatches.push({ requestId, result });
        pendingRequests.splice(
          0,
          pendingRequests.length,
          ...pendingRequests.filter((request) => request.id !== requestId),
        );
        return "accepted";
      },
      assertStructuredApprovalOwner: () => undefined,
    });
    const snapshot = await authority.readSnapshot(auth!, AbortSignal.timeout(2_000));
    assert.equal(snapshot.authoritative, true);
    const approval = snapshot.items.find((item) => item.kind === "approval")!;
    const input = snapshot.items.find((item) => item.kind === "user-input")!;
    assert.deepEqual(approval.allowedActions, ["approve", "deny"]);
    assert.deepEqual(input.allowedActions, ["respond"]);
    const decision = await authority.decide(
      {
        itemId: approval.id,
        expectedRevision: approval.revision,
        decision: "approve",
      },
      auth!,
      AbortSignal.timeout(2_000),
    );
    const responseResult = await authority.respond(
      {
        itemId: input.id,
        expectedRevision: input.revision,
        values: { scope: "option-2" },
      },
      auth!,
      AbortSignal.timeout(2_000),
    );
    assert.equal(decision.kind, "accepted");
    assert.equal(responseResult.kind, "accepted");
    assert.equal(dispatches.length, 2);

    now = NOW + 10_001;
    assert.equal(
      runtime.identityService.authorizeGrant({
        userId: OWNER,
        deviceId,
        capability: "approvals.decide",
        resource: { kind: "conversation", id: SESSION_ID },
      }).ok,
      false,
    );
  } finally {
    await new Promise<void>((resolve) => http.server.close(() => resolve()));
    await runtime.close();
    database.close();
  }
});
