import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test, { type TestContext } from "node:test";
import { WebSocket, type RawData } from "ws";

import { StaticJoinTokenAuthorizer } from "../src/authorizer.js";
import { PublicRelayControlPlane } from "../src/control/index.js";
import { TokenBucketRateLimiter } from "../src/control/rateLimiter.js";
import {
  GATEWAY_CONTROL_PATH,
  GatewayControlJoinAuthorizer,
  gatewayControlSignature,
} from "../src/gatewayControlAuthorizer.js";
import { PublicRelayLogger, redactPublicLogFields } from "../src/ops/logging.js";
import {
  decodeAcceptedFrame,
  encodeJoinFrame,
  type RelayPeerRole,
} from "../src/protocol.js";
import {
  PushDispatcher,
  PushTokenRegistry,
  buildOpaquePushEnvelope,
  type PushProviderAdapter,
} from "../src/push/index.js";
import { RelayCloseCode } from "../src/router.js";
import { RelayServer, type RelayServerOptions } from "../src/server.js";

const NOW = 1_800_000_000_000;
const ROUTE_A = "route_m13_audit_420_a001";
const ROUTE_B = "route_m13_audit_420_b002";
const GW_TOKEN_A = "gw_audit_420_token_0123456789abcdef";
const MB_TOKEN_A = "mb_audit_420_token_0123456789abcdef";
const GW_TOKEN_B = "gw_audit_420_other_0123456789abcdef";
const MB_TOKEN_B = "mb_audit_420_other_0123456789abcdef";

// Synthetic canaries only — zero real secrets, keys, tokens, or personal paths.
const CANARY_PROMPT = "AUDIT_CANARY_PROMPT_BODY_420";
const CANARY_API_KEY = "sk-audit-canary-relay-420000000001";
const CANARY_BEARER = "Bearer audit-canary-relay-bearer-420";
const CANARY_PUSH_TOKEN = "fcm_audit_canary_push_token_420_0123456789abcdef";
const CANARY_IP_V4 = "203.0.113.42";
const CANARY_SECRET = Buffer.alloc(32, 0x42);

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function rawBytes(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data.map((entry) => Buffer.from(entry)));
  return Buffer.from(data);
}

async function startRelay(t: TestContext, options: RelayServerOptions) {
  const server = new RelayServer({
    host: "127.0.0.1",
    port: 0,
    allowInsecureLoopback: true,
    ...options,
  });
  const info = await server.start();
  t.after(async () => {
    await server.close();
  });
  return { server, info };
}

async function openWs(url: string): Promise<WebSocket> {
  return new Promise<WebSocket>((resolve, reject) => {
    const ws = new WebSocket(url, { perMessageDeflate: false });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once("close", (code, reason) =>
      resolve({ code, reason: reason.toString("utf8") }),
    );
  });
}

async function joinPeer(
  url: string,
  role: RelayPeerRole,
  routeId: string,
  credential: string,
): Promise<{ ws: WebSocket; connectionId: string }> {
  const ws = await openWs(url);
  const firstFrame = new Promise<Buffer>((resolve, reject) => {
    ws.once("message", (data) => resolve(rawBytes(data)));
    ws.once("close", (code, reason) =>
      reject(new Error(`closed:${code}:${reason.toString("utf8")}`)),
    );
    ws.once("error", reject);
  });
  ws.send(encodeJoinFrame(role, routeId, Buffer.from(credential, "utf8")), { binary: true });
  const accepted = decodeAcceptedFrame(await firstFrame);
  assert.equal(accepted.role, role);
  return { ws, connectionId: accepted.connectionId };
}

test("cross-tenant control isolation and revoked/expired credentials fail closed", async () => {
  const nowRef = { value: NOW };
  const control = new PublicRelayControlPlane({
    metadataHmacKey: randomBytes(32),
    pushEncryptionKey: randomBytes(32),
    now: () => nowRef.value,
  });
  const acctA = control.createAccount({ displayName: "Audit Tenant A" });
  const acctB = control.createAccount({ displayName: "Audit Tenant B" });
  const gwA = control.registerDevice(acctA.account.accountId, { kind: "gateway", displayName: "GW-A" });
  const mbA = control.registerDevice(acctA.account.accountId, { kind: "mobile", displayName: "MB-A" });
  const routeA = control.registerRoute(acctA.account.accountId, {
    gatewayDeviceId: gwA.deviceId,
    mobileDeviceId: mbA.deviceId,
  });

  // Cross-tenant reads and mutations must fail closed.
  assert.throws(() => control.getRouteView(acctB.account.accountId, routeA.routeId));
  assert.throws(() => control.revokeRoute(acctB.account.accountId, routeA.routeId));
  assert.throws(() => control.revokeDevice(acctB.account.accountId, mbA.deviceId));
  assert.throws(() => control.issueJoinCredential(acctB.account.accountId, routeA.routeId, "mobile"));

  const issued = control.issueJoinCredential(acctA.account.accountId, routeA.routeId, "mobile", {
    ttlMs: 30_000,
  });
  assert.equal(
    control.authorizeJoin({
      connectionId: "42000000-0000-4000-8000-000000000001",
      role: "mobile",
      routeId: routeA.routeId,
      credential: Buffer.from(issued.token, "utf8"),
      remoteAddress: CANARY_IP_V4,
    }).allowed,
    true,
  );
  // Wrong role using mobile credential must be rejected.
  assert.equal(
    control.authorizeJoin({
      connectionId: "42000000-0000-4000-8000-000000000002",
      role: "gateway",
      routeId: routeA.routeId,
      credential: Buffer.from(issued.token, "utf8"),
      remoteAddress: CANARY_IP_V4,
    }).allowed,
    false,
  );
  // Expired credential must be rejected.
  nowRef.value = NOW + 31_000;
  assert.equal(
    control.authorizeJoin({
      connectionId: "42000000-0000-4000-8000-000000000003",
      role: "mobile",
      routeId: routeA.routeId,
      credential: Buffer.from(issued.token, "utf8"),
      remoteAddress: CANARY_IP_V4,
    }).allowed,
    false,
  );

  // Account revocation cascades to device and routes.
  nowRef.value = NOW + 1_000;
  const fresh = control.issueJoinCredential(acctA.account.accountId, routeA.routeId, "mobile", {
    ttlMs: 60_000,
  });
  control.revokeAccount(acctA.account.accountId);
  assert.equal(
    control.authorizeJoin({
      connectionId: "42000000-0000-4000-8000-000000000004",
      role: "mobile",
      routeId: routeA.routeId,
      credential: Buffer.from(fresh.token, "utf8"),
      remoteAddress: CANARY_IP_V4,
    }).allowed,
    false,
  );

  // Gateway control authorizer sends HMAC signature + credential SHA-256 only (never raw token).
  let capturedBody = "";
  let capturedSignature = "";
  let capturedTimestamp = "";
  let capturedNonce = "";
  const controlAuth = new GatewayControlJoinAuthorizer({
    url: `http://127.0.0.1:8060${GATEWAY_CONTROL_PATH}`,
    sharedSecret: CANARY_SECRET,
    allowInsecureLoopback: true,
    now: () => NOW,
    nonce: () => "audit_nonce_420_0123456789",
    fetchImpl: async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      const headers = new Headers(init?.headers);
      capturedSignature = headers.get("x-sovrel-relay-signature") ?? "";
      capturedTimestamp = headers.get("x-sovrel-relay-timestamp") ?? "";
      capturedNonce = headers.get("x-sovrel-relay-nonce") ?? "";
      return new Response(JSON.stringify({ allowed: false }), { status: 403 });
    },
  });
  const decision = await controlAuth.authorize({
    connectionId: "42000000-0000-4000-8000-000000000005",
    role: "mobile",
    routeId: ROUTE_A,
    credential: Buffer.from(MB_TOKEN_A, "utf8"),
    remoteAddress: CANARY_IP_V4,
  });
  assert.deepEqual(decision, { allowed: false, outcome: "invalid_credential" });
  assert.equal(capturedBody.includes(MB_TOKEN_A), false);
  assert.equal(capturedBody.includes(sha256Hex(MB_TOKEN_A)), true);
  assert.equal(
    capturedSignature,
    gatewayControlSignature(CANARY_SECRET, capturedTimestamp, capturedNonce, capturedBody),
  );
  // Unavailable control plane must fail closed with unavailable (not allow).
  const unavailableAuth = new GatewayControlJoinAuthorizer({
    url: `http://127.0.0.1:8060${GATEWAY_CONTROL_PATH}`,
    sharedSecret: CANARY_SECRET,
    allowInsecureLoopback: true,
    fetchImpl: async () => new Response("down", { status: 503 }),
  });
  assert.deepEqual(
    await unavailableAuth.authorize({
      connectionId: "42000000-0000-4000-8000-000000000006",
      role: "mobile",
      routeId: ROUTE_A,
      credential: Buffer.from(MB_TOKEN_A, "utf8"),
      remoteAddress: CANARY_IP_V4,
    }),
    { allowed: false, outcome: "unavailable" },
  );
});

test("E2EE ciphertext canary opacity across Relay routes and zero leakage in Push or logs", async (t) => {
  const authorizer = new StaticJoinTokenAuthorizer([
    { routeId: ROUTE_A, roles: ["gateway"], credential: GW_TOKEN_A },
    { routeId: ROUTE_A, roles: ["mobile"], credential: MB_TOKEN_A },
    { routeId: ROUTE_B, roles: ["gateway"], credential: GW_TOKEN_B },
    { routeId: ROUTE_B, roles: ["mobile"], credential: MB_TOKEN_B },
  ]);
  const { info } = await startRelay(t, {
    authorizer: (req) => authorizer.authorize(req),
  });

  const gwA = await joinPeer(info.url, "gateway", ROUTE_A, GW_TOKEN_A);
  const mbA = await joinPeer(info.url, "mobile", ROUTE_A, MB_TOKEN_A);
  const gwB = await joinPeer(info.url, "gateway", ROUTE_B, GW_TOKEN_B);
  const mbB = await joinPeer(info.url, "mobile", ROUTE_B, MB_TOKEN_B);

  let routeBReceived = false;
  gwB.ws.on("message", () => {
    routeBReceived = true;
  });
  mbB.ws.on("message", () => {
    routeBReceived = true;
  });

  const ciphertext = randomBytes(96);
  const receivedOnA = new Promise<Buffer>((resolve) => {
    gwA.ws.once("message", (data) => resolve(rawBytes(data)));
  });
  mbA.ws.send(ciphertext, { binary: true });
  assert.deepEqual(await receivedOnA, ciphertext);
  await new Promise<void>((resolve) => setTimeout(resolve, 25));
  assert.equal(routeBReceived, false);

  gwA.ws.close();
  mbA.ws.close();
  gwB.ws.close();
  mbB.ws.close();

  // Push registry & dispatcher emit strictly opaque envelopes without prompts, keys, or tokens.
  const registry = new PushTokenRegistry();
  const deviceId = "dev:v1:42000000-0000-4000-8000-000000000099";
  const gatewayId = "gw:v1:42000000-0000-4000-8000-000000000001";
  const regView = registry.register(
    {
      deviceId,
      gatewayId,
      platform: "android",
      routeId: ROUTE_A,
      token: CANARY_PUSH_TOKEN,
    },
    NOW,
  );
  assert.equal(JSON.stringify(regView).includes(CANARY_PUSH_TOKEN), false);
  // Cross-device hijacking of the same push token must fail closed.
  assert.throws(() =>
    registry.register(
      {
        deviceId: "dev:v1:42000000-0000-4000-8000-000000000100",
        gatewayId,
        platform: "android",
        routeId: ROUTE_B,
        token: CANARY_PUSH_TOKEN,
      },
      NOW,
    ),
  );

  const sentPayloads: string[] = [];
  const adapter: PushProviderAdapter = {
    name: "fcm",
    isAvailable: () => true,
    async send(input) {
      sentPayloads.push(JSON.stringify(input.envelope));
      return { status: "accepted", receiptId: "rcpt_audit_420" };
    },
  };
  const dispatcher = new PushDispatcher({
    registry,
    adapters: { fcm: adapter },
    now: () => NOW,
  });
  const deliveryId = "dlv_audit_420_0123456789abcd";
  const targetHandle = "tgt_audit_420_0123456789abcd";
  const dispatch = await dispatcher.dispatch({
    deviceId,
    gatewayId,
    platform: "android",
    routeId: ROUTE_A,
    deliveryId,
    targetHandle,
    expiresAt: NOW + 60_000,
    // Injected forbidden fields must be dropped from the opaque envelope.
    prompt: CANARY_PROMPT,
    apiKey: CANARY_API_KEY,
    authorization: CANARY_BEARER,
  });
  assert.equal(dispatch.status, "delivered");
  assert.deepEqual(
    JSON.parse(sentPayloads[0]!),
    buildOpaquePushEnvelope({ deliveryId, targetHandle }),
  );
  for (const canary of [CANARY_PROMPT, CANARY_API_KEY, CANARY_BEARER, CANARY_PUSH_TOKEN, deviceId, gatewayId]) {
    assert.equal(sentPayloads[0]!.includes(canary), false, `push leaked ${canary}`);
  }

  // Relay logger allowlist strips all secrets, payloads, and identifiers.
  const emitted: string[] = [];
  const logger = new PublicRelayLogger({
    now: () => NOW,
    sink: (record) => emitted.push(JSON.stringify(record)),
  });
  logger.warn("join_rejected", {
    role: "mobile",
    reason: "join_rejected",
    prompt: CANARY_PROMPT,
    apiKey: CANARY_API_KEY,
    bearer: CANARY_BEARER,
    pushToken: CANARY_PUSH_TOKEN,
    routeId: ROUTE_A,
    remoteAddress: CANARY_IP_V4,
  } as never);
  const logOut = emitted.join("\n");
  for (const canary of [CANARY_PROMPT, CANARY_API_KEY, CANARY_BEARER, CANARY_PUSH_TOKEN, ROUTE_A, CANARY_IP_V4]) {
    assert.equal(logOut.includes(canary), false, `log leaked ${canary}`);
  }
  assert.deepEqual(redactPublicLogFields({ code: "secret_token_leak", status: "ok" }), {
    code: "[redacted]",
    status: "ok",
  });
});

test("Relay enforces frame/queue/connection limits, rate limits, offline close, and live revocation", async (t) => {
  const authorizer = new StaticJoinTokenAuthorizer(
    [
      { routeId: ROUTE_A, roles: ["gateway"], credential: GW_TOKEN_A },
      { routeId: ROUTE_A, roles: ["mobile"], credential: MB_TOKEN_A },
      { routeId: ROUTE_B, roles: ["gateway"], credential: GW_TOKEN_B },
    ],
    { singleUse: false },
  );
  const { server, info } = await startRelay(t, {
    limits: {
      maxFrameBytes: 4096,
      maxQueuedBytes: 8192,
      maxQueuedFrames: 2,
      maxConnections: 3,
      handshakeTimeoutMs: 500,
    },
    authorizer: (req) => authorizer.authorize(req),
  });

  // Query string on upgrade must be rejected (no credentials in URLs).
  await assert.rejects(() => openWs(`${info.url}?token=${MB_TOKEN_A}`));

  // Non-binary frame before join is rejected.
  const textWs = await openWs(info.url);
  const textClosed = waitClose(textWs);
  textWs.send(JSON.stringify({ prompt: CANARY_PROMPT }));
  assert.equal((await textClosed).code, RelayCloseCode.ProtocolError);

  // Mobile joining without an attached gateway fails closed with route_not_found.
  await assert.rejects(
    () => joinPeer(info.url, "mobile", ROUTE_A, MB_TOKEN_A),
    /closed:4003:route_not_found/,
  );

  // Gateway sending without an attached mobile returns CounterpartOffline (zero offline queue).
  const soloGw = await joinPeer(info.url, "gateway", ROUTE_A, GW_TOKEN_A);
  const soloClosed = waitClose(soloGw.ws);
  soloGw.ws.send(Buffer.from("0123456789abcdef"), { binary: true });
  assert.equal((await soloClosed).code, RelayCloseCode.CounterpartOffline);

  // Oversize frame closes mobile sender; mobile detach preserves the gateway route.
  const gw = await joinPeer(info.url, "gateway", ROUTE_A, GW_TOKEN_A);
  const mb = await joinPeer(info.url, "mobile", ROUTE_A, MB_TOKEN_A);
  const oversizeClosed = waitClose(mb.ws);
  mb.ws.send(randomBytes(4097), { binary: true });
  assert.equal((await oversizeClosed).code, RelayCloseCode.MessageTooLarge);

  // Live disconnectRoutes revokes both the retained gateway and reconnected mobile with AccessRevoked.
  const mb2 = await joinPeer(info.url, "mobile", ROUTE_A, MB_TOKEN_A);
  const gwRevoked = waitClose(gw.ws);
  const mbRevoked = waitClose(mb2.ws);
  const closedCount = server.disconnectRoutes([ROUTE_A], "device_revoked");
  assert.equal(closedCount, 2);
  assert.equal((await gwRevoked).code, RelayCloseCode.AccessRevoked);
  assert.equal((await mbRevoked).code, RelayCloseCode.AccessRevoked);

  // Rate limiter bounds burst traffic cleanly.
  const limiter = new TokenBucketRateLimiter(2, 10_000, 4);
  assert.equal(limiter.consume("peer-1", NOW).allowed, true);
  assert.equal(limiter.consume("peer-1", NOW).allowed, true);
  const blocked = limiter.consume("peer-1", NOW);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterMs > 0);
  assert.equal(limiter.consume("peer-1", NOW + 10_000).allowed, true);
});
