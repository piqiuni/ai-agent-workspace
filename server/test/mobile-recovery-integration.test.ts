import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { validateResponse, type ProtocolMessage, type Response } from "@sovrel/mobile-contracts";

import { ComposerController } from "../../mobile/src/features/composer/composerController";
import { createRealComposerGatewayClient } from "../../mobile/src/features/composer/realGatewayClient";
import { createPersistentUnknownWriteGuard } from "../../mobile/src/features/composer/unknownWriteGuard";
import { FakeComposerPlatform } from "../../mobile/tests/composer-test-helpers";
import type { HostRow } from "../src/db.js";
import { GatewayMobileComposerModel } from "../src/mobile/composer/gatewayComposerModel";
import type {
  GatewayMobileComposerSessionResolver,
  ResolvedComposerSession,
} from "../src/mobile/composer/gatewayComposerSource";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities";
import { registerMobileComposerProtocol } from "../src/mobile/protocol/composerAdapter";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger";
import type { MobileAuthContext, MobileProtocolConnection } from "../src/mobile/protocol/types";
import { ProtocolAdapterError } from "../../mobile/src/transport/e2eeContracts";

const NOW = 1_800_000_000_000;
const GATEWAY_ID = "gw:v1:11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "dev:v1:22222222-2222-4222-8222-222222222222";
const USER_ID = "64b000000000000000000001";
const USER_SCOPE = `usr:v1:${"a".repeat(64)}`;
const SESSION_ID = "sess:v1:0123456789abcdef0123456789abcdef";
const OP_LOST = "33333333-3333-4333-8333-333333333333";
const OP_NEXT = "44444444-4444-4444-8444-444444444444";

const AUTH: MobileAuthContext = {
  userId: USER_ID,
  deviceId: DEVICE_ID,
  grantRevision: "7",
  grants: ["sessions.read", "sessions.send"],
  grantScopes: [
    {
      capability: "sessions.read",
      resource: { kind: "conversation", id: SESSION_ID },
      constraints: {},
    },
    {
      capability: "sessions.send",
      resource: { kind: "conversation", id: SESSION_ID },
      constraints: {},
    },
  ] as unknown as NonNullable<MobileAuthContext["grantScopes"]>,
};

const HOST: HostRow = {
  id: "host-1",
  userId: USER_ID,
  config: { name: "Isolated Gateway Host", kind: "local", enabled: true },
  createdAt: NOW,
  updatedAt: NOW,
};

function resolvedSession(): ResolvedComposerSession {
  return {
    host: HOST,
    workspaceId: "workspace-1",
    session: {
      hostId: HOST.id,
      workspaceId: "workspace-1",
      provider: "codex",
      nativeId: "native-1",
      title: "Isolated recovery session",
      model: "gpt-test",
      status: "idle",
      updatedAt: NOW,
    },
  };
}

function resolverFor(): GatewayMobileComposerSessionResolver {
  return {
    async resolve(_userId, sessionId, signal) {
      signal.throwIfAborted();
      if (sessionId !== SESSION_ID) throw new Error("not_found");
      return resolvedSession();
    },
  };
}

function identityRepository() {
  return {
    findDeviceById: (deviceId: string) =>
      deviceId === AUTH.deviceId
        ? { id: AUTH.deviceId, userId: AUTH.userId, status: "active" as const }
        : undefined,
    listActiveGrants: (deviceId: string, userId: string) =>
      deviceId === AUTH.deviceId && userId === AUTH.userId
        ? AUTH.grantScopes!.map((grant) => ({
            id: `grant-${grant.capability}`,
            deviceId,
            userId,
            capability: grant.capability,
            resource: grant.resource,
            constraints: grant.constraints,
            grantRevision: 7,
            createdAt: NOW,
            revokedAt: null,
          }))
        : [],
  } as never;
}

class GatewayHarness {
  readonly database = new DatabaseSync(":memory:");
  readonly ledger = new SqliteMobileOperationLedger(this.database);
  readonly registry = new MobileProtocolRegistry();
  readonly executedOperations: string[] = [];

  constructor() {
    const model = new GatewayMobileComposerModel({
      resolver: resolverFor(),
      identityRepository: identityRepository(),
      now: () => NOW,
      executeMessage: async () => {
        this.executedOperations.push("session.send");
        return { ok: true, payload: { ok: true, mode: "start" } };
      },
      executeInterrupt: async () => ({ ok: true, payload: { ok: true } }),
    });
    registerMobileComposerProtocol(this.registry, model);
  }

  close(): void {
    this.database.close();
  }
}

class ProtocolBridge {
  readonly delivered: ProtocolMessage[] = [];
  readonly connection: MobileProtocolConnection;
  private sequence = 100;
  dropNextReceiptFor: string | null = null;

  constructor(
    private readonly harness: GatewayHarness,
    private readonly connectionEpoch: string,
  ) {
    this.connection = createMobileProtocolConnection({
      enabled: true,
      send: (message) => {
        this.delivered.push(message);
      },
      auth: AUTH,
      gatewayId: GATEWAY_ID,
      gatewayVersion: "0.1.73-test",
      registry: harness.registry,
      operationLedger: harness.ledger,
      now: () => NOW,
      randomUUID: () => this.uuid(),
      connectionEpoch,
    });
  }

  private uuid(): string {
    this.sequence += 1;
    return `00000000-0000-4000-8000-${this.sequence.toString(16).padStart(12, "0")}`;
  }

  async hello(): Promise<void> {
    await this.connection.receive({
      v: 1,
      type: "hello",
      clientRequestId: this.uuid(),
      protocolVersions: [1],
      client: { platform: "android", appVersion: "1.0.0-test" },
    });
  }

  request = async (
    method: string,
    params: Readonly<Record<string, unknown>>,
    options?: { readonly operationId?: string },
  ): Promise<unknown> => {
    const requestId = this.uuid();
    await this.connection.receive({
      v: 1,
      type: "request",
      requestId,
      method,
      params: { ...params },
      ...(options?.operationId ? { operationId: options.operationId } : {}),
    });
    const response = [...this.delivered]
      .reverse()
      .find(
        (message): message is Response =>
          message.type === "response" && message.replyTo === requestId,
      );
    assert.ok(response, `missing ${method} response`);
    assert.equal(validateResponse(response).ok, true);
    if (!response.ok) {
      throw new ProtocolAdapterError("protocol_failed", {
        protocolCode: response.error.code,
        messageKey: response.error.messageKey,
        safeToRetrySameOperation: response.error.safeToRetrySameOperation,
      });
    }
    if (this.dropNextReceiptFor === method) {
      this.dropNextReceiptFor = null;
      throw new Error("lost response after Gateway finished the operation");
    }
    return response.result;
  };

  async close(): Promise<void> {
    await this.connection.close("test_complete");
  }
}

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key: string) {
      return values.get(key) ?? null;
    },
    async setItem(key: string, value: string) {
      values.set(key, value);
    },
    async deleteItem(key: string) {
      values.delete(key);
    },
  };
}

test("lost Composer receipt recovers on a fresh isolated Gateway connection without a duplicate write", async () => {
  const harness = new GatewayHarness();
  const storage = memoryStorage();
  const platform = new FakeComposerPlatform();
  const guardScope = {
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    userScope: USER_SCOPE,
    sessionId: SESSION_ID,
  };
  const firstBridge = new ProtocolBridge(harness, "epoch-relay-1");
  const firstIds = [OP_LOST, OP_NEXT];
  const first = new ComposerController(
    createRealComposerGatewayClient(
      { request: firstBridge.request },
      { sessionId: SESSION_ID, platform },
    ),
    platform,
    SESSION_ID,
    {
      connection: "ready",
      createOperationId: () => firstIds.shift()!,
      unknownWriteGuard: createPersistentUnknownWriteGuard(guardScope, { storage }),
    },
  );
  try {
    await firstBridge.hello();
    await first.start();
    assert.equal(first.setDraft("lost receipt prompt"), true);
    firstBridge.dropNextReceiptFor = "sessions.send";
    assert.equal(await first.send(), false);
    assert.equal(harness.executedOperations.length, 1);
    assert.equal(first.getState().operation.state, "outcome_unknown");
    assert.equal(first.getState().unknownOperationIds.includes(OP_LOST), true);
  } finally {
    await first.dispose();
    await firstBridge.close();
  }

  const secondBridge = new ProtocolBridge(harness, "epoch-ssh-2");
  const secondIds = [OP_NEXT];
  const restored = new ComposerController(
    createRealComposerGatewayClient(
      { request: secondBridge.request },
      { sessionId: SESSION_ID, platform },
    ),
    platform,
    SESSION_ID,
    {
      connection: "ready",
      createOperationId: () => secondIds.shift()!,
      unknownWriteGuard: createPersistentUnknownWriteGuard(guardScope, { storage }),
    },
  );
  try {
    await secondBridge.hello();
    await restored.start();
    assert.equal(harness.executedOperations.length, 1);
    assert.equal(restored.getState().unknownOperationIds.length, 0);
    assert.equal(restored.getState().operation.operationId, OP_LOST);
    assert.equal(restored.getState().operation.state, "accepted");

    assert.equal(await restored.refreshSession(), true);
    assert.equal(restored.setDraft("explicit new intent"), true);
    assert.equal(await restored.send(), true);
    assert.equal(harness.executedOperations.length, 2);
  } finally {
    await restored.dispose();
    await secondBridge.close();
    harness.close();
  }
});
