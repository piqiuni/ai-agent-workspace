import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { encodeBinaryTransferFrame, type ProtocolMessage, type Response, type Welcome } from "@sovrel/mobile-contracts";
import { ensureMobileIdentitySchema } from "../src/db/mobileIdentitySchema.js";
import { SqliteModelEndpointRepository } from "../src/db/modelGatewayRepository.js";
import { ensureModelGatewaySchema } from "../src/db/modelGatewaySchema.js";
import { deviceKeyFingerprint, type DevicePublicBundle } from "../src/deviceTranscript.js";
import {
  InMemoryAgentRunRepository,
  ModelAgentRuntime,
  resolveAgentRunPolicy,
  sanitizeToolOutput,
  validateRelativeWorkspacePath,
  type AgentModelProfile,
  type AgentModelTurn,
  type AgentWorkspaceAuthority,
} from "../src/modelGateway/agent/index.js";
import type { DirectModelAdapter } from "../src/modelGateway/chat/modelAdapter.js";
import { ensureModelGatewayChatSchema } from "../src/modelGateway/chat/schema.js";
import { ModelChatService } from "../src/modelGateway/chat/service.js";
import { SqliteModelChatStore } from "../src/modelGateway/chat/sqliteStore.js";
import { ModelChatError } from "../src/modelGateway/chat/errors.js";
import { ModelGatewayError } from "../src/modelGateway/errors.js";
import { decryptModelCredential, encryptModelCredential, normalizeModelCredential } from "../src/modelGateway/credentialCrypto.js";
import type { CanonicalModelEvent } from "../src/modelGateway/providers/openaiCompatibleTypes.js";
import { ModelEndpointService } from "../src/modelGateway/service.js";
import { assertResolvedAddressesForNetworkClass, canonicalizeModelBaseUrl, classifyIpAddress } from "../src/modelGateway/urlPolicy.js";
import { ComposeAuthorizer } from "../src/mobile/compose/authorization.js";
import { AttachmentUploadError, MOBILE_UPLOAD_CHUNK_BYTES, MobileAttachmentUploadStore } from "../src/mobile/composer/attachmentUploads.js";
import { ComposerAuthorization } from "../src/mobile/composer/composerAuthorization.js";
import { decodeGatewayNoisePreamble } from "../src/mobile/gateway/noisePreamble.js";
import type { GatewayNoiseEngine, GatewayNoiseHandshake, GatewayNoiseSession } from "../src/mobile/gateway/noiseTransport.js";
import { createMobileGatewayRuntime } from "../src/mobile/gateway/runtime.js";
import { MobileIdentityService } from "../src/mobile/identity/service.js";
import { SqliteMobileIdentityRepository } from "../src/mobile/identity/sqliteRepository.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { GatewayPublicBundle, MobileGrant } from "../src/mobile/identity/types.js";
import { gatewayKeyFingerprint, hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import { registerMobileModelGateway } from "../src/mobile/models/index.js";
import { registerMobileComposeProtocol } from "../src/mobile/protocol/composeAdapter.js";
import { registerMobileInboxProtocol } from "../src/mobile/protocol/inboxAdapter.js";
import { MobileProtocolRegistry, createMobileProtocolConnection, opaqueMobileUserScope } from "../src/mobile/protocol/index.js";
import { sanitizeProjectionText } from "../src/mobile/protocol/projectionSanitizer.js";
import { registerMobileSessionReadModel } from "../src/mobile/protocol/sessionAdapter.js";
import { SqliteMobileOperationLedger } from "../src/mobile/protocol/sqliteOperationLedger.js";
import { registerMobileTemplatesProtocol } from "../src/mobile/protocol/templatesAdapter.js";
import type { MobileAuthContext } from "../src/mobile/protocol/types.js";
import { registerMobileUsageProtocol } from "../src/mobile/protocol/usageAdapter.js";
import { cleanRunsText } from "../src/mobile/runs/projection.js";
import { SshAuthorizedKeyRouteRevocationStore } from "../src/mobile/ssh/authorizedKeys/routeRevocations.js";
import {
  SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS,
  SshDirectPolicyError,
  assertFixedSshForwardTarget,
  createSshDirectPolicy,
  ensureSshAuthorizedKeySchema,
  sshDirectRestrictionEvidenceDigest,
  startSshDirectProtocolIngress,
  verifyPinnedSshHostKey,
} from "../src/mobile/ssh/index.js";
import { projectMobileTemplates } from "../src/mobile/templates/projection.js";
import { projectMobileUsageOverview } from "../src/mobile/usage/projection.js";

const NOW = 1_800_000_000_000;
const USER_A = "64b000000000000000000420";
const USER_B = "64b000000000000000000421";
const MASTER_A = Buffer.alloc(32, 0x42);
const MASTER_B = Buffer.alloc(32, 0x99);
const SSH_FP = `SHA256:${Buffer.from("audit-420-host-key-fp-bytes-0001", "utf8").toString("base64").replace(/=+$/, "")}`;

// Strictly synthetic canaries — zero real secrets, keys, tokens, or personal paths.
const CANARY_API_KEY = "sk-audit-canary-42000000000000000001";
const CANARY_BEARER = "Bearer audit-canary-bearer-token-420";
const CANARY_COOKIE = "Cookie: ch_session=audit-canary-cookie-420";
const CANARY_SET_COOKIE = "Set-Cookie: ch_session=audit-canary-setcookie-420; HttpOnly";
const CANARY_PEM = "-----BEGIN OPENSSH PRIVATE KEY-----\naudit-canary-private-key-material-420\n-----END OPENSSH PRIVATE KEY-----";
const CANARY_WIN_PATH = "C:\\AuditCanary\\secrets\\id_ed25519";
const CANARY_POSIX_PATH = "/Users/audit-canary/.ssh/id_ed25519";
const CANARY_IP_V4 = "203.0.113.42";
const CANARY_IP_V6 = "2001:db8::cafe";
const CANARY_PROMPT = "AUDIT_CANARY_PROMPT_NEVER_LOG_420";

const uuid = (n: number): string => `42000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

function makeGatewayBundle(gatewayId = `gw:v1:${uuid(1)}`): GatewayPublicBundle {
  const ed = crypto.generateKeyPairSync("ed25519");
  const x = crypto.generateKeyPairSync("x25519");
  return {
    version: "gateway-public-bundle-v1",
    gatewayId,
    ed25519PublicKey: (ed.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (x.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 1,
    createdAt: NOW - 1_000,
  };
}

function makeDeviceBundle(deviceId = `dev:v1:${uuid(2)}`, keyEpoch = 1) {
  const ed = crypto.generateKeyPairSync("ed25519");
  const x = crypto.generateKeyPairSync("x25519");
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId,
    ed25519PublicKey: (ed.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (x.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch,
    createdAt: NOW - 500,
  };
  return { bundle, edPrivate: ed.privateKey };
}

function makeIdentityHarness(nowRef = { value: NOW }) {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  ensureMobileIdentitySchema(database);
  const repository = new SqliteMobileIdentityRepository(database);
  let seq = 0;
  const service = new MobileIdentityService({
    repository,
    clock: { now: () => nowRef.value },
    featureEnabled: () => true,
    ids: {
      next(kind) {
        seq += 1;
        const suffix = seq.toString(16).padStart(12, "0");
        if (kind === "intent") return `mpi:v1:42000000-0000-4000-8000-${suffix}`;
        if (kind === "request") return `mpr:v1:42000000-0000-4000-8000-${suffix}`;
        return `${kind}:420:${suffix}`;
      },
    },
  });
  return { database, repository, service, nowRef };
}

function makeVerifiedSshPolicy(mobileProtocolPort = 19_420, gatewayHttpPort = 8_060) {
  const binding = {
    version: "ssh-direct-restriction-binding-v1" as const,
    sshEndpointHost: CANARY_IP_V4,
    sshEndpointPort: 22_420,
    sshUsername: "sovrel-mobile-audit",
    mobileProtocolPort,
  };
  const checks = Object.fromEntries(
    SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS.map((name) => [name, true]),
  ) as Record<(typeof SSH_DIRECT_REQUIRED_RESTRICTION_CHECKS)[number], true>;
  const unsigned = {
    version: "windows-openssh-restrictions-v1" as const,
    status: "verified" as const,
    opensshVersion: "OpenSSH_for_Windows_9.5p2, LibreSSL 3.8.2",
    accountKind: "dedicated-non-admin" as const,
    binding,
    checks,
    verifiedAt: NOW,
  };
  return createSshDirectPolicy(
    {
      route: { kind: "ssh", host: CANARY_IP_V4, port: 22_420, username: "sovrel-mobile-audit", hostKeyFingerprint: SSH_FP, mobileProtocolPort },
      hostKeyAlgorithm: "ssh-ed25519",
      evidence: { ...unsigned, evidenceDigest: sshDirectRestrictionEvidenceDigest(unsigned) },
      maxConnections: 2,
    },
    { gatewayHttpPort, now: NOW },
  );
}

function responseFor(messages: readonly ProtocolMessage[], replyTo: string): Response {
  const found = [...messages].reverse().find((msg): msg is Response => msg.type === "response" && msg.replyTo === replyTo);
  assert.ok(found, `missing response for ${replyTo}`);
  return found;
}

async function openHello(registry: MobileProtocolRegistry, ledger: SqliteMobileOperationLedger, auth: MobileAuthContext, gatewayId = `gw:v1:${uuid(1)}`) {
  const messages: ProtocolMessage[] = [];
  const connection = createMobileProtocolConnection({
    enabled: true,
    send: async (message) => {
      messages.push(message);
    },
    auth,
    gatewayId,
    gatewayVersion: "0.1.73-audit",
    registry,
    operationLedger: ledger,
    now: () => NOW,
  });
  await connection.receive({ v: 1, type: "hello", clientRequestId: uuid(10), protocolVersions: [1], client: { platform: "android", appVersion: "0.1.73-audit" } });
  const welcome = messages.find((m): m is Welcome => m.type === "welcome");
  assert.ok(welcome);
  return { connection, messages, welcome };
}

function makeModelChatHarness() {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON; CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT NOT NULL);");
  database.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run(USER_A, "audit-a");
  database.prepare("INSERT INTO users (id, username) VALUES (?, ?)").run(USER_B, "audit-b");
  ensureModelGatewaySchema(database);
  ensureModelGatewayChatSchema(database);
  const endpointRepo = new SqliteModelEndpointRepository(database);
  const endpointService = new ModelEndpointService({ repository: endpointRepo, getMasterSecret: () => MASTER_A, now: () => NOW });
  const chatStore = new SqliteModelChatStore(database);
  let adapterCalls = 0;
  let script: (signal: AbortSignal) => AsyncIterable<CanonicalModelEvent> = async function* () {
    yield { type: "text_delta", text: "ok" };
    yield { type: "finish", reason: "stop", usage: null };
  };
  const adapter: DirectModelAdapter = {
    async listModels() {
      return { source: "manual_fallback", warningCode: null, models: [], observedAt: NOW };
    },
    async *streamChat(request) {
      adapterCalls += 1;
      for await (const event of script(request.signal)) yield event;
    },
  };
  const chatService = new ModelChatService({ store: chatStore, endpointRepository: endpointRepo, endpointService, adapter, now: () => NOW });
  return { database, endpointService, chatService, getAdapterCalls: () => adapterCalls, setScript: (fn: typeof script) => { script = fn; } };
}

test("pairing rejects unrequested sessions.create, wildcards, expired intents, and revoked devices", () => {
  const { service, nowRef } = makeIdentityHarness();
  const gw = makeGatewayBundle();
  const dev = makeDeviceBundle();
  const readOnly: MobileGrant[] = [
    { capability: "sessions.read", resource: { kind: "gateway", id: gw.gatewayId }, constraints: { readOnly: true } },
    { capability: "models.read", resource: { kind: "gateway", id: gw.gatewayId }, constraints: { readOnly: true } },
  ];
  const wildcard = service.createPairingIntent({
    userId: USER_A, operationId: uuid(101), gatewayDisplayName: "Audit GW", gatewayPublicBundle: gw,
    routes: [{ kind: "relay", origin: "wss://relay.example.test", routeId: "route_audit_420_0001" }],
    requestedGrants: [{ capability: "*" as never, resource: { kind: "gateway", id: gw.gatewayId }, constraints: {} }],
    ttlMs: 5 * 60_000,
  });
  assert.equal(wildcard.ok, false);

  const created = service.createPairingIntent({
    userId: USER_A, operationId: uuid(102), gatewayDisplayName: "Audit GW", gatewayPublicBundle: gw,
    routes: [{ kind: "relay", origin: "wss://relay.example.test", routeId: "route_audit_420_0001" }],
    requestedGrants: readOnly, ttlMs: 5 * 60_000,
  });
  assert.equal(created.ok, true);
  if (!created.ok) return;

  const nonce = Buffer.alloc(32, 0x33).toString("base64url");
  const transcript = buildMobilePairingTranscript({
    gatewayId: gw.gatewayId, gatewayFingerprint: gatewayKeyFingerprint(gw), intentId: created.value.intentId,
    pairingCodeHash: hashMobilePairingCode(created.value.bootstrap.pairingCode), deviceBundle: dev.bundle,
    deviceFingerprint: deviceKeyFingerprint(dev.bundle), grants: readOnly, nonce, issuedAt: NOW,
  });
  const redeemed = service.redeemPairingRequest({
    bootstrap: created.value.bootstrap, devicePublicBundle: dev.bundle, platform: "android", displayLabel: "Audit Phone",
    requestedGrants: readOnly, nonce, issuedAt: NOW, signature: crypto.sign(null, transcript, dev.edPrivate).toString("base64url"),
  });
  assert.equal(redeemed.ok, true);
  if (!redeemed.ok) return;

  const escalated = service.approvePairingRequest({
    requestId: redeemed.value.id, actorUserId: USER_A, operationId: uuid(103),
    approvedGrants: [...readOnly, { capability: "sessions.create", resource: { kind: "gateway", id: gw.gatewayId }, constraints: {} }],
  });
  assert.equal(escalated.ok, false);
  if (!escalated.ok) assert.equal(escalated.error.code, "pairing_scope_not_subset");

  assert.equal(service.approvePairingRequest({ requestId: redeemed.value.id, actorUserId: USER_B, operationId: uuid(104), approvedGrants: readOnly }).ok, false);
  assert.equal(service.approvePairingRequest({ requestId: redeemed.value.id, actorUserId: USER_A, operationId: uuid(105), approvedGrants: readOnly }).ok, true);
  assert.equal(service.authContextForDevice(USER_B, dev.bundle.deviceId), null);
  assert.equal(service.authorizeGrant({ userId: USER_A, deviceId: dev.bundle.deviceId, capability: "sessions.create", resource: { kind: "gateway", id: gw.gatewayId } }).ok, false);

  assert.equal(service.revokeDevice({ deviceId: dev.bundle.deviceId, actorUserId: USER_A, operationId: uuid(106) }).ok, true);
  assert.equal(service.authContextForDevice(USER_A, dev.bundle.deviceId), null);
  assert.equal(service.authorizeGrant({ userId: USER_A, deviceId: dev.bundle.deviceId, capability: "sessions.read", resource: { kind: "gateway", id: gw.gatewayId } }).ok, false);

  const expIntent = service.createPairingIntent({
    userId: USER_A, operationId: uuid(107), gatewayDisplayName: "Audit GW", gatewayPublicBundle: gw,
    routes: [{ kind: "relay", origin: "wss://relay.example.test", routeId: "route_audit_420_0002" }],
    requestedGrants: readOnly, ttlMs: 60_000,
  });
  assert.equal(expIntent.ok, true);
  if (!expIntent.ok) return;
  nowRef.value = NOW + 61_000;
  const expNonce = Buffer.alloc(32, 0x44).toString("base64url");
  const expTranscript = buildMobilePairingTranscript({
    gatewayId: gw.gatewayId, gatewayFingerprint: gatewayKeyFingerprint(gw), intentId: expIntent.value.intentId,
    pairingCodeHash: hashMobilePairingCode(expIntent.value.bootstrap.pairingCode), deviceBundle: dev.bundle,
    deviceFingerprint: deviceKeyFingerprint(dev.bundle), grants: readOnly, nonce: expNonce, issuedAt: nowRef.value,
  });
  const expiredRedeem = service.redeemPairingRequest({
    bootstrap: expIntent.value.bootstrap, devicePublicBundle: dev.bundle, platform: "ios", displayLabel: "Expired Phone",
    requestedGrants: readOnly, nonce: expNonce, issuedAt: nowRef.value,
    signature: crypto.sign(null, expTranscript, dev.edPrivate).toString("base64url"),
  });
  assert.equal(expiredRedeem.ok, false);
  if (!expiredRedeem.ok) assert.equal(expiredRedeem.error.code, "pairing_intent_expired");
});

test("missing grants fail closed across Work, Session, Composer, Inbox, Runs, Models, Usage, Templates, and Compose", async () => {
  const gwId = `gw:v1:${uuid(1)}`;
  const ledger = new SqliteMobileOperationLedger(new DatabaseSync(":memory:"));
  const registry = new MobileProtocolRegistry();
  let calls = 0;
  const failCall = () => {
    calls += 1;
    throw new Error("handler_must_not_run_without_grant");
  };
  registerMobileSessionReadModel(registry, { listSessions: async () => failCall(), openTranscriptStream: async () => failCall(), readWorkSnapshot: async () => failCall(), readTranscriptSnapshot: async () => failCall() });
  registerMobileInboxProtocol(registry, { readSnapshot: async () => failCall(), decide: async () => failCall(), respond: async () => failCall() });
  registerMobileUsageProtocol(registry, { readOverview: async () => failCall() });
  registerMobileTemplatesProtocol(registry, { listTemplates: async () => failCall() });
  registerMobileComposeProtocol(registry, { listTargets: async () => failCall(), createSession: async () => failCall() });
  const modelDb = new DatabaseSync(":memory:");
  ensureModelGatewaySchema(modelDb);
  ensureModelGatewayChatSchema(modelDb);
  registerMobileModelGateway({ registry, gateway: { gatewayId: gwId }, registerDisposer() {} }, { database: modelDb, now: () => NOW });

  const emptyAuth: MobileAuthContext = { userId: USER_A, deviceId: `dev:v1:${uuid(9)}`, gatewayId: gwId, grantRevision: "1", grants: [], grantScopes: [] };
  const { connection, messages } = await openHello(registry, ledger, emptyAuth, gwId);
  const requests = [
    { method: "sessions.work.snapshot", params: {} },
    { method: "sessions.snapshot", params: { sessionId: "sess:v1:abc" } },
    { method: "inbox.snapshot", params: {} },
    { method: "inbox.decide", params: { itemId: "item-1", expectedRevision: 1, decision: "approve" }, operationId: uuid(201) },
    { method: "models.catalog", params: {} },
    { method: "models.chat.create", params: {}, operationId: uuid(202) },
    { method: "usage.overview", params: { range: "7d" } },
    { method: "templates.list", params: {} },
    { method: "compose.targets", params: {} },
    { method: "sessions.create", params: { mode: "cli", hostId: "host-1", workspaceId: "ws-1", provider: "codex" }, operationId: uuid(203) },
  ];
  for (let i = 0; i < requests.length; i += 1) {
    const req = requests[i]!;
    const reqId = uuid(300 + i);
    await connection.receive({ v: 1, type: "request", requestId: reqId, ...req });
    const resp = responseFor(messages, reqId);
    assert.equal(resp.ok, false, req.method);
    if (!resp.ok) assert.equal(resp.error.code, "unsupported_capability", req.method);
  }
  assert.equal(calls, 0);

  const idHarness = makeIdentityHarness();
  const composeAuth = new ComposeAuthorizer({ identityRepository: idHarness.repository, now: () => NOW });
  assert.equal(composeAuth.checkCliCreate(emptyAuth, "host-1", "ws-1"), "forbidden");
  assert.equal(composeAuth.checkAssistantCreate(emptyAuth, { endpointId: "ep-1", modelId: "m-1", hasInitialPrompt: true }), "forbidden");
  const composerAuth = new ComposerAuthorization({ identityRepository: idHarness.repository, now: () => NOW });
  assert.equal(composerAuth.allows(emptyAuth, "sessions.send", { sessionId: "s-1", workspaceId: "ws-1" }), false);
  assert.notEqual(opaqueMobileUserScope(gwId, USER_A), opaqueMobileUserScope(gwId, USER_B));
});

test("Direct Model Gateway enforces vault AAD crypto, masking, SSRF/DNS rejection, and cross-tenant 404 isolation", async () => {
  const { endpointService, chatService, setScript, getAdapterCalls, database } = makeModelChatHarness();
  const normalized = normalizeModelCredential(CANARY_API_KEY);
  assert.equal(normalized.hint, "••••0001");
  const binding = { userId: USER_A, endpointId: `me:v1:${uuid(50)}`, credentialRevision: 1 };
  const envelope = encryptModelCredential(normalized.bytes, binding, MASTER_A);
  assert.equal(envelope.includes(CANARY_API_KEY), false);

  const parts = envelope.split(".");
  const rawCt = Buffer.from(parts[3]!, "base64url");
  rawCt[0] = rawCt[0]! ^ 0x01;
  parts[3] = rawCt.toString("base64url");
  assert.throws(() => decryptModelCredential(parts.join("."), binding, MASTER_A));
  assert.throws(() => decryptModelCredential(envelope, binding, MASTER_B));
  assert.throws(() => decryptModelCredential(envelope, { ...binding, userId: USER_B }, MASTER_A));
  assert.throws(() => decryptModelCredential(envelope, { ...binding, endpointId: `me:v1:${uuid(51)}` }, MASTER_A));
  assert.throws(() => decryptModelCredential(envelope, { ...binding, credentialRevision: 2 }, MASTER_A));

  assert.equal(classifyIpAddress("169.254.169.254"), "blocked");
  assert.equal(classifyIpAddress(CANARY_IP_V4), "blocked");
  assert.equal(classifyIpAddress(CANARY_IP_V6), "blocked");
  assert.equal(classifyIpAddress("64:ff9b::127.0.0.1"), "blocked");
  assert.throws(() => canonicalizeModelBaseUrl("https://metadata.google.internal/v1", "public-https"));
  assert.throws(() => canonicalizeModelBaseUrl("https://user:pass@api.example.com/v1", "public-https"));
  assert.throws(() => canonicalizeModelBaseUrl("http://api.example.com/v1", "public-https"));
  assert.throws(() => canonicalizeModelBaseUrl("https://169.254.169.254/latest/meta-data", "owner-private"));
  assert.throws(() => canonicalizeModelBaseUrl(`https://${CANARY_IP_V4}/v1`, "public-https"));
  assert.throws(() => canonicalizeModelBaseUrl("http://127.0.0.1:11434/v1?x=1", "loopback"));
  assert.throws(() => assertResolvedAddressesForNetworkClass("public-https", ["8.8.8.8", "127.0.0.1"]));
  assert.throws(() => assertResolvedAddressesForNetworkClass("owner-private", ["10.0.0.5", "169.254.169.254"]));

  const ep = endpointService.createEndpoint(USER_A, {
    displayName: "Audit Model Endpoint",
    protocol: "openai-compatible-chat",
    baseUrl: "http://127.0.0.1:11435/v1",
    networkClass: "loopback",
    authMode: "bearer",
    credential: CANARY_API_KEY,
    models: [{ modelId: "audit-model", source: "manual", capabilities: { streaming: "supported" }, observedAt: NOW, observedEndpointRevision: 1 }],
  });
  assert.equal(JSON.stringify(ep).includes(CANARY_API_KEY), false);
  assert.throws(
    () => endpointService.getEndpoint(USER_B, ep.id),
    (error: unknown) => error instanceof ModelGatewayError && error.status === 404 && error.code === "model_endpoint_not_found",
  );
  const pub = chatService.listPublicProjection(USER_A);
  assert.equal(JSON.stringify(pub).includes(CANARY_API_KEY), false);
  assert.equal(JSON.stringify(pub).includes("127.0.0.1:11435"), false);
  const rawDbDump = JSON.stringify(database.prepare("SELECT * FROM model_gateway_credentials").all());
  assert.equal(rawDbDump.includes(CANARY_API_KEY), false);

  const chat = chatService.createChat(USER_A, {});
  assert.throws(
    () => chatService.getChat(USER_B, chat.id),
    (error: unknown) => error instanceof ModelChatError && error.status === 404 && error.code === "chat_not_found",
  );
  setScript(async function* (signal) {
    yield { type: "text_delta", text: "partial-" };
    await new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error(`aborted ${CANARY_API_KEY}`)), { once: true });
    });
  });
  const sent = chatService.sendMessage(USER_A, chat.id, { operationId: uuid(401), endpointId: ep.id, modelId: "audit-model", content: CANARY_PROMPT });
  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  chatService.cancelAttempt(USER_A, chat.id, sent.attempt.id);
  const settled = await chatService.waitForAttempt(USER_A, sent.attempt.id);
  assert.equal(settled.state, "outcome_unknown");
  assert.equal(JSON.stringify(settled).includes(CANARY_API_KEY), false);
  assert.equal(getAdapterCalls(), 1);
  assert.equal(chatService.sendMessage(USER_A, chat.id, { operationId: uuid(401), endpointId: ep.id, modelId: "audit-model", content: CANARY_PROMPT }).deduplicated, true);
  assert.equal(getAdapterCalls(), 1);
  assert.throws(
    () => chatService.sendMessage(USER_A, chat.id, { operationId: uuid(401), endpointId: ep.id, modelId: "audit-model", content: "changed payload" }),
    (error: unknown) => error instanceof ModelChatError && error.status === 409 && error.code === "operation_payload_conflict",
  );
});

test("Model Agent Runtime rejects traversal, unapproved writes, unknown tools, and exhausted budgets", async () => {
  const modelProfile: AgentModelProfile = {
    endpointId: `me:v1:${uuid(60)}`,
    modelId: "audit-tool-model",
    capabilities: {
      streaming: "supported", systemPrompt: "supported", imageInput: "unknown", fileInput: "unknown",
      toolCalling: "supported", parallelToolCalls: "unsupported", structuredOutput: "unknown", reasoningSummary: "unknown",
      usageInputTokens: "supported", usageOutputTokens: "supported", usageCostUsd: "unsupported",
    },
    costBasis: "unpriced",
  };
  const readOnlyWs: AgentWorkspaceAuthority = { kind: "verified-workspace", id: "ws:v1:audit-ro", verified: true, canonicalRootToken: "root-opaque:audit", writable: false };
  assert.throws(() => validateRelativeWorkspacePath("../secret.txt"));
  assert.throws(() => validateRelativeWorkspacePath(CANARY_WIN_PATH));
  assert.throws(() => validateRelativeWorkspacePath(CANARY_POSIX_PATH));
  assert.throws(() => resolveAgentRunPolicy(modelProfile, readOnlyWs, { mode: "workspace-write" }));
  assert.throws(() => resolveAgentRunPolicy(modelProfile, readOnlyWs, { mode: "read-only", budgets: { maxKnownCostUsd: 1 } }));

  let executedTools = 0;
  let nextToolCall = { id: "call-1", name: "workspace_write", argumentsJson: JSON.stringify({ path: "src/a.ts", content: "pwn" }) };
  const runtime = new ModelAgentRuntime({
    repository: new InMemoryAgentRunRepository(),
    now: () => NOW,
    models: {
      async call(): Promise<AgentModelTurn> {
        return {
          text: null,
          toolCalls: [nextToolCall],
          finishReason: "tool_calls",
          usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
          costUsd: null,
          upstreamRequestId: "req-1",
        };
      },
    },
    tools: {
      async execute() {
        executedTools += 1;
        return { status: "succeeded", output: "must not execute" };
      },
    },
  });
  const created = runtime.createRun({ userId: USER_A, model: modelProfile, workspace: readOnlyWs, prompt: "audit read-only", policy: { mode: "read-only", budgets: { maxModelCalls: 2 } } });
  const result = await runtime.run(USER_A, created.id);
  assert.equal(executedTools, 0);
  assert.equal(result.status, "failed");
  assert.equal(result.terminal?.code, "tool_policy_denied");
  nextToolCall = { id: "call-2", name: "nonexistent_shell_exec", argumentsJson: "{}" };
  const unknownCreated = runtime.createRun({ userId: USER_A, model: modelProfile, workspace: readOnlyWs, prompt: "audit unknown tool", policy: { mode: "read-only", budgets: { maxModelCalls: 2 } } });
  const unknownResult = await runtime.run(USER_A, unknownCreated.id);
  assert.equal(executedTools, 0);
  assert.equal(unknownResult.status, "failed");
  assert.equal(unknownResult.terminal?.code, "unknown_tool");
  const budgetCreated = runtime.createRun({ userId: USER_A, model: modelProfile, workspace: readOnlyWs, prompt: "audit budget", policy: { mode: "read-only", budgets: { maxModelCalls: 1 } } });
  const budgetResult = await runtime.run(USER_A, budgetCreated.id);
  assert.equal(executedTools, 0);
  assert.equal(budgetResult.status, "budget_exhausted");
  assert.equal(budgetResult.terminal?.code, "max_model_calls_reached");
});

test("SSH fixed tunnel enforces SGP1 preamble, host-key pinning, port 8060 rejection, and live revocation + tombstone", async () => {
  assert.equal(decodeGatewayNoisePreamble(Buffer.from("BAD!\x00\x00\x00\x02{}")), null);
  assert.throws(() => assertFixedSshForwardTarget({ host: "127.0.0.1", port: 8060 }, 8060), (error) => error instanceof SshDirectPolicyError && error.code === "ssh_forward_target_rejected");
  assert.throws(() => makeVerifiedSshPolicy(8060, 8060), (error) => error instanceof SshDirectPolicyError && error.code === "ssh_route_descriptor_invalid");
  assert.throws(() => makeVerifiedSshPolicy(19_421, 19_421), (error) => error instanceof SshDirectPolicyError && error.code === "ssh_route_descriptor_invalid");
  assert.equal(verifyPinnedSshHostKey({ algorithm: "ssh-ed25519", fingerprint: SSH_FP }, { algorithm: "ecdsa-sha2-nistp256", fingerprint: SSH_FP }), false);

  const idHarness = makeIdentityHarness();
  ensureSshAuthorizedKeySchema(idHarness.database);
  const revocations = new SshAuthorizedKeyRouteRevocationStore(idHarness.database);
  const gw = makeGatewayBundle();
  const noiseEngine: GatewayNoiseEngine = {
    async startResponder(): Promise<GatewayNoiseHandshake> {
      const session: GatewayNoiseSession = { seal: async (bytes) => bytes, open: async (bytes) => bytes, close: async () => {} };
      return {
        readInitiatorMessage: async () => new Uint8Array(0),
        createResponderMessage: async () => new Uint8Array([0, 0, 0, 1, 0]),
        finish: async () => ({ session, handshakeHash: new Uint8Array(32) }),
        abort: async () => {},
      };
    },
  };
  const runtime = createMobileGatewayRuntime({ database: idHarness.database, masterSecret: MASTER_A, gatewayVersion: "0.1.73-audit", enabled: true, noiseEngine, gatewayHttpPort: 8_060, sshMobileProtocolPort: 19_420, now: () => NOW });
  const started = await startSshDirectProtocolIngress(runtime, { database: idHarness.database, gatewayHttpPort: 8_060, policy: makeVerifiedSshPolicy(19_420, 8_060), port: 19_420, now: () => NOW });
  try {
    const closed = await new Promise<boolean>((resolve) => {
      const socket = net.createConnection({ host: "127.0.0.1", port: started.address.port }, () => {
        socket.write(Buffer.from("HTTP/1.1 200 OK\r\n\r\n"));
      });
      socket.once("close", () => resolve(true));
      socket.once("error", () => resolve(true));
    });
    assert.equal(closed, true);
    assert.equal(started.ingress.stats().rejected >= 1, true);
    await started.ingress.revokeDevice(`dev:v1:${uuid(2)}`);
  } finally {
    await started.ingress.close();
    await runtime.close();
  }

  revocations.record({ gatewayId: gw.gatewayId, deviceId: `dev:v1:${uuid(2)}`, userId: USER_A, routeId: "ssh-route-audit-420", routeHandle: `sshroute:v1:${uuid(3)}`, reason: "device_revoked", actorUserId: USER_A, operationId: uuid(501) }, NOW);
  assert.equal(revocations.hasActive(gw.gatewayId, `dev:v1:${uuid(2)}`, "ssh-route-audit-420"), true);
});

test("durable operation ledger crash-reconciles in_progress to outcome_unknown and rejects fingerprint mismatch", async () => {
  const db = new DatabaseSync(":memory:");
  const first = new SqliteMobileOperationLedger(db);
  const opId = uuid(601);
  assert.deepEqual(
    await first.begin({ userId: USER_A, deviceId: `dev:v1:${uuid(2)}`, operationId: opId, method: "sessions.send", capabilityId: "core.sessions", methodRevision: 1, fingerprint: "a".repeat(64), createdAt: NOW }),
    { kind: "new" },
  );
  const restarted = new SqliteMobileOperationLedger(db);
  const status = await restarted.get({ userId: USER_A, deviceId: `dev:v1:${uuid(2)}`, operationId: opId }, NOW + 1_000);
  assert.equal(status.state, "outcome_unknown");
  if (status.state !== "not_seen" && status.state !== "expired") assert.equal(status.safeToResendSameOperationId, false);
  const mismatch = await restarted.begin({ userId: USER_A, deviceId: `dev:v1:${uuid(2)}`, operationId: opId, method: "sessions.send", capabilityId: "core.sessions", methodRevision: 1, fingerprint: "b".repeat(64), createdAt: NOW + 1_000 });
  assert.equal(mismatch.kind, "existing");
  if (mismatch.kind === "existing") assert.equal(mismatch.receipt.fingerprintMatched, false);
  await assert.rejects(() => restarted.finish({ userId: USER_A, deviceId: `dev:v1:${uuid(2)}`, operationId: opId, state: "completed", settledAt: NOW + 2_000 }));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sovrel-audit-420-"));
  const store = new MobileAttachmentUploadStore({ stagingRoot: path.join(tmpDir, "staging"), uploadsRoot: path.join(tmpDir, "uploads"), now: () => NOW });
  try {
    const authA: MobileAuthContext = { userId: USER_A, deviceId: `dev:v1:${uuid(2)}`, grantRevision: "1", grants: ["files.upload"] };
    const bindingA = { auth: authA, connectionId: uuid(701), connectionEpoch: "epoch-a" };
    const bindingB = { auth: { ...authA, userId: USER_B }, connectionId: uuid(702), connectionEpoch: "epoch-b" };
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 1]);
    const ticket = store.begin({
      binding: bindingA, operationId: uuid(703), sessionId: "sess:v1:audit-420",
      host: { id: "h-1", userId: USER_A, config: { kind: "local", name: "local" } } as never,
      workspaceId: "ws-1", kind: "image", name: "audit.png", mimeType: "image/png",
      sizeBytes: pngBytes.byteLength, maxBytes: MOBILE_UPLOAD_CHUNK_BYTES,
    });
    await assert.rejects(
      () => store.status(ticket.uploadId, bindingB),
      (error: unknown) => error instanceof AttachmentUploadError && error.code === "not_found",
    );
    const badDigest = crypto.createHash("sha256").update(Buffer.from("tampered")).digest();
    const badFrame = encodeBinaryTransferFrame({ kind: "upload", transferId: ticket.uploadId, offset: 0, sha256: badDigest, payload: pngBytes });
    assert.ok(badFrame.byteLength > pngBytes.byteLength);
    await assert.rejects(
      () => store.receiveChunk({ kind: "upload", transferId: ticket.uploadId, offset: 0, sha256: badDigest, payload: pngBytes }, bindingA),
      /chunk_digest_mismatch/,
    );
  } finally {
    store.dispose();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("canary redaction audit strips API keys, Bearer tokens, cookies, PEM markers, and absolute paths", () => {
  const sample = [CANARY_API_KEY, CANARY_BEARER, CANARY_COOKIE, CANARY_SET_COOKIE, CANARY_PEM, CANARY_WIN_PATH, CANARY_POSIX_PATH].join("\n");
  const projected = sanitizeProjectionText(sample);
  for (const canary of [CANARY_API_KEY, "audit-canary-bearer-token-420", "audit-canary-cookie-420", "audit-canary-setcookie-420", "audit-canary-private-key-material-420", "AuditCanary", "audit-canary/.ssh"]) {
    assert.equal(projected.includes(canary), false, `projected leaked ${canary}`);
  }
  const runsText = cleanRunsText(sample, 2_000) ?? "";
  for (const canary of [CANARY_API_KEY, "audit-canary-bearer-token-420", "audit-canary-cookie-420", "AuditCanary"]) {
    assert.equal(runsText.includes(canary), false, `runs leaked ${canary}`);
  }
  const toolRedacted = sanitizeToolOutput(
    [
      CANARY_API_KEY,
      CANARY_BEARER,
      CANARY_COOKIE,
      CANARY_SET_COOKIE,
      CANARY_PEM,
      CANARY_WIN_PATH,
      CANARY_POSIX_PATH,
      "/tmp/audit-canary.key",
      "/opt/audit-canary/secret",
      "/usr/local/audit-canary/key",
      "/private/var/audit-canary/key",
    ].join("\n"),
    2_000,
  );
  for (const canary of [
    CANARY_API_KEY,
    "audit-canary-bearer-token-420",
    "audit-canary-cookie-420",
    "audit-canary-setcookie-420",
    "audit-canary-private-key-material-420",
    "AuditCanary",
    "audit-canary/.ssh",
    "/tmp/audit-canary",
    "/opt/audit-canary",
    "/usr/local/audit-canary",
    "/private/var/audit-canary",
  ]) {
    assert.equal(toolRedacted.includes(canary), false, `tool output leaked ${canary}`);
  }
  assert.equal(sanitizeToolOutput("cookie=audit-canary-cookie-assign-420", 2_000).includes("audit-canary-cookie-assign-420"), false);

  const templates = projectMobileTemplates(
    [{ id: "audit-plugin", name: "Audit", version: "1.0.0", capabilities: ["prompt-templates"], promptTemplates: [{ id: "tpl-1", title: `Check ${CANARY_API_KEY}`, description: CANARY_WIN_PATH, prompt: `${CANARY_BEARER} ${CANARY_COOKIE}` }] } as never],
    { "audit-plugin": true },
  );
  const templatesJson = JSON.stringify(templates);
  for (const canary of [CANARY_API_KEY, "audit-canary-bearer-token-420", "audit-canary-cookie-420", "AuditCanary"]) {
    assert.equal(templatesJson.includes(canary), false, `templates leaked ${canary}`);
  }

  const usage = projectMobileUsageOverview({
    range: "7d",
    generatedAt: NOW,
    totals: { sessionsCount: 1, turnCount: 1, inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, totalTokens: 15, cacheHitRate: 0, unpricedTokens: 15, unpricedSessions: 1 },
    byCost: { nativeUsd: 0, estimatedApiUsd: 0, estimatedSubscriptionUsd: 0, totalKnownUsd: 0, unpricedTokens: 15, unpricedSessions: 1 },
    byModel: [{ provider: "codex", model: CANARY_API_KEY, sessionsCount: 1, totalTokens: 15, inputTokens: 10, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, cacheHitRate: 0, nativeCostUsd: 0, estimatedCostUsd: 0, costSource: "unpriced" }],
    byProvider: [],
    quotas: [],
    budgets: [{ source: "user-budget", scope: "global", monthUtc: "2026-12", billingMode: "api", monthlyUsdLimit: null, monthlyTokenLimit: null, warnThresholdPercent: 80, usedUsd: 0, remainingUsd: null, usdUsedPercent: null, usedTokens: 15, remainingTokens: null, tokenUsedPercent: null, status: "unconfigured" }],
    syncMeta: { lastSyncedAt: NOW, hostsSynced: 1, hostsTotal: 1, stale: false },
  } as never);
  assert.equal(JSON.stringify(usage).includes(CANARY_API_KEY), false);
});
