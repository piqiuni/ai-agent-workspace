import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import type { ProtocolMessage, Request, Response, SuccessResponse } from "@sovrel/mobile-contracts";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import {
  createMobileGatewayRuntime,
  type MobileGatewayRuntime,
} from "../src/mobile/gateway/runtime.js";
import type { GatewayNoiseEngine, GatewayNoiseHandshake } from "../src/mobile/gateway/noiseTransport.js";
import { normalizeMobileGrants } from "../src/mobile/identity/capabilities.js";
import { registerMobileModelGateway } from "../src/mobile/models/index.js";
import { InMemoryMobileModelPromptStore } from "../src/mobile/models/promptStore.js";
import { MobileModelReadModelAdapter } from "../src/mobile/models/readModel.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";

const USER_ID = "64b000000000000000000452";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const MASTER = Buffer.alloc(32, 0x52);

const unusedNoiseEngine: GatewayNoiseEngine = {
  async startResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("not_used_in_production_hook_test");
  },
};

function findResponse(messages: readonly ProtocolMessage[], requestId: string): Response {
  const response = [...messages]
    .reverse()
    .find(
      (message): message is Response =>
        message.type === "response" && message.replyTo === requestId,
    );
  assert.ok(response);
  return response;
}

function success(response: Response): SuccessResponse {
  assert.equal(response.ok, true, JSON.stringify(response));
  return response;
}

test('production model registration hook creates one service for HTTP and mobile methods', async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('${USER_ID}', 'owner');
  `);
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const runtime: MobileGatewayRuntime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
  });
  const service = registerMobileModelGateway(runtime, { database });
  service.createEndpoint(USER_ID, {
    displayName: "Hook endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "hook-model",
        capabilities: {
          streaming: "supported",
          toolCalling: "unknown",
          imageInput: "unsupported",
        },
      },
    ],
  });

  const capabilities = runtime.registry.resolve({
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.read", "models.chat"],
  });
  assert.deepEqual(
    capabilities.capabilities
      .find((capability) => capability.id === "core.models")
      ?.methods.map((method) => [method.name, method.safety]),
    [["models.catalog", "read"]],
  );
  assert.deepEqual(
    capabilities.capabilities
      .find((capability) => capability.id === "core.direct-chat")
      ?.methods.map((method) => method.name),
    [
      "models.chat.cancel",
      "models.chat.create",
      "models.chat.follow",
      "models.chat.prompt",
      "models.chat.recover",
      "models.chat.send",
    ],
  );

  const messages: ProtocolMessage[] = [];
  const auth: MobileAuthContext = {
    userId: USER_ID,
    deviceId: DEVICE_ID,
    grantRevision: "1",
    grants: ["models.read", "models.chat"],
    grantScopes: [
      {
        capability: "models.read",
        resource: { kind: "gateway", id: runtime.gateway.gatewayId },
        constraints: { readOnly: true },
      },
      {
        capability: "models.chat",
        resource: { kind: "gateway", id: runtime.gateway.gatewayId },
        constraints: {},
      },
    ],
  };
  const connection = runtime.createProtocolConnection({
    auth,
    send: async (message) => {
      messages.push(message);
    },
  });
  try {
    await connection.receive({
      v: 1,
      type: "hello",
      clientRequestId: "11111111-1111-4111-8111-111111111111",
      protocolVersions: [1],
      client: { platform: "android", appVersion: "1.0.0" },
    });
    const requestId = "22222222-2222-4222-8222-222222222222";
    const request: Request = {
      v: 1,
      type: "request",
      requestId,
      method: "models.catalog",
      params: {},
    };
    await connection.receive(request);
    const page = success(findResponse(messages, requestId)).result as unknown as {
      models: Array<{ modelId: string; displayName: string }>;
      assistants: unknown[];
      nextPageToken: string | null;
    };
    assert.equal(page.models[0]?.modelId, "hook-model");
    assert.equal(page.models[0]?.displayName, "Hook endpoint / hook-model");
    assert.equal(page.nextPageToken, null);
  } finally {
    await connection.close("test_done");
    await runtime.close();
    database.close();
  }
});

test('runtime close disposes the anonymously registered mobile model read model', async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const runtime = createMobileGatewayRuntime({
    database,
    masterSecret: MASTER,
    gatewayVersion: "0.1.73-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
  });
  const originalDispose = MobileModelReadModelAdapter.prototype.dispose;
  const originalPromptDispose = InMemoryMobileModelPromptStore.prototype.dispose;
  let disposed = 0;
  let promptsDisposed = 0;
  MobileModelReadModelAdapter.prototype.dispose = function dispose() {
    disposed += 1;
    originalDispose.call(this);
  };
  InMemoryMobileModelPromptStore.prototype.dispose = function dispose() {
    promptsDisposed += 1;
    originalPromptDispose.call(this);
  };
  try {
    registerMobileModelGateway(runtime, { database });
    await runtime.close();
    assert.equal(disposed, 1);
    assert.equal(promptsDisposed, 1);
  } finally {
    MobileModelReadModelAdapter.prototype.dispose = originalDispose;
    InMemoryMobileModelPromptStore.prototype.dispose = originalPromptDispose;
    database.close();
  }
});

test('server startup wires the model registration hook and shares its service with the HTTP router', () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.match(
    index,
    /import \{ registerMobileModelGateway \} from "\.\/mobile\/models\/index\.js";/,
  );
  assert.match(
    index,
    /const modelChatService = registerMobileModelGateway\(mobileRuntime, \{ database: db \}\);/,
  );
  assert.match(
    index,
    /createModelGatewayRouter\(\{ chatService: modelChatService \}\)/,
  );
});

test('server identity accepts the pairing models.read plus models.chat grant shape and rejects unknown caps', () => {
  const grants = [
    ...["gateway.status.read", "hosts.read", "projects.read", "sessions.read",
      "transcripts.read", "approvals.read", "tasks.read", "models.read", "usage.read",
      "templates.read"].map(
      (capability) => ({
        capability,
        resource: { kind: "gateway", id: "gw:v1:paired" },
        constraints: { readOnly: true },
      }),
    ),
    {
      capability: "models.chat",
      resource: { kind: "gateway", id: "gw:v1:paired" },
      constraints: {},
    },
  ];
  const normalized = normalizeMobileGrants(grants);
  assert.ok(normalized);
  assert.equal(normalized.some((grant) => grant.capability === "models.read"), true);
  assert.equal(normalized.some((grant) => grant.capability === "models.chat"), true);
  assert.equal(
    normalizeMobileGrants([
      {
        capability: "models.unknown",
        resource: { kind: "gateway", id: "gw:v1:paired" },
        constraints: {},
      },
    ]),
    null,
  );
});
