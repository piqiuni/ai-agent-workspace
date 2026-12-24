import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocket, type RawData } from "ws";
import { StaticJoinTokenAuthorizer } from "../src/authorizer.js";
import {
  P2P_SIGNALING_MAGIC,
  P2P_SIGNALING_MAX_PAYLOAD_BYTES,
  P2PSignalingError,
  P2PSignalingExchange,
  P2pAggregatedDiagnosticsStore,
  P2pRolloutPolicyError,
  P2pRolloutPolicyStore,
  RelayP2PSignalingBridge,
  RelayP2PSignalingRejectCode,
  computeCohortHashHex,
  createControlPlaneP2PSignalingAuthorizer,
  decodeRelayP2PSignalingFrame,
  deriveAnswerDigest,
  deriveCandidateEnvelopeDigest,
  deriveCommitTokenDigest,
  deriveFinalBindingDigest,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
  encodeRelayP2PSignalingEnvelope,
  encodeRelayP2PSignalingReject,
  evaluateP2pRolloutPolicy,
  parseAggregatedDiagnosticsReport,
  parseP2pRolloutPolicyEnvelope,
  parseP2pRolloutPolicyJson,
  signP2pRolloutPolicy,
  verifyP2pRolloutPolicy,
  type P2PSignalingAuditEvent,
  type P2PSignalingEnvelope,
  type P2PSignalingSessionBinding,
  type P2PSignalingTicketProjection,
  type P2pRolloutPolicyBody,
} from "../src/p2p/index.js";
import { decodeAcceptedFrame, encodeJoinFrame, type RelayPeerRole } from "../src/protocol.js";
import { RelayServer, type RelayServerOptions } from "../src/server.js";

const ROUTE_A = "route_a_audit_470_000001";
const ROUTE_B = "route_b_audit_470_000002";
const TOKEN_GW = "gateway_token_470_0123456789abcd";
const TOKEN_MB = "mobile__token_470_0123456789abcd";
const ACCOUNT_ID = "acct_audit_470_00000001";
const GATEWAY_ID = "gateway.audit-470";
const DEVICE_ID = "device.audit-470";
const FINGERPRINT = Array.from({ length: 32 }, () => "AB").join(":");
const SALT = "abcdef0123456789abcdef0123456789";

const CANARIES = Object.freeze([
  "203.0.113.77",
  "2001:db8::dead:beef",
  "a=ice-pwd:CANARY_ICE_PWD_999",
  "Bearer CANARY_BEARER_TOKEN_470",
  "CANARY_PROMPT_TEXT_SECRET",
  "Z2F0ZXdheS1iYXNlNjQtc2VjcmV0LWtleS00NzA=",
  "dev:v1:canary-device-470",
  "gw:v1:canary-gateway-470",
  "route_canary_470_secret",
]);

const TICKET: P2PSignalingTicketProjection = {
  allowedIceProfiles: [
    {
      id: "p2p.ice-udp",
      transport: "udp",
      stunMode: "self-hosted",
      stunServiceId: "stun.audit",
      turnEnabled: false,
      publicStunEnabled: false,
    },
  ],
  candidatePolicy: {
    gatherHost: true,
    gatherSrflx: true,
    gatherRelay: false,
    trickle: true,
    maxCandidatesPerEnd: 32,
  },
  limits: {
    maxCandidatesPerEnd: 32,
    maxSignalingEnvelopes: 32,
    maxEnvelopeBytes: 64 * 1024,
    maxTotalCiphertextBytes: 256 * 1024,
    maxLogicalMessageBytes: 512 * 1024,
    maxFragments: 16,
  },
};

function findRepoRoot(): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(path.join(dir, "deploy", "p2p", "stun", "config.example.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("repo_root_not_found");
}

function sha256(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function hex64(fill: number): string {
  return Buffer.alloc(32, fill).toString("hex");
}

function uuid(n: number): string {
  return `47000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
}

function makeBinding(
  now: number,
  fill: number,
  overrides: Partial<P2PSignalingSessionBinding> = {},
): P2PSignalingSessionBinding {
  const base = {
    version: 1 as const,
    routeId: ROUTE_A,
    p2pSessionId: uuid(fill),
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    grantRevision: 1,
    routeGeneration: 1,
    capabilitySetDigest: sha256(`cap-${fill}`),
    p2pPolicyRevision: 1,
    killGeneration: 0,
    bootstrapDigest: sha256(`boot-${fill}`),
    candidateTicketDigest: sha256(`ticket-${fill}`),
    connectionNonce: hex64(fill),
    issuedAt: now,
    expiresAt: now + 15_000,
    ...overrides,
  };
  return Object.freeze({ ...base, sessionScopeDigest: deriveSessionScopeDigest(base) });
}

function makeOffer(binding: P2PSignalingSessionBinding, now: number, nonceFill = 11): P2PSignalingEnvelope {
  const webrtcDescription = {
    descriptionType: "offer" as const,
    sdp: "v=0\r\n",
    iceUfrag: "ufragA",
    icePassword: "passwordAlpha12345",
    dtlsRole: "actpass" as const,
    dtlsFingerprints: [{ algorithm: "sha-256" as const, value: FINGERPRINT }],
    candidatePolicy: { ...TICKET.candidatePolicy },
  };
  const offerDigest = deriveOfferDigest(webrtcDescription);
  return {
    v: 1,
    type: "offer",
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq: 1,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: deriveSignalingBindingDigest(binding.sessionScopeDigest, offerDigest),
    offerDigest,
    webrtcDescription,
  };
}

function makeAnswer(
  binding: P2PSignalingSessionBinding,
  offerDigest: string,
  now: number,
  nonceFill = 22,
): P2PSignalingEnvelope {
  const webrtcDescription = {
    descriptionType: "answer" as const,
    sdp: "v=0\r\n",
    iceUfrag: "ufragB",
    icePassword: "passwordBeta123456",
    dtlsRole: "active" as const,
    dtlsFingerprints: [{ algorithm: "sha-256" as const, value: FINGERPRINT }],
    candidatePolicy: { ...TICKET.candidatePolicy },
  };
  const answerDigest = deriveAnswerDigest(webrtcDescription);
  const transportProfileDigest = sha256("primary-v1");
  const signalingBindingDigest = deriveSignalingBindingDigest(binding.sessionScopeDigest, offerDigest);
  const p2pBindingDigest = deriveFinalBindingDigest(
    binding.sessionScopeDigest,
    offerDigest,
    answerDigest,
    transportProfileDigest,
  );
  return {
    v: 1,
    type: "answer",
    p2pSessionId: binding.p2pSessionId,
    senderRole: "gateway",
    seq: 1,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest,
    answerDigest,
    transportProfileDigest,
    p2pBindingDigest,
    webrtcDescription,
  };
}

function makeHostCandidate(
  binding: P2PSignalingSessionBinding,
  signalingBindingDigest: string,
  senderRole: "mobile" | "gateway",
  seq: number,
  nonceFill: number,
  candidateIndex: number,
  now: number,
  p2pBindingDigest?: string,
): P2PSignalingEnvelope {
  const candidate = {
    foundation: "fnd1",
    component: "rtp" as const,
    transport: "udp" as const,
    address: "192.0.2.10",
    port: 49_000 + candidateIndex,
    priority: 1_000_000 + candidateIndex,
    type: "host" as const,
  };
  const candidateDigest = deriveCandidateEnvelopeDigest({
    v: 1,
    p2pSessionId: binding.p2pSessionId,
    senderRole,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest,
    ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
    candidateIndex,
    candidate,
  });
  return {
    v: 1,
    type: "candidate-batch",
    p2pSessionId: binding.p2pSessionId,
    senderRole,
    seq,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest,
    ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
    candidates: [
      {
        v: 1,
        p2pSessionId: binding.p2pSessionId,
        senderRole,
        sessionScopeDigest: binding.sessionScopeDigest,
        signalingBindingDigest,
        ...(p2pBindingDigest === undefined ? {} : { p2pBindingDigest }),
        candidateIndex,
        candidate,
        candidateDigest,
      },
    ],
  };
}

function makeRolloutBody(now: number, overrides: Partial<P2pRolloutPolicyBody> = {}): P2pRolloutPolicyBody {
  return {
    policyRevision: 1,
    killGeneration: 0,
    enabled: true,
    remoteDisabled: false,
    issuedAt: now - 1_000,
    expiresAt: now + 3_600_000,
    supportedProtocolVersions: ["mobile-protocol-v1"],
    rolloutPercent: 100,
    cohortSalt: SALT,
    allowedPlatforms: ["ios", "android"],
    disabledPlatforms: [],
    disabledAppVersions: [],
    disabledNetworkClasses: [],
    disabledCohortHashes: [],
    ...overrides,
  };
}

function assertNoCanary(text: string): void {
  for (const canary of CANARIES) {
    assert.equal(text.includes(canary), false, `canary leaked: ${canary}`);
  }
}

function rawToBuffer(raw: RawData): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (Array.isArray(raw)) return Buffer.concat(raw.map((item) => Buffer.from(item)));
  return Buffer.from(raw);
}

class WsPeer {
  readonly ws: WebSocket;
  readonly #frames: Buffer[] = [];
  readonly #waiters: Array<{ resolve: (f: Buffer) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }> = [];
  readonly #closes: Array<(v: { code: number; reason: string }) => void> = [];
  #closed: { code: number; reason: string } | null = null;

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.on("message", (raw, isBinary) => {
      assert.equal(isBinary, true);
      const buf = rawToBuffer(raw);
      const w = this.#waiters.shift();
      if (w) {
        clearTimeout(w.timer);
        w.resolve(buf);
      } else {
        this.#frames.push(buf);
      }
    });
    ws.on("close", (code, reason) => {
      this.#closed = { code, reason: reason.toString("utf8") };
      for (const fn of this.#closes.splice(0)) fn(this.#closed);
      for (const w of this.#waiters.splice(0)) {
        clearTimeout(w.timer);
        w.reject(new Error("ws_closed"));
      }
    });
    ws.on("error", () => {});
  }

  send(frame: Buffer): void { this.ws.send(frame, { binary: true }); }

  async join(role: RelayPeerRole, routeId = ROUTE_A): Promise<void> {
    this.send(encodeJoinFrame(role, routeId, Buffer.from(role === "gateway" ? TOKEN_GW : TOKEN_MB)));
    assert.equal(decodeAcceptedFrame(await this.nextFrame()).role, role);
  }

  nextFrame(): Promise<Buffer> {
    const queued = this.#frames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const w = {
        resolve,
        reject,
        timer: setTimeout(() => reject(new Error("frame_timeout")), 2_000),
      };
      this.#waiters.push(w);
    });
  }

  waitClose(): Promise<{ code: number; reason: string }> {
    if (this.#closed) return Promise.resolve(this.#closed);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("close_timeout")), 2_000);
      this.#closes.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }
}

async function openPeer(url: string): Promise<WsPeer> {
  const ws = new WebSocket(url, { perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
  return new WsPeer(ws);
}

async function startTestRelay(t: TestContext, options: Partial<RelayServerOptions> = {}) {
  const authorizer = new StaticJoinTokenAuthorizer(
    [
      { routeId: ROUTE_A, credential: TOKEN_GW, roles: ["gateway"] },
      { routeId: ROUTE_A, credential: TOKEN_MB, roles: ["mobile"] },
    ],
    { singleUse: false },
  );
  const server = new RelayServer({
    host: "127.0.0.1",
    port: 0,
    allowInsecureLoopback: true,
    authorizer: (req) => authorizer.authorize(req),
    ...options,
  });
  const info = await server.start();
  t.after(() => server.close());
  return { server, url: info.url };
}

test("adversarial relay: opaque canary bytes pass unchanged, spoofed rejects and malformed frames fail closed", async (t) => {
  const audits: P2PSignalingAuditEvent[] = [];
  const { server, url } = await startTestRelay(t, {
    p2pSignaling: { onAudit: (event) => audits.push(event) },
  });
  const gw = await openPeer(url);
  const mb = await openPeer(url);
  await Promise.all([gw.join("gateway"), mb.join("mobile")]);

  const opaquePayload = Buffer.from(CANARIES.join("|"), "utf8");
  mb.send(encodeRelayP2PSignalingEnvelope("mobile", opaquePayload));
  const forwarded = await gw.nextFrame();
  assert.deepEqual(forwarded.subarray(12), opaquePayload);
  assert.equal(server.stats().forwardedFrames, 0);
  assert.equal(server.stats().p2pSignalingFrames, 1);

  mb.send(encodeRelayP2PSignalingReject("gateway", RelayP2PSignalingRejectCode.RoleMismatch));
  const rejectFrame = decodeRelayP2PSignalingFrame(await mb.nextFrame());
  assert.deepEqual(rejectFrame, {
    kind: "reject",
    role: "mobile",
    code: RelayP2PSignalingRejectCode.InvalidFrame,
  });

  const overflowHeader = Buffer.alloc(12);
  Buffer.from(P2P_SIGNALING_MAGIC).copy(overflowHeader, 0);
  overflowHeader[4] = 1;
  overflowHeader[5] = 1;
  overflowHeader[6] = 2;
  overflowHeader[7] = 0;
  overflowHeader.writeUInt32BE(0xffffffff, 8);
  assert.deepEqual(decodeRelayP2PSignalingFrame(overflowHeader), {
    kind: "invalid",
    reason: "length_invalid",
  });
  const oversizePayload = Buffer.alloc(12 + P2P_SIGNALING_MAX_PAYLOAD_BYTES + 1);
  Buffer.from(P2P_SIGNALING_MAGIC).copy(oversizePayload, 0);
  oversizePayload[4] = 1;
  oversizePayload[5] = 1;
  oversizePayload[6] = 2;
  oversizePayload.writeUInt32BE(P2P_SIGNALING_MAX_PAYLOAD_BYTES + 1, 8);
  assert.deepEqual(decodeRelayP2PSignalingFrame(oversizePayload), {
    kind: "invalid",
    reason: "payload_too_large",
  });

  // Malformed signaling does not poison healthy Relay data forwarding.
  const healthyData = Buffer.from("relay-business-frame-opaque");
  mb.send(healthyData);
  assert.deepEqual(await gw.nextFrame(), healthyData);
  assert.equal(server.stats().forwardedFrames, 1);

  // Audit records must be emitted and never include any canary string or raw identifier.
  assert.ok(audits.length >= 2);
  assertNoCanary(JSON.stringify(audits));

  // Revocation cuts both peers with 4012.
  assert.equal(server.disconnectRoutes([ROUTE_A], "device_revoked"), 2);
  assert.deepEqual(await gw.waitClose(), { code: 4012, reason: "device_revoked" });
  assert.deepEqual(await mb.waitClose(), { code: 4012, reason: "device_revoked" });
});

test("adversarial relay bridge: throwing audit sink cannot break forwarding and reject burst is capped", () => {
  const bridge = new RelayP2PSignalingBridge({
    now: () => 10_000,
    audit: () => {
      throw new Error(CANARIES.join(" "));
    },
  });
  const ok = bridge.handle(
    encodeRelayP2PSignalingEnvelope("mobile", Buffer.from("cipher")),
    "mobile",
    ROUTE_A,
    () => "queued",
  );
  assert.deepEqual(ok, { kind: "handled" });
  let emittedRejects = 0;
  for (let i = 0; i < 20; i += 1) {
    const res = bridge.handle(
      encodeRelayP2PSignalingEnvelope("gateway", Buffer.from("spoof")),
      "mobile",
      ROUTE_A,
      () => "queued",
    );
    if (res.kind === "reject") emittedRejects += 1;
  }
  assert.equal(emittedRejects, 4);
  assert.equal(bridge.stats().rejected, 20);
});

test("adversarial exchange: cross-session replay, premature final binding, gateway-only confirm, and live revocation", () => {
  let now = 100_000;
  let routeGeneration = 1;
  let revoked = false;
  const audits: P2PSignalingAuditEvent[] = [];
  const exchange = new P2PSignalingExchange({
    now: () => now,
    audit: (event) => audits.push(event),
    authorizer: ({ principal }) =>
      revoked
        ? { allowed: false, reason: "revoked" }
        : {
            allowed: true,
            binding: {
              accountId: ACCOUNT_ID,
              routeId: principal.routeId,
              gatewayId: GATEWAY_ID,
              deviceId: DEVICE_ID,
              gatewayKeyEpoch: 1,
              deviceKeyEpoch: 1,
              grantRevision: 1,
              routeGeneration,
            },
          },
  });
  const gw = { connectionId: "gw-1", routeId: ROUTE_A, role: "gateway" as const };
  const mb = { connectionId: "mb-1", routeId: ROUTE_A, role: "mobile" as const };

  const b1 = makeBinding(now, 1);
  exchange.openSession(gw, b1, TICKET);
  const offer1 = makeOffer(b1, now, 11);
  assert.equal(exchange.submit(mb, offer1).accepted, true);
  // Premature p2pBindingDigest on pre-answer candidate fails closed.
  const prematureCand = makeHostCandidate(
    b1,
    offer1.signalingBindingDigest,
    "mobile",
    2,
    12,
    0,
    now,
    sha256("fake-final"),
  );
  assert.throws(() => exchange.submit(mb, prematureCand), P2PSignalingError);

  const answer1 = makeAnswer(b1, offer1.type === "offer" ? offer1.offerDigest : "", now, 21);
  assert.equal(exchange.submit(gw, answer1).accepted, true);
  const finalDigest = answer1.type === "answer" ? answer1.p2pBindingDigest : "";
  const gwCommit = deriveCommitTokenDigest({
    p2pSessionId: b1.p2pSessionId,
    connectionEpoch: 1,
    routeGeneration: 1,
    p2pBindingDigest: finalDigest,
    writeFenceGeneration: 1,
  });
  // Gateway confirm alone must NOT complete session confirmation.
  const gwConfirm = exchange.submit(
    gw,
    {
      v: 1,
      type: "confirm",
      p2pSessionId: b1.p2pSessionId,
      senderRole: "gateway",
      seq: 2,
      nonce: hex64(31),
      sentAt: now,
      expiresAt: b1.expiresAt,
      sessionScopeDigest: b1.sessionScopeDigest,
      signalingBindingDigest: offer1.signalingBindingDigest,
      p2pBindingDigest: finalDigest,
      connectionEpoch: 1,
      commitTokenDigest: gwCommit,
    },
    { writeFenceGeneration: 1 },
  );
  assert.notEqual(gwConfirm.state, "confirmed");

  // Re-open with rotated routeGeneration: cross-session replay of offer1 must fail.
  routeGeneration = 2;
  now += 100;
  const b2 = makeBinding(now, 2, { routeGeneration: 2 });
  exchange.openSession(gw, b2, TICKET);
  assert.throws(() => exchange.submit(mb, offer1), P2PSignalingError);
  // Stale route B principal cannot query session A.
  assert.throws(
    () => exchange.query({ connectionId: "other", routeId: ROUTE_B, role: "mobile" }, { p2pSessionId: b2.p2pSessionId }),
    (err: unknown) => err instanceof P2PSignalingError && err.code === "not_found",
  );
  // Live revocation wipes session and blocks reads/writes.
  revoked = true;
  assert.throws(
    () => exchange.query(mb, { p2pSessionId: b2.p2pSessionId }),
    (err: unknown) => err instanceof P2PSignalingError && err.code === "revoked",
  );
  assert.ok(audits.length >= 3);
  const auditJson = JSON.stringify(audits);
  assertNoCanary(auditJson);
  for (const leak of [ROUTE_A, ROUTE_B, ACCOUNT_ID, GATEWAY_ID, DEVICE_ID, "passwordAlpha12345", "passwordBeta123456", "192.0.2.10", b1.p2pSessionId, b2.p2pSessionId]) {
    assert.equal(auditJson.includes(leak), false, `exchange audit leaked ${leak}`);
  }
});

test("adversarial exchange: control-plane authorizer outage fails closed without leaking internals", () => {
  const authorizer = createControlPlaneP2PSignalingAuthorizer(
    {
      authorizeP2PSignaling: () => ({
        allowed: true,
        accountId: ACCOUNT_ID,
        routeId: ROUTE_A,
        gatewayDeviceId: GATEWAY_ID,
        mobileDeviceId: DEVICE_ID,
        gatewayKeyEpoch: 1,
        mobileKeyEpoch: 1,
      }),
    } as never,
    () => {
      throw new Error(CANARIES.join(" "));
    },
  );
  const decision = authorizer({
    principal: { connectionId: "c1", routeId: ROUTE_A, role: "mobile" },
    now: 100_000,
  });
  assert.deepEqual(decision, { allowed: false, reason: "unavailable" });
});

test("adversarial rollout policy: non-bypass, signature tamper, duplicate keys, TOCTOU getters, and store monotonicity", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { privateKey: wrongKey } = generateKeyPairSync("ed25519");
  const trusted = new Map([[1, publicKey]]);
  const now = 1_800_000_000_000;
  const cohortHash = computeCohortHashHex(SALT, "device-seed-470");
  const store = new P2pRolloutPolicyStore({ maxHistory: 4 });
  const env1 = store.publish(makeRolloutBody(now, { allowedCohortHashes: [cohortHash] }), {
    signerKeyEpoch: 1,
    privateKey,
  });
  const baseTarget = {
    platform: "android" as const,
    appVersion: "1.2.3",
    protocolVersion: "mobile-protocol-v1",
    networkClass: "wifi" as const,
    cohortHash,
    deviceRevoked: false,
    leaseValid: true,
    protocolCompatible: true,
  };
  assert.equal(evaluateP2pRolloutPolicy({ envelope: env1, target: baseTarget, nowMs: now, trustedPublicKeys: trusted }).enabled, true);

  // Even allowlisted cohort cannot bypass revocation, invalid lease, or incompatible protocol.
  assert.equal(evaluateP2pRolloutPolicy({ envelope: env1, target: { ...baseTarget, deviceRevoked: true }, nowMs: now, trustedPublicKeys: trusted }).reason, "device_revoked");
  assert.equal(evaluateP2pRolloutPolicy({ envelope: env1, target: { ...baseTarget, leaseValid: false }, nowMs: now, trustedPublicKeys: trusted }).reason, "lease_invalid");
  assert.equal(evaluateP2pRolloutPolicy({ envelope: env1, target: { ...baseTarget, protocolCompatible: false }, nowMs: now, trustedPublicKeys: trusted }).reason, "protocol_incompatible");

  // Tampered signature, wrong signer, duplicate JSON keys, and throwing/mutating getters fail closed.
  const flipped = `${env1.authContext.signature.slice(0, -1)}${env1.authContext.signature.endsWith("0") ? "1" : "0"}`;
  assert.equal(verifyP2pRolloutPolicy({ ...env1, authContext: { ...env1.authContext, signature: flipped } }, trusted).ok, false);
  const wrongSigned = signP2pRolloutPolicy(env1.body, { signerKeyEpoch: 1, privateKey: wrongKey });
  assert.equal(verifyP2pRolloutPolicy(wrongSigned, trusted).ok, false);
  assert.throws(() => parseP2pRolloutPolicyJson(`{"v":1,"v":1,"policyVersion":"p2p-rollout-policy-v1"}`));

  const throwingGetter = Object.defineProperty({ ...env1 }, "body", {
    get() {
      throw new Error(CANARIES[3]);
    },
    enumerable: true,
  });
  const thrownVerify = verifyP2pRolloutPolicy(throwingGetter, trusted);
  assert.deepEqual(thrownVerify, { ok: false, reason: "policy_malformed" });
  // Info-1: direct parseP2pRolloutPolicyEnvelope wraps getter throws as structured policy_malformed.
  assert.throws(
    () => parseP2pRolloutPolicyEnvelope(throwingGetter),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_malformed" && !err.message.includes(CANARIES[3]!),
  );
  const badExt = Object.defineProperty({}, "app.note", { get() { throw new Error(CANARIES[3]!); }, enumerable: true });
  const badQp = { v: 1, policyVersion: "p2p-quality-policy-v1", policyRevision: 1, killGeneration: 0, minRelayValidSamples: 5, minDirectValidSamples: 5, windowDurationMs: 5_000, minRttImprovementBps: 2_000, minThroughputGainBps: 2_000, maxP95RegressionBps: 500, maxFailureRatioBps: 500, consecutivePassWindows: 3, consecutiveDegradeWindows: 3, retryCooldownMs: 30_000, extensions: badExt };
  assert.throws(
    () => parseP2pRolloutPolicyEnvelope({ ...env1, body: { ...env1.body, qualityPolicy: badQp } }),
    (err: unknown) => err instanceof P2pRolloutPolicyError && err.code === "policy_malformed" && !err.message.includes(CANARIES[3]!),
  );

  let reads = 0;
  const toctouBody = { ...env1.body };
  Object.defineProperty(toctouBody, "enabled", {
    get() {
      reads += 1;
      return reads !== 1;
    },
    enumerable: true,
  });
  assert.equal(verifyP2pRolloutPolicy({ ...env1, body: toctouBody }, trusted).ok, false);
  assert.equal(reads, 1);

  // Emergency disable increments both killGeneration & policyRevision and clears allowlist.
  const kill = store.emergencyDisable({ nowMs: now + 10 }, { signerKeyEpoch: 1, privateKey });
  assert.equal(kill.body.killGeneration, 1);
  assert.equal(kill.body.policyRevision, 2);
  assert.equal(kill.body.allowedCohortHashes, undefined);
  assert.throws(() => store.emergencyDisable({ nowMs: now + 20, ttlMs: 0 }, { signerKeyEpoch: 1, privateKey }));
  assert.throws(() => store.publish(makeRolloutBody(now, { policyRevision: 3, killGeneration: 0 }), { signerKeyEpoch: 1, privateKey }));
});

test("adversarial diagnostics: canary PII, TOCTOU/throwing getters, clock skew, expiry cap, and Prometheus labels", () => {
  const day30 = 30 * 24 * 60 * 60 * 1_000;
  const store = new P2pAggregatedDiagnosticsStore({ retentionMs: day30, windowMs: 120_000, maxReportsPerWindow: 2, maxBuckets: 1, bucketOverflowPolicy: "reject" });
  const bucketStart = 1_800_000_000_000;
  const valid = {
    v: 1 as const, schema: "p2p-diagnostics-aggregate-v1" as const, bucketStartUtcMs: bucketStart, bucketDurationMs: 300_000,
    platform: "android" as const, appVersionBucket: "1.2.x", networkClass: "wifi" as const, policyRevision: 1, killGeneration: 0,
    counters: { attempts: 1, selectedDirect: 0, qualityPassed: 0, fallbacks: 0, remoteDisabledFallbacks: 0 },
    reasonCounts: { policy_disabled: 1 }, rttBuckets: { lt_20ms: 0, "20_50ms": 1, "50_150ms": 0, "150_500ms": 0, gt_500ms: 0 },
    throughputBuckets: { lt_256k: 0, "256k_1m": 1, "1m_5m": 0, gt_5m: 0 },
  };
  for (const canary of CANARIES) {
    assert.equal(parseAggregatedDiagnosticsReport({ ...valid, extra: canary }).ok, false);
    assert.equal(parseAggregatedDiagnosticsReport({ ...valid, appVersionBucket: canary }).ok, false);
    assert.equal(parseAggregatedDiagnosticsReport({ ...valid, reasonCounts: { [canary]: 1 } }).ok, false);
  }
  const throwing = Object.defineProperty({ ...valid }, "platform", { get() { throw new Error(CANARIES[4]); }, enumerable: true });
  assert.equal(parseAggregatedDiagnosticsReport(throwing).ok, false);
  let pReads = 0;
  const toctou = Object.defineProperty({ ...valid }, "platform", { get() { pReads += 1; return pReads === 1 ? "android" : CANARIES[0]; }, enumerable: true });
  const toctouRes = parseAggregatedDiagnosticsReport(toctou);
  assert.equal(toctouRes.ok && toctouRes.report.platform === "android" && pReads === 1, true);
  assert.equal(store.ingest(valid, Number.NaN).accepted, false);
  assert.equal(store.ingest(valid, Number.POSITIVE_INFINITY).accepted, false);
  assert.equal(store.ingest(valid, -1).accepted, false);
  assert.equal(store.ingest({ ...valid, bucketDurationMs: 120_000 }, bucketStart).accepted, false);
  assert.equal(store.ingest({ ...valid, bucketStartUtcMs: bucketStart + 600_000 }, bucketStart).reason, "future_bucket");
  // Same-bucket merge across later ingestedAt cannot extend expiry beyond min(bucketStart, firstIngestedAt) + 30d.
  const futureBucket = { ...valid, bucketStartUtcMs: bucketStart + 300_000 };
  assert.equal(store.ingest(futureBucket, bucketStart).accepted, true);
  assert.equal(store.ingest(futureBucket, bucketStart + 60_000).accepted, true);
  assert.equal(store.ingest(futureBucket, bucketStart).reason, "sampling_capped");
  assert.equal(store.ingest({ ...futureBucket, networkClass: "cellular" }, bucketStart + 120_000).reason, "bucket_cap_reached");
  const summaryObj = store.exportSummary(bucketStart + day30 - 1);
  assert.equal(summaryObj.bucketCount === 1 && summaryObj.totals.counters.attempts === 2, true);
  const prom = store.renderPrometheus(bucketStart + 120_000);
  assertNoCanary(JSON.stringify(summaryObj));
  assertNoCanary(prom);
  for (const match of prom.matchAll(/\{([^}]+)\}/g)) {
    assert.deepEqual([...match[1]!.matchAll(/([a-z_]+)=/g)].map((m) => m[1]).sort(), ["bucket", "network_class", "platform", "version_bucket"]);
  }
  assert.equal(store.exportSummary(bucketStart + day30).bucketCount, 0);
  // True cross-window backward clock skew must not reset sampling_capped.
  const skewBucket = { ...valid, bucketStartUtcMs: bucketStart + 300_000 };
  assert.equal(store.ingest(skewBucket, bucketStart + 120_000).accepted, true);
  assert.equal(store.ingest(skewBucket, bucketStart + 120_000).accepted, true);
  assert.equal(store.ingest(skewBucket, bucketStart).reason, "sampling_capped");
});

test("static + behavioral audit: deploy/p2p/stun and deploy/relay defaults enforce STUN-only, privacy, and rate limits", async () => {
  const root = findRepoRoot();
  const stunDir = path.join(root, "deploy", "p2p", "stun");
  const configMod = (await import(pathToFileURL(path.join(stunDir, "config.mjs")).href)) as {
    parseStunConfig(input: unknown): Record<string, unknown>;
  };
  const protoMod = (await import(pathToFileURL(path.join(stunDir, "protocol.mjs")).href)) as {
    sourceIdentity(addr: string): string;
    classifyStunDatagram(d: Buffer, amp: { maxRequestBytes: number; maxAttributes: number }): { kind: string; code?: string };
  };
  const limiterMod = (await import(pathToFileURL(path.join(stunDir, "rateLimiter.mjs")).href)) as {
    StunRateLimiter: new (limits: Record<string, number>) => {
      allow(key: string, nowMs: number): { allowed: boolean; scope: string | null };
    };
  };
  const example = JSON.parse(readFileSync(path.join(stunDir, "config.example.json"), "utf8")) as Record<string, any>;
  configMod.parseStunConfig(example);
  for (const badFeature of ["turn", "allocation", "relay", "forwarding", "businessData"] as const) {
    assert.throws(() => configMod.parseStunConfig({ ...example, features: { ...example.features, [badFeature]: true } }));
  }
  assert.throws(() => configMod.parseStunConfig({ ...example, health: { host: "0.0.0.0", port: 9641 } }));
  assert.throws(() => configMod.parseStunConfig({ ...example, amplification: { ...example.amplification, echoRequestAttributes: true } }));
  assert.throws(() => configMod.parseStunConfig({ ...example, amplification: { ...example.amplification, maxRatio: 3.0 } }));

  // IPv4-mapped IPv6 collapses to IPv4 identity so dual-stack cannot double rate budget.
  assert.equal(protoMod.sourceIdentity("::ffff:192.0.2.1"), protoMod.sourceIdentity("192.0.2.1"));
  const oversized = Buffer.alloc(300, 0);
  assert.equal(protoMod.classifyStunDatagram(oversized, example.amplification).kind, "drop");

  const limiter = new limiterMod.StunRateLimiter({
    globalPacketsPerSecond: 10,
    globalBurst: 10,
    perSourcePacketsPerSecond: 1,
    perSourceBurst: 1,
    maxTrackedSources: 64,
    sourceIdleTtlMs: 5_000,
  });
  assert.equal(limiter.allow(protoMod.sourceIdentity("192.0.2.1"), 1_000).allowed, true);
  assert.deepEqual(limiter.allow(protoMod.sourceIdentity("::ffff:192.0.2.1"), 1_000), { allowed: false, scope: "source" });

  // Relay example configs must not ship plaintext secrets or insecure public listeners.
  for (const rel of ["deploy/relay/config.example.json", "deploy/relay/public/config.example.json"]) {
    const raw = readFileSync(path.join(root, rel), "utf8");
    const parsed = JSON.parse(raw) as Record<string, any>;
    const listener = parsed.listen ?? parsed.dataPlane;
    assert.equal(listener.allowInsecureLoopback, false);
    if (parsed.controlPlane) assert.equal(parsed.controlPlane.allowInsecureLoopback, false);
    assert.doesNotMatch(raw, /sk-|ghp_|AIza|BEGIN (?:RSA|EC|PRIVATE)/i);
  }
});
