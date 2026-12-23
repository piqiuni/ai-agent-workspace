import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { validateResponse, type ProtocolMessage, type Response } from "@sovrel/mobile-contracts";

import type { GatewaySourceRealReady } from "../../mobile/src/features/connect";
import { createGatewayModelClient } from "../../mobile/src/features/models/gatewayModelClient";
import { MobileModelController } from "../../mobile/src/features/models/modelController";
import { createModelPendingRecoveryJournal } from "../../mobile/src/features/recovery/modelPendingJournal";
import { createOperationRecoveryJournal } from "../../mobile/src/features/recovery/operationJournal";
import type { SecureKeyValueStore } from "../../mobile/src/security/secureKeyValueStore";
import { ProtocolAdapterError } from "../../mobile/src/transport/e2eeContracts";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema";
import { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository";
import type { DirectModelAdapter } from "../src/modelGateway/chat/modelAdapter";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema";
import { ModelChatService } from "../src/modelGateway/chat/service";
import { SqliteModelChatStore } from "../src/modelGateway/chat/sqliteStore";
import type { CanonicalModelEvent, ModelDiscoveryResult } from "../src/modelGateway/providers/openaiCompatibleTypes";
import { ModelEndpointService } from "../src/modelGateway/service";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger";
import type { MobileAuthContext, MobileProtocolConnection } from "../src/mobile/protocol/types";
import { registerMobileModelGateway } from "../src/mobile/models/index";

const NOW = 1_800_000_000_000;
const GATEWAY_ID = "gw:v1:11111111-1111-4111-8111-111111111111";
const DEVICE_ID = "dev:v1:22222222-2222-4222-8222-222222222222";
const USER_SCOPE = `usr:v1:${"a".repeat(64)}`;
const USER_ID = "64b000000000000000000453";
const MASTER = Buffer.alloc(32, 0x53);
const OP_SEND = "33333333-3333-4333-8333-333333333333";

const AUTH: MobileAuthContext = {
  userId: USER_ID,
  deviceId: DEVICE_ID,
  grantRevision: "1",
  grants: ["models.read", "models.chat"],
  grantScopes: [
    {
      capability: "models.read",
      resource: { kind: "gateway", id: GATEWAY_ID },
      constraints: {},
    },
    {
      capability: "models.chat",
      resource: { kind: "gateway", id: GATEWAY_ID },
      constraints: {},
    },
  ] as unknown as NonNullable<MobileAuthContext["grantScopes"]>,
};

function memoryStorage(): SecureKeyValueStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    async getItem(key) {
      return values.get(key) ?? null;
    },
    async setItem(key, value) {
      values.set(key, value);
    },
    async deleteItem(key) {
      values.delete(key);
    },
  };
}

function chatIdFactory(): (kind: "assistant" | "chat" | "message" | "attempt") => string {
  let value = 1;
  return (kind) => {
    const prefix = {
      assistant: "as:v1:",
      chat: "chat:v1:",
      message: "msg:v1:",
      attempt: "ma:v1:",
    }[kind];
    const suffix = value.toString(16).padStart(12, "0");
    value += 1;
    return `${prefix}00000000-0000-4000-8000-${suffix}`;
  };
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
}

class ModelBridge {
  readonly delivered: ProtocolMessage[] = [];
  readonly connection: MobileProtocolConnection;
  dropNextReceiptFor: string | null = null;
  private sequence = 100;

  constructor(
    private readonly registry: MobileProtocolRegistry,
    private readonly ledger: SqliteMobileOperationLedger,
    epoch: string,
  ) {
    this.connection = createMobileProtocolConnection({
      enabled: true,
      send: (message) => {
        this.delivered.push(message);
      },
      auth: AUTH,
      gatewayId: GATEWAY_ID,
      gatewayVersion: "0.1.73-test",
      registry,
      operationLedger: ledger,
      now: () => NOW,
      randomUUID: () => this.uuid(),
      connectionEpoch: epoch,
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
      throw new Error("lost model receipt after Gateway committed the operation");
    }
    return response.result;
  };

  async close(): Promise<void> {
    await this.connection.close("test_complete");
  }
}

function mobileSource(
  registry: MobileProtocolRegistry,
  bridge: ModelBridge,
  epoch: string,
): GatewaySourceRealReady {
  const resolved = registry.resolve(AUTH);
  return {
    mode: "real-ready",
    gateway: {
      id: GATEWAY_ID,
      displayName: "Isolated Gateway",
      keyFingerprint: "c".repeat(64),
    },
    deviceId: DEVICE_ID,
    connection: {
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      connectionId: `conn-${epoch}`,
      connectionEpoch: epoch,
      capabilitySetDigest: "d".repeat(64),
      userScope: USER_SCOPE,
      protocolVersion: 1,
      gatewayVersion: "0.1.73-test",
      routeKind: "relay",
      authenticatedAt: NOW,
    },
    capabilities: resolved.capabilities,
    cacheScope: {
      kind: "trusted-read-only",
      gatewayId: GATEWAY_ID,
      deviceId: DEVICE_ID,
      connectionEpoch: epoch,
      userScope: USER_SCOPE,
      readOnly: true,
    },
    instanceMarker: `gw-test/dev-test/conn-${epoch}`,
    subscribeInvalidation: () => () => undefined,
    request: bridge.request,
    openStream: async () => {
      throw new Error("stream_not_expected_after_completed_attempt");
    },
  };
}

test("model lost receipt recovers through real mobile protocol, SQLite ledger and authoritative snapshot", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('${USER_ID}', 'owner');
  `);
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const endpointRepository = new SqliteModelEndpointRepository(database);
  const endpointService = new ModelEndpointService({
    repository: endpointRepository,
    getMasterSecret: () => MASTER,
    now: () => NOW,
  });
  let providerCalls = 0;
  const adapter: DirectModelAdapter = {
    async listModels(): Promise<ModelDiscoveryResult> {
      return { models: [], source: "manual_fallback", warningCode: null, observedAt: NOW };
    },
    streamChat() {
      providerCalls += 1;
      return (async function* (): AsyncIterable<CanonicalModelEvent> {
        yield { type: "response_started", upstreamRequestId: "substitute-1" };
        yield { type: "text_delta", text: "recovered model output" };
        yield {
          type: "finish",
          reason: "stop",
          usage: {
            inputTokens: 1,
            cachedInputTokens: null,
            outputTokens: 2,
            reasoningTokens: null,
            totalTokens: 3,
          },
        };
      })();
    },
  };
  const chatService = new ModelChatService({
    store: new SqliteModelChatStore(database),
    endpointRepository,
    endpointService,
    adapter,
    now: () => NOW,
    newId: chatIdFactory(),
  });
  const endpoint = chatService.createEndpoint(USER_ID, {
    displayName: "Substitute endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11435/v1",
    networkClass: "loopback",
    authMode: "bearer",
    credential: "sk-test-never-sent",
    models: [
      {
        modelId: "local-substitute",
        capabilities: {
          streaming: "supported",
          toolCalling: "unknown",
          imageInput: "unsupported",
        },
      },
    ],
  });
  assert.ok(endpoint.id);
  const registry = new MobileProtocolRegistry();
  registerMobileModelGateway(
    {
      registry,
      gateway: { gatewayId: GATEWAY_ID },
      registerDisposer: () => undefined,
    },
    { chatService, now: () => NOW },
  );
  const ledger = new SqliteMobileOperationLedger(database);
  const storage = memoryStorage();
  const scope = { gatewayId: GATEWAY_ID, deviceId: DEVICE_ID, userScope: USER_SCOPE };
  const firstBridge = new ModelBridge(registry, ledger, "epoch-1");
  const first = new MobileModelController(createGatewayModelClient(
    mobileSource(registry, firstBridge, "epoch-1"),
  ), {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage }),
    ),
  });
  try {
    await firstBridge.hello();
    await first.start();
    firstBridge.dropNextReceiptFor = "models.chat.send";
    assert.equal(
      await first.send({ operationId: OP_SEND, content: "paid model prompt" }),
      false,
    );
    assert.equal(first.getState().pendingOperation?.operationId, OP_SEND);
    assert.equal(first.getState().errorCode, "model_send_outcome_unknown");
    await waitFor(
      () =>
        Number((database.prepare(
          "SELECT COUNT(*) AS count FROM model_gateway_attempts WHERE state NOT IN ('queued','in_flight')",
        ).get() as { readonly count: number }).count) === 1,
      "substitute Provider completion",
    );
    assert.equal(providerCalls, 1);
  } finally {
    await first.dispose();
    await firstBridge.close();
  }

  const secondBridge = new ModelBridge(registry, ledger, "epoch-2");
  const restarted = new MobileModelController(createGatewayModelClient(
    mobileSource(registry, secondBridge, "epoch-2"),
  ), {
    pendingJournal: createModelPendingRecoveryJournal(
      createOperationRecoveryJournal(scope, { storage }),
      { now: () => NOW },
    ),
  });
  try {
    await secondBridge.hello();
    await restarted.start();
    await waitFor(
      () => restarted.getState().pendingOperation?.operationId === OP_SEND,
      "restart pending journal lock",
    );
    assert.equal(
      await restarted.send({ operationId: "44444444-4444-4444-8444-444444444444", content: "again" }),
      false,
    );
    assert.equal(await restarted.resume(), true);
    assert.equal(providerCalls, 1);
    assert.equal(restarted.getState().pendingOperation, null);
    assert.equal(restarted.getState().attempt?.state, "completed");
    assert.equal(
      Number((database.prepare(
        "SELECT COUNT(*) AS count FROM mobile_protocol_operations WHERE method = 'models.chat.send'",
      ).get() as { readonly count: number }).count),
      1,
    );
    assert.equal(
      Number((database.prepare(
        "SELECT COUNT(*) AS count FROM model_gateway_attempts",
      ).get() as { readonly count: number }).count),
      1,
    );
  } finally {
    await restarted.dispose();
    await secondBridge.close();
    database.close();
  }
});
