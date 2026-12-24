import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { ProtocolMessage, Response, SuccessResponse, ErrorResponse } from "@sovrel/mobile-contracts";
import { MOBILE_CAPABILITY_DEFINITIONS, normalizeMobileGrants } from "../src/mobile/identity/capabilities.js";
import {
  ComposeAuthorizer,
  ComposeSessionCreateService,
  GatewayMobileComposeModel,
  MOBILE_COMPOSE_CREATE_METHOD,
  MOBILE_COMPOSE_TARGETS_METHOD,
} from "../src/mobile/compose/index.js";
import { MobileProtocolRegistry } from "../src/mobile/protocol/capabilities.js";
import { createMobileProtocolConnection } from "../src/mobile/protocol/connection.js";
import { MobileProtocolError } from "../src/mobile/protocol/errors.js";
import { InMemoryOperationLedger } from "../src/mobile/protocol/operationLedger.js";
import { registerMobileComposeProtocol } from "../src/mobile/protocol/composeAdapter.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";
import type { HostRow, WorkspaceRow } from "../src/db.js";
import type { ModelChatService } from "../src/modelGateway/chat/service.js";

const GATEWAY_ID = "gw:v1:compose-proto";
const NOW = 1_766_560_100_000;

function makeHost(id = "host-1", userId = "user-1"): HostRow {
  return {
    id,
    userId,
    createdAt: NOW,
    updatedAt: NOW,
    config: { name: "Local", kind: "local", enabled: true },
  };
}

function makeWorkspace(id = "ws-1", hostId = "host-1", userId = "user-1"): WorkspaceRow {
  return {
    id,
    userId,
    hostId,
    projectId: null,
    cwd: "/srv/repo",
    branch: "main",
    kind: "checkout",
    parentWorkspaceId: null,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

async function setupConnection(
  auth: MobileAuthContext,
  model: GatewayMobileComposeModel,
) {
  const registry = new MobileProtocolRegistry();
  registerMobileComposeProtocol(registry, model);
  const delivered: ProtocolMessage[] = [];
  const conn = createMobileProtocolConnection({
    enabled: true,
    auth,
    gatewayId: GATEWAY_ID,
    gatewayVersion: "0.1.73-test",
    registry,
    operationLedger: new InMemoryOperationLedger(),
    now: () => NOW,
    send: (msg) => {
      delivered.push(msg);
    },
  });
  await conn.receive({
    v: 1,
    type: "hello",
    clientRequestId: randomUUID(),
    protocolVersions: [1],
    client: { platform: "android", appVersion: "1.0.0" },
  });
  return {
    conn,
    delivered,
    async request(method: string, params: Record<string, unknown>, operationId?: string): Promise<Response> {
      const requestId = randomUUID();
      await conn.receive({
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
      return response;
    },
  };
}

test("sessions.create capability definition allows gateway, host, and workspace with no extra constraints", () => {
  assert.deepEqual(MOBILE_CAPABILITY_DEFINITIONS["sessions.create"], {
    allowedResourceKinds: ["gateway", "host", "workspace"],
    allowedConstraints: [],
    highRisk: false,
  });
  assert.ok(
    normalizeMobileGrants([
      {
        capability: "sessions.create",
        resource: { kind: "workspace", id: "ws-1" },
        constraints: {},
      },
    ]),
  );
  assert.equal(
    normalizeMobileGrants([
      {
        capability: "sessions.create",
        resource: { kind: "conversation", id: "sess:v1:abc" },
        constraints: {},
      },
    ]),
    null,
  );
});

test("compose protocol strictly validates params and rejects cwd, shell args, mode mismatch, and lone surrogates", async () => {
  const host = makeHost();
  const ws = makeWorkspace();
  const model = new GatewayMobileComposeModel({
    getHost: (_u, id) => (id === host.id ? host : null),
    getWorkspace: (_u, id) => (id === ws.id ? ws : null),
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
    startCodexSession: async () => ({ thread: { id: "t1" }, nativeId: "t1" }),
    registerManagedCodexInput: () => {},
    rememberSummary: () => {},
    invalidateSessionIndexSnapshots: () => {},
    now: () => NOW,
  });

  const auth: MobileAuthContext = {
    userId: "user-1",
    deviceId: "dev-1",
    gatewayId: GATEWAY_ID,
    grantRevision: "1",
    grants: ["sessions.read", "sessions.create"],
    grantScopes: [
      { capability: "sessions.read", resource: { kind: "gateway", id: GATEWAY_ID }, constraints: { readOnly: true } },
      { capability: "sessions.create", resource: { kind: "gateway", id: GATEWAY_ID }, constraints: {} },
    ],
  };
  const { conn, request } = await setupConnection(auth, model);
  try {
    const badTargets = await request(MOBILE_COMPOSE_TARGETS_METHOD, { extra: true });
    assert.equal(badTargets.ok, false);
    assert.equal((badTargets as ErrorResponse).error.code, "invalid_params");

    const invalidCases: Record<string, unknown>[] = [
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", cwd: "/etc" },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", args: ["--danger"] },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", env: { FOO: "bar" } },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", assistantId: "asst-1" },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", endpointId: "ep-1" },
      { mode: "cli", hostId: "https://evil", workspaceId: "ws-1", provider: "codex" },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "bash" },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", initialPrompt: "a".repeat(12_001) },
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", modelId: "http://evil/model" },
      { mode: "assistant", assistantId: "asst-1", hostId: "host-1" },
      { mode: "assistant", assistantId: "asst-1", workspaceId: "ws-1" },
      { mode: "assistant", assistantId: "asst-1", provider: "codex" },
      { mode: "shell", hostId: "host-1" },
    ];
    for (const payload of invalidCases) {
      const response = await request(MOBILE_COMPOSE_CREATE_METHOD, payload, randomUUID());
      assert.equal(response.ok, false, JSON.stringify(payload));
      assert.equal((response as ErrorResponse).error.code, "invalid_params", JSON.stringify(payload));
    }
    // Lone surrogate is rejected fail-closed at the protocol envelope validator.
    const surrogateRes = await request(
      MOBILE_COMPOSE_CREATE_METHOD,
      { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex", initialPrompt: "bad\ud800text" },
      randomUUID(),
    );
    assert.equal(surrogateRes.ok, false);
    assert.equal((surrogateRes as ErrorResponse).error.code, "protocol_violation");
  } finally {
    await conn.close("done");
  }
});

test("sessions.create enforces workspace/host/gateway scoping, assistant models.chat, revocation, and masks errors", async () => {
  const host = makeHost("host-1", "user-1");
  const ws = makeWorkspace("ws-1", "host-1", "user-1");
  const wsOther = makeWorkspace("ws-2", "host-1", "user-1");

  const modelService = {
    listAssistants: () => [
      {
        id: "asst-1",
        displayName: "Helper",
        defaultEndpointId: "ep-1",
        defaultModelId: "gpt-4.1",
        systemPrompt: "",
        temperature: null,
        maxOutputTokens: null,
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      },
    ],
    listPublicProjection: () => ({
      endpoints: [
        {
          id: "ep-1",
          displayName: "OpenAI",
          protocol: "openai-compatible-chat",
          available: true,
          models: [
            { modelId: "gpt-4.1", capabilities: { streaming: "supported", toolCalling: "unsupported", imageInput: "unknown" } },
          ],
        },
      ],
      assistants: [{ id: "asst-1", displayName: "Helper", defaultModelId: "gpt-4.1", available: true }],
    }),
    createChat: () => ({ id: "chat-1", title: "New chat", assistantId: "asst-1", createdAt: NOW, updatedAt: NOW }),
    sendMessage: () => {
      throw new Error("raw secret provider failure C:\\Users\\Alice\\key.pem");
    },
  } as unknown as ModelChatService;

  const authorizer = new ComposeAuthorizer({ now: () => NOW });
  const service = new ComposeSessionCreateService(authorizer, {
    getHost: (_u, id) => (id === host.id ? host : null),
    getWorkspace: (_u, id) => (id === ws.id ? ws : id === wsOther.id ? wsOther : null),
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
    getModelChatService: () => modelService,
    startCodexSession: async () => {
      throw new Error("RAW_CLI_CRASH sk-secret123456 C:\\Users\\Alice");
    },
    now: () => NOW,
  });

  const makeCtx = (auth: MobileAuthContext) => ({
    auth,
    requestId: randomUUID(),
    method: MOBILE_COMPOSE_CREATE_METHOD,
    signal: new AbortController().signal,
    now: NOW,
    operationId: randomUUID(),
    fingerprint: "a".repeat(64),
  });

  // Trailing-space gatewayId fails strict match.
  const paddedGw = await service.create(
    { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex" },
    makeCtx({
      userId: "user-1",
      deviceId: "dev-1",
      gatewayId: `${GATEWAY_ID} `,
      grantRevision: "1",
      grants: ["sessions.create"],
      grantScopes: [{ capability: "sessions.create", resource: { kind: "gateway", id: GATEWAY_ID }, constraints: {} }],
    }),
  );
  assert.equal(paddedGw.state, "rejected");
  assert.equal(paddedGw.error?.code, "forbidden");

  // Workspace grant allows ws-1 (reaches stub -> error masked) and rejects ws-2.
  const wsAuth: MobileAuthContext = {
    userId: "user-1",
    deviceId: "dev-1",
    gatewayId: GATEWAY_ID,
    grantRevision: "1",
    grants: ["sessions.create"],
    grantScopes: [{ capability: "sessions.create", resource: { kind: "workspace", id: "ws-1" }, constraints: {} }],
  };
  const deniedWs = await service.create(
    { mode: "cli", hostId: "host-1", workspaceId: "ws-2", provider: "codex" },
    makeCtx(wsAuth),
  );
  assert.equal(deniedWs.state, "rejected");
  assert.equal(deniedWs.error?.code, "forbidden");

  const maskedFailure = await service.create(
    { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex" },
    makeCtx(wsAuth),
  );
  assert.equal(maskedFailure.state, "rejected");
  assert.equal(maskedFailure.error?.code, "upstream_failed");
  assert.equal(JSON.stringify(maskedFailure).includes("RAW_CLI_CRASH"), false);
  assert.equal(JSON.stringify(maskedFailure).includes("sk-secret"), false);
  assert.equal(JSON.stringify(maskedFailure).includes("Alice"), false);

  // Assistant requires models.chat in addition to gateway sessions.create.
  const noModelsChat = await service.create(
    { mode: "assistant", assistantId: "asst-1" },
    makeCtx({
      userId: "user-1",
      deviceId: "dev-1",
      gatewayId: GATEWAY_ID,
      grantRevision: "1",
      grants: ["sessions.create"],
      grantScopes: [{ capability: "sessions.create", resource: { kind: "gateway", id: GATEWAY_ID }, constraints: {} }],
    }),
  );
  assert.equal(noModelsChat.state, "rejected");
  assert.equal(noModelsChat.error?.code, "forbidden");

  // Assistant with initialPrompt where sendMessage fails after createChat returns outcome_unknown preserving model_chat ref.
  const partialAssistant = await service.create(
    { mode: "assistant", assistantId: "asst-1", initialPrompt: "Hello" },
    makeCtx({
      userId: "user-1",
      deviceId: "dev-1",
      gatewayId: GATEWAY_ID,
      grantRevision: "1",
      grants: ["sessions.create", "models.chat"],
      grantScopes: [
        { capability: "sessions.create", resource: { kind: "gateway", id: GATEWAY_ID }, constraints: {} },
        { capability: "models.chat", resource: { kind: "model", id: "ep-1::gpt-4.1" }, constraints: {} },
      ],
    }),
  );
  assert.equal(partialAssistant.state, "outcome_unknown");
  assert.deepEqual(partialAssistant.resultRef, { kind: "model_chat", id: "chat-1" });
  assert.equal(JSON.stringify(partialAssistant).includes("Alice"), false);

  // Aborted signal preserves MobileProtocolError reason and defaults to deadline_exceeded.
  const abortedTimeout = new AbortController();
  abortedTimeout.abort();
  const timeoutRes = await service.create(
    { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex" },
    { ...makeCtx(wsAuth), signal: abortedTimeout.signal },
  );
  assert.equal(timeoutRes.state, "rejected");
  assert.equal(timeoutRes.error?.code, "deadline_exceeded");

  const abortedRevoked = new AbortController();
  abortedRevoked.abort(new MobileProtocolError({ code: "authorization_revoked" }));
  const revokedRes = await service.create(
    { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex" },
    { ...makeCtx(wsAuth), signal: abortedRevoked.signal },
  );
  assert.equal(revokedRes.state, "rejected");
  assert.equal(revokedRes.error?.code, "authorization_revoked");

  // Claude with initialPrompt throwing after spawn/write returns outcome_unknown (never rejected) with masked error.
  const claudeService = new ComposeSessionCreateService(authorizer, {
    getHost: (_u, id) => (id === host.id ? host : null),
    getWorkspace: (_u, id) => (id === ws.id ? ws : null),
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
    createClaudeSession: async () => {
      throw new Error("CLAUDE_STDIN_SECRET sk-secret999999 C:\\Users\\Alice");
    },
    now: () => NOW,
  });
  const claudeUnknown = await claudeService.create(
    { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "claude", initialPrompt: "Ship it" },
    makeCtx(wsAuth),
  );
  assert.equal(claudeUnknown.state, "outcome_unknown");
  assert.equal(claudeUnknown.error?.code, "operation_outcome_unknown");
  assert.equal(JSON.stringify(claudeUnknown).includes("CLAUDE_STDIN_SECRET"), false);
  assert.equal(JSON.stringify(claudeUnknown).includes("Alice"), false);
});
