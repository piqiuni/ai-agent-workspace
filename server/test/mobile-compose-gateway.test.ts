import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  validateResponse,
  type ErrorResponse,
  type OperationReceipt,
  type ProtocolMessage,
  type Response,
  type SuccessResponse,
} from "@sovrel/mobile-contracts";
import type { HostRow, WorkspaceRow } from "../src/db.js";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import { createDirectModelChatService } from "../src/modelGateway/chat/factory.js";
import { registerMobileModelGateway } from "../src/mobile/models/protocolAdapter.js";
import { createProductionMobileGatewayRuntime } from "../src/mobile/gateway/startup.js";
import type { GatewayNoiseEngine, GatewayNoiseHandshake } from "../src/mobile/gateway/noiseTransport.js";
import {
  GatewayMobileComposeModel,
  MOBILE_COMPOSE_CAPABILITY,
  MOBILE_COMPOSE_CREATE_METHOD,
  MOBILE_COMPOSE_TARGETS_METHOD,
} from "../src/mobile/compose/index.js";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger.js";
import { gatewaySessionId } from "../src/mobile/protocol/sessionProjection.js";
import type { MobileGrant } from "../src/mobile/identity/types.js";

const USER_ID = "user-compose-1";
const DEVICE_ID = "dev:v1:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW = 1_766_560_200_000;

const unusedNoiseEngine: GatewayNoiseEngine = {
  async createResponder(): Promise<GatewayNoiseHandshake> {
    throw new Error("noise unused");
  },
  async close(): Promise<void> {},
};

function registerActiveDevice(
  runtime: ReturnType<typeof createProductionMobileGatewayRuntime>,
  grants: readonly MobileGrant[],
): void {
  const pubKey = Buffer.alloc(32, 0x11).toString("base64url");
  const encKey = Buffer.alloc(32, 0x22).toString("base64url");
  runtime.identityRepository.insertDevice({
    id: DEVICE_ID,
    userId: USER_ID,
    publicBundle: {
      version: "device-public-bundle-v1",
      deviceId: DEVICE_ID,
      ed25519PublicKey: pubKey,
      x25519PublicKey: encKey,
      signingAlgorithm: "Ed25519",
      encryptionAlgorithm: "X25519",
      keyEpoch: 1,
      createdAt: NOW,
    },
    keyFingerprint: "a".repeat(64),
    displayLabel: "Test Phone",
    status: "active",
    createdAt: NOW,
    revokedAt: null,
  });
  runtime.identityRepository.insertGrants(
    grants.map((grant, index) => ({
      ...grant,
      id: `grant-${index + 1}`,
      deviceId: DEVICE_ID,
      userId: USER_ID,
      grantRevision: 1,
      createdAt: NOW,
      revokedAt: null,
    })),
  );
}

async function sendHello(
  connection: ReturnType<ReturnType<typeof createProductionMobileGatewayRuntime>["createProtocolConnection"]>,
) {
  await connection.receive({
    v: 1,
    type: "hello",
    clientRequestId: randomUUID(),
    protocolVersions: [1],
    client: { platform: "ios", appVersion: "1.0.0" },
  });
}

async function call(
  connection: ReturnType<ReturnType<typeof createProductionMobileGatewayRuntime>["createProtocolConnection"]>,
  delivered: ProtocolMessage[],
  method: string,
  params: Record<string, unknown>,
  operationId?: string,
): Promise<Response> {
  const requestId = randomUUID();
  await connection.receive({
    v: 1,
    type: "request",
    requestId,
    method,
    ...(operationId ? { operationId } : {}),
    params,
  });
  const response = [...delivered]
    .reverse()
    .find((m): m is Response => m.type === "response" && m.replyTo === requestId);
  assert.ok(response);
  assert.equal(validateResponse(response).ok, true);
  return response;
}

test("production startup registers core.compose and hides sessions.create when ungranted", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x61),
    gatewayVersion: "0.1.73-test",
    enabled: false,
    noiseEngine: unusedNoiseEngine,
    now: () => NOW,
  });
  try {
    const readOnly = runtime.registry.resolve({
      userId: USER_ID,
      deviceId: DEVICE_ID,
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: ["sessions.read"],
    });
    const readCap = readOnly.capabilities.find((c) => c.id === MOBILE_COMPOSE_CAPABILITY);
    assert.deepEqual(readCap?.methods, [
      { name: MOBILE_COMPOSE_TARGETS_METHOD, revision: 1, safety: "read" },
    ]);

    const full = runtime.registry.resolve({
      userId: USER_ID,
      deviceId: DEVICE_ID,
      gatewayId: runtime.gateway.gatewayId,
      grantRevision: "1",
      grants: ["sessions.read", "sessions.create"],
    });
    const fullCap = full.capabilities.find((c) => c.id === MOBILE_COMPOSE_CAPABILITY);
    assert.deepEqual(fullCap?.methods, [
      { name: MOBILE_COMPOSE_TARGETS_METHOD, revision: 1, safety: "read" },
      { name: MOBILE_COMPOSE_CREATE_METHOD, revision: 1, safety: "operation" },
    ]);
  } finally {
    await runtime.close();
    database.close();
  }
});

test("durable ledger enforces idempotent replay, fingerprint mismatch, partial-failure outcome_unknown, and restart recovery", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('${USER_ID}', 'owner');
  `);
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const modelChatService = createDirectModelChatService({ database, now: () => NOW });
  modelChatService.createEndpoint(USER_ID, {
    displayName: "Local Model",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "test-model",
        capabilities: { streaming: "supported", toolCalling: "supported", imageInput: "unknown" },
      },
    ],
  });
  const assistant = modelChatService.createAssistant(USER_ID, {
    displayName: "Compose Asst",
    defaultEndpointId: modelChatService.listEndpoints(USER_ID)[0]!.id,
    defaultModelId: "test-model",
  });

  const host: HostRow = {
    id: "host-local",
    userId: USER_ID,
    createdAt: NOW,
    updatedAt: NOW,
    config: { name: "Local Box", kind: "local", enabled: true },
  };
  const workspace: WorkspaceRow = {
    id: "ws-repo",
    userId: USER_ID,
    hostId: host.id,
    projectId: null,
    cwd: "/srv/repo",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };

  let codexStarts = 0;
  let claudeStarts = 0;
  let acpStarts = 0;
  let indexInvalidations = 0;
  let failNextPrompt = false;
  let failNextClaude = false;

  const composeModelRef: { current: GatewayMobileComposeModel | null } = { current: null };
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x62),
    gatewayVersion: "0.1.73-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
    modelChatService,
    now: () => NOW,
    composeModel: {
      listTargets: (auth, signal, reqId) => composeModelRef.current!.listTargets(auth, signal, reqId),
      createSession: (input, ctx) => composeModelRef.current!.createSession(input, ctx),
    },
  });
  composeModelRef.current = new GatewayMobileComposeModel({
    identityRepository: runtime.identityRepository,
    listHosts: () => [host],
    listWorkspaces: () => [workspace],
    listProjects: () => [],
    getHost: (_u, id) => (id === host.id ? host : null),
    getWorkspace: (_u, id) => (id === workspace.id ? workspace : null),
    getUserClaudeResumeMode: () => "turn-resume",
    verifyWorkspaceScope: (_u, h, wsId) => ({
      workspaceId: wsId,
      hostId: h.id,
      root: "/srv/repo",
      semantics: { platform: "posix", caseSensitivity: "sensitive" },
      mapping: {} as never,
    }),
    getLatestProbe: (_u, _h, provider) => ({
      provider,
      availability: "available",
      version: "1.0.0",
      error: null,
      checkedAt: NOW,
    }),
    getHostStatus: () => "online",
    hostSupportsAcp: () => true,
    getModelChatService: () => runtime.getModelChatService(),
    startCodexSession: async () => {
      codexStarts += 1;
      return { thread: { id: `codex-${codexStarts}` }, nativeId: `codex-${codexStarts}` };
    },
    createClaudeSession: async () => {
      claudeStarts += 1;
      if (failNextClaude) throw new Error("claude crashed after stdin");
      return { sessionId: `claude:cl-${claudeStarts}`, nativeId: `cl-${claudeStarts}` };
    },
    createAcpSession: async () => {
      acpStarts += 1;
      return { canonicalId: `agy:ag-${acpStarts}`, acpSessionId: `ag-${acpStarts}` };
    },
    registerManagedCodexInput: () => {},
    rememberSummary: () => {},
    invalidateSessionIndexSnapshots: () => {
      indexInvalidations += 1;
    },
    executeMessage: async () => {
      if (failNextPrompt) throw new Error("prompt crashed");
      return { ok: true, payload: { ok: true } };
    },
    now: () => NOW,
  });

  const gatewayId = runtime.gateway.gatewayId;
  registerActiveDevice(runtime, [
    { capability: "sessions.read", resource: { kind: "gateway", id: gatewayId }, constraints: { readOnly: true } },
    { capability: "hosts.read", resource: { kind: "gateway", id: gatewayId }, constraints: { readOnly: true } },
    { capability: "projects.read", resource: { kind: "gateway", id: gatewayId }, constraints: { readOnly: true } },
    { capability: "models.read", resource: { kind: "gateway", id: gatewayId }, constraints: { readOnly: true } },
    { capability: "sessions.create", resource: { kind: "gateway", id: gatewayId }, constraints: {} },
    { capability: "models.chat", resource: { kind: "gateway", id: gatewayId }, constraints: {} },
  ]);

  const baseAuth = runtime.identityService.authContextForDevice(USER_ID, DEVICE_ID);
  assert.ok(baseAuth);
  const auth = { ...baseAuth, gatewayId };
  const delivered: ProtocolMessage[] = [];
  const conn = runtime.createProtocolConnection({
    auth,
    send: (m) => {
      delivered.push(m);
    },
  });

  try {
    await sendHello(conn);

    // Targets returns real host, workspace, and assistant.
    const targetsRes = await call(conn, delivered, MOBILE_COMPOSE_TARGETS_METHOD, {});
    assert.equal(targetsRes.ok, true);
    const targets = (targetsRes as SuccessResponse).result as {
      hosts: Array<{ id: string }>;
      workspaces: Array<{ id: string; creatable: boolean }>;
      assistants: Array<{ id: string; capability: string; available: boolean }>;
    };
    assert.equal(targets.hosts[0]?.id, "host-local");
    assert.equal(targets.workspaces[0]?.creatable, true);
    assert.equal(targets.assistants[0]?.id, assistant.id);
    assert.equal(targets.assistants[0]?.capability, "tool-capable");

    // Codex create + idempotent replay + fingerprint mismatch.
    const opCodex = randomUUID();
    const codexParams = {
      mode: "cli",
      hostId: "host-local",
      workspaceId: "ws-repo",
      provider: "codex",
      initialPrompt: "Run checks",
    };
    const res1 = await call(conn, delivered, MOBILE_COMPOSE_CREATE_METHOD, codexParams, opCodex);
    const receipt1 = (res1 as SuccessResponse).result as unknown as OperationReceipt;
    assert.equal(receipt1.state, "completed");
    assert.deepEqual(receipt1.resultRef, {
      kind: "conversation",
      id: gatewaySessionId("host-local", "codex", "codex-1"),
    });
    const resReplay = await call(conn, delivered, MOBILE_COMPOSE_CREATE_METHOD, codexParams, opCodex);
    assert.deepEqual((resReplay as SuccessResponse).result, receipt1);
    assert.equal(codexStarts, 1);

    const resMismatch = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { ...codexParams, initialPrompt: "Different prompt" },
      opCodex,
    );
    assert.equal(resMismatch.ok, false);
    assert.equal((resMismatch as ErrorResponse).error.code, "operation_id_reused");

    // Claude & AGY creation.
    const resClaude = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "cli", hostId: "host-local", workspaceId: "ws-repo", provider: "claude" },
      randomUUID(),
    );
    assert.deepEqual(((resClaude as SuccessResponse).result as unknown as OperationReceipt).resultRef, {
      kind: "conversation",
      id: gatewaySessionId("host-local", "claude-code", "cl-1"),
    });
    const resAgy = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "cli", hostId: "host-local", workspaceId: "ws-repo", provider: "agy" },
      randomUUID(),
    );
    assert.deepEqual(((resAgy as SuccessResponse).result as unknown as OperationReceipt).resultRef, {
      kind: "conversation",
      id: gatewaySessionId("host-local", "agy", "ag-1"),
    });
    assert.equal(claudeStarts, 1);
    assert.equal(acpStarts, 1);
    assert.equal(indexInvalidations, 3);

    // Assistant creation via real ModelChatService (without prompt -> completed).
    const resAsst = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "assistant", assistantId: assistant.id },
      randomUUID(),
    );
    const asstReceipt = (resAsst as SuccessResponse).result as unknown as OperationReceipt;
    assert.equal(asstReceipt.state, "completed");
    assert.equal(asstReceipt.resultRef?.kind, "model_chat");
    assert.ok(modelChatService.getChat(USER_ID, asstReceipt.resultRef!.id));

    // Partial failure: Codex created but initialPrompt fails -> durable outcome_unknown preserving resultRef!
    failNextPrompt = true;
    const opPartial = randomUUID();
    const partialRes = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "cli", hostId: "host-local", workspaceId: "ws-repo", provider: "codex", initialPrompt: "Boom" },
      opPartial,
    );
    const partialReceipt = (partialRes as SuccessResponse).result as unknown as OperationReceipt;
    assert.equal(partialReceipt.state, "outcome_unknown");
    assert.deepEqual(partialReceipt.resultRef, {
      kind: "conversation",
      id: gatewaySessionId("host-local", "codex", "codex-2"),
    });
    // Replay returns durable outcome_unknown without spawning a 3rd session.
    const partialReplay = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "cli", hostId: "host-local", workspaceId: "ws-repo", provider: "codex", initialPrompt: "Boom" },
      opPartial,
    );
    assert.equal(((partialReplay as SuccessResponse).result as unknown as OperationReceipt).state, "outcome_unknown");
    assert.equal(codexStarts, 2);

    // Claude initialPrompt throw persists durable outcome_unknown and blocks replay.
    failNextClaude = true;
    const opClaudeFail = randomUUID();
    const claudeFailParams = {
      mode: "cli",
      hostId: "host-local",
      workspaceId: "ws-repo",
      provider: "claude",
      initialPrompt: "Risky stdin",
    };
    const claudeFailRes = await call(conn, delivered, MOBILE_COMPOSE_CREATE_METHOD, claudeFailParams, opClaudeFail);
    assert.equal(((claudeFailRes as SuccessResponse).result as unknown as OperationReceipt).state, "outcome_unknown");
    const claudeFailReplay = await call(conn, delivered, MOBILE_COMPOSE_CREATE_METHOD, claudeFailParams, opClaudeFail);
    assert.equal(((claudeFailReplay as SuccessResponse).result as unknown as OperationReceipt).state, "outcome_unknown");
    assert.equal(claudeStarts, 2);
    failNextClaude = false;

    // Simulated restart: in_progress row in SQLite settles to outcome_unknown when ledger re-opens.
    const opRestart = randomUUID();
    database
      .prepare(
        `INSERT INTO mobile_protocol_operations (user_id, device_id, operation_id, fingerprint, method, receipt_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        USER_ID,
        DEVICE_ID,
        opRestart,
        "f".repeat(64),
        MOBILE_COMPOSE_CREATE_METHOD,
        JSON.stringify({
          operationId: opRestart,
          method: MOBILE_COMPOSE_CREATE_METHOD,
          state: "in_progress",
          fingerprintMatched: true,
          safeToResendSameOperationId: false,
        }),
        NOW,
        NOW,
      );
    const restartedLedger = new SqliteMobileOperationLedger(database);
    const recovered = await restartedLedger.get(
      { userId: USER_ID, deviceId: DEVICE_ID, operationId: opRestart },
      NOW + 1_000,
    );
    assert.equal(recovered.state, "outcome_unknown");

    // Live device revocation blocks subsequent sessions.create immediately.
    runtime.identityRepository.markDeviceRevoked(DEVICE_ID, USER_ID, NOW + 2_000);
    runtime.identityRepository.revokeAllGrants(DEVICE_ID, USER_ID, NOW + 2_000);
    const revokedRes = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "cli", hostId: "host-local", workspaceId: "ws-repo", provider: "codex" },
      randomUUID(),
    );
    const revokedReceipt = (revokedRes as SuccessResponse).result as unknown as OperationReceipt;
    assert.equal(revokedReceipt.state, "rejected");
    assert.equal(revokedReceipt.error?.code, "authorization_revoked");
  } finally {
    await conn.close("test_done");
    await runtime.close();
    database.close();
  }
});

test("registerMobileModelGateway automatically attaches live ModelChatService to core.compose", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);
    INSERT INTO users (id, username) VALUES ('${USER_ID}', 'owner');
  `);
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const runtime = createProductionMobileGatewayRuntime({
    database,
    masterSecret: Buffer.alloc(32, 0x63),
    gatewayVersion: "0.1.73-test",
    enabled: true,
    noiseEngine: unusedNoiseEngine,
    now: () => NOW,
  });
  const service = registerMobileModelGateway(runtime, { database, now: () => NOW });
  assert.equal(runtime.getModelChatService(), service);
  service.createEndpoint(USER_ID, {
    displayName: "Auto Wire",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11434/v1",
    networkClass: "loopback",
    authMode: "none",
    models: [
      {
        modelId: "wired-model",
        capabilities: { streaming: "supported", toolCalling: "unsupported", imageInput: "unknown" },
      },
    ],
  });
  const assistant = service.createAssistant(USER_ID, {
    displayName: "Wired Assistant",
    defaultEndpointId: service.listEndpoints(USER_ID)[0]!.id,
    defaultModelId: "wired-model",
  });
  const gatewayId = runtime.gateway.gatewayId;
  registerActiveDevice(runtime, [
    { capability: "sessions.read", resource: { kind: "gateway", id: gatewayId }, constraints: { readOnly: true } },
    { capability: "models.read", resource: { kind: "gateway", id: gatewayId }, constraints: { readOnly: true } },
    { capability: "sessions.create", resource: { kind: "gateway", id: gatewayId }, constraints: {} },
    { capability: "models.chat", resource: { kind: "gateway", id: gatewayId }, constraints: {} },
  ]);
  const baseAuth = runtime.identityService.authContextForDevice(USER_ID, DEVICE_ID);
  assert.ok(baseAuth);
  const delivered: ProtocolMessage[] = [];
  const conn = runtime.createProtocolConnection({
    auth: { ...baseAuth, gatewayId },
    send: (m) => {
      delivered.push(m);
    },
  });
  try {
    await sendHello(conn);
    const targetsRes = await call(conn, delivered, MOBILE_COMPOSE_TARGETS_METHOD, {});
    const targets = (targetsRes as SuccessResponse).result as {
      assistants: Array<{ id: string; available: boolean }>;
    };
    assert.deepEqual(targets.assistants.map((a) => [a.id, a.available]), [[assistant.id, true]]);

    const createRes = await call(
      conn,
      delivered,
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "assistant", assistantId: assistant.id },
      randomUUID(),
    );
    const receipt = (createRes as SuccessResponse).result as unknown as OperationReceipt;
    assert.equal(receipt.state, "completed");
    assert.equal(receipt.resultRef?.kind, "model_chat");
  } finally {
    await conn.close("test_done");
    await runtime.close();
    database.close();
  }
});
