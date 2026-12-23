import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  P2PSignalingError,
  P2PSignalingExchange,
  RelayP2PSignalingQuota,
  decodeRelayP2PSignalingFrame,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
  parseP2PSignalingEnvelope,
  type P2PSignalingEnvelope,
  type P2PSignalingSessionBinding,
  type P2PSignalingTicketProjection,
} from "../src/p2p/index.js";

const ROUTE_A = "route_a_abcdefghijklmnop";
const GATEWAY_ID = "gateway.fixture-1";
const DEVICE_ID = "device.fixture-1";
const FINGERPRINT = Array.from({ length: 32 }, () => "AA").join(":");
const DEFAULT_TICKET: P2PSignalingTicketProjection = {
  allowedIceProfiles: [
    {
      id: "p2p.ice-udp",
      transport: "udp",
      stunMode: "self-hosted",
      stunServiceId: "stun.fixture",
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

function digest(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function hex64(fill: number): string {
  return Buffer.alloc(32, fill).toString("hex");
}

function uuid(fill: number): string {
  return `11111111-1111-4111-8111-${fill.toString(16).padStart(12, "0")}`;
}

function makeBinding(now: number, fill: number): P2PSignalingSessionBinding {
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
    capabilitySetDigest: digest(`capabilities-${fill}`),
    p2pPolicyRevision: 1,
    killGeneration: 0,
    bootstrapDigest: digest(`bootstrap-${fill}`),
    candidateTicketDigest: digest(`ticket-${fill}`),
    connectionNonce: hex64(fill),
    issuedAt: now,
    expiresAt: now + 15_000,
  };
  return Object.freeze({ ...base, sessionScopeDigest: deriveSessionScopeDigest(base) });
}

function validOffer(now: number, fill: number): P2PSignalingEnvelope {
  const binding = makeBinding(now, fill);
  const webrtcDescription = {
    descriptionType: "offer" as const,
    sdp: "v=0\r\n",
    iceUfrag: "abcd",
    icePassword: "abcdefghijklmnop",
    dtlsRole: "actpass" as const,
    dtlsFingerprints: [{ algorithm: "sha-256" as const, value: FINGERPRINT }],
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx: true,
      gatherRelay: false as const,
      trickle: true as const,
      maxCandidatesPerEnd: 32,
    },
  };
  const offerDigest = deriveOfferDigest(webrtcDescription);
  return {
    v: 1,
    type: "offer",
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq: 1,
    nonce: hex64(1),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: deriveSignalingBindingDigest(
      binding.sessionScopeDigest,
      offerDigest,
    ),
    offerDigest,
    webrtcDescription,
  };
}

function xorshift(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
}

test("deterministic fuzz: opaque signaling frame decoder fails closed without throwing", () => {
  const next = xorshift(0x463c0de);
  const allowedKinds = new Set(["data", "invalid", "envelope", "reject"]);
  for (let index = 0; index < 2_000; index += 1) {
    const length = next() % 256;
    const frame = Buffer.alloc(length);
    for (let offset = 0; offset < length; offset += 1) frame[offset] = next() & 0xff;
    if (length >= 4 && index % 2 === 0) Buffer.from("SRP1", "ascii").copy(frame, 0);
    const decoded = decodeRelayP2PSignalingFrame(frame);
    assert.equal(allowedKinds.has(decoded.kind), true);
    if (decoded.kind === "envelope") {
      assert.equal(decoded.payloadLength >= 1, true);
      assert.equal(decoded.payloadLength <= 64 * 1024, true);
    }
  }
});

test("deterministic fuzz: envelope parser rejects malformed values without reflecting input", () => {
  const next = xorshift(0x465f00d);
  const valid = validOffer(100_000, 1);
  const keys = [...Object.keys(valid), "unknown", "payload", "token", "__proto__"];
  const primitives: unknown[] = [
    null,
    true,
    false,
    -1,
    0,
    1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "",
    "SECRET-FUZZ-VALUE",
    "A".repeat(100_000),
    [],
    {},
  ];
  for (let index = 0; index < 600; index += 1) {
    const candidate = { ...valid } as Record<string, unknown>;
    const mutations = 1 + (next() % 3);
    for (let mutation = 0; mutation < mutations; mutation += 1) {
      candidate[keys[next() % keys.length]!] = primitives[next() % primitives.length];
    }
    try {
      parseP2PSignalingEnvelope(candidate);
    } catch (error) {
      assert.equal(error instanceof P2PSignalingError, true);
      assert.equal((error as Error).message.includes("SECRET-FUZZ-VALUE"), false);
    }
  }
  const oversized = {
    ...valid,
    webrtcDescription: {
      ...(valid.type === "offer" ? valid.webrtcDescription : {}),
      sdp: "A".repeat(60 * 1024),
    },
  };
  assert.throws(
    () => parseP2PSignalingEnvelope(oversized),
    (error: unknown) => error instanceof P2PSignalingError,
  );
  assert.equal(parseP2PSignalingEnvelope(valid).envelope.type, "offer");
});

test("extension validation matches #465 value, control-character, and sensitive-key rules", () => {
  const valid = validOffer(100_000, 2);
  const parsed = parseP2PSignalingEnvelope({
    ...valid,
    extensions: {
      "app.offset": -7,
      "app.tokendigest": "x",
      "app.flag": true,
    },
  });
  assert.equal(parsed.envelope.extensions?.["app.offset"], -7);
  assert.equal(parsed.envelope.extensions?.["app.flag"], true);
  for (const extensions of [
    { "app.note": "line\nbreak" },
    { "app.ssn": "not-allowed" },
    { "app.business-payload": "not-allowed" },
  ]) {
    assert.throws(
      () => parseP2PSignalingEnvelope({ ...valid, extensions }),
      (error: unknown) => error instanceof P2PSignalingError,
    );
  }
});

test("deterministic fuzz: quota buckets and exchange rate keys stay bounded", () => {
  const next = xorshift(0x463ab145);
  const quota = new RelayP2PSignalingQuota({
    maxFrames: 4,
    maxBytes: 256,
    windowMs: 1_000,
    maxRoutes: 8,
  });
  let now = 1_000;
  for (let index = 0; index < 500; index += 1) {
    now += next() % 80;
    const route = `route_${String(index % 25).padStart(20, "0")}`;
    const bytes = 1 + (next() % 128);
    const decision = quota.consume(route, bytes, now);
    if (!decision.allowed) assert.equal(decision.retryAfterMs > 0, true);
  }
  assert.equal(quota.size() <= 8, true);

  const exchange = new P2PSignalingExchange({
    now: () => 100_000,
    authorizer: () => ({ allowed: false, reason: "not_found" }),
    limits: { maxRateKeys: 4 },
  });
  for (let index = 0; index < 40; index += 1) {
    const routeId = `route_${String(index).padStart(20, "b")}`;
    assert.throws(
      () =>
        exchange.query(
          { connectionId: `conn-${index}`, routeId, role: "mobile" },
          { p2pSessionId: uuid(9) },
        ),
      (error: unknown) =>
        error instanceof P2PSignalingError && error.code === "not_found",
    );
  }
  assert.equal(exchange.stats().operationLimiterKeys <= 4, true);
});

test("oversized quota attempts charge frame and remaining byte tokens", () => {
  const quota = new RelayP2PSignalingQuota({
    maxFrames: 2,
    maxBytes: 100,
    windowMs: 1_000,
    maxRoutes: 4,
  });
  const oversized = quota.consume("route_oversized_0000000001", 188, 1_000);
  assert.equal(oversized.allowed, false);
  if (!oversized.allowed) assert.equal(oversized.reason, "byte_quota");
  const next = quota.consume("route_oversized_0000000001", 10, 1_000);
  assert.equal(next.allowed, false);
  if (!next.allowed) assert.equal(next.reason, "byte_quota");
  const exhausted = quota.consume("route_oversized_0000000001", 10, 1_000);
  assert.equal(exhausted.allowed, false);
  if (!exhausted.allowed) assert.equal(exhausted.reason, "frame_quota");
  assert.equal(quota.consume("route_oversized_0000000001", 10, 2_000).allowed, true);
});

test("expired session tombstones and retry state remain bounded", () => {
  let now = 100_000;
  const exchange = new P2PSignalingExchange({
    now: () => now,
    authorizer: () => ({
      allowed: true,
      binding: {
        accountId: "acct_valid_123456789012",
        routeId: ROUTE_A,
        gatewayId: GATEWAY_ID,
        deviceId: DEVICE_ID,
        gatewayKeyEpoch: 1,
        deviceKeyEpoch: 1,
        grantRevision: 1,
        routeGeneration: 1,
      },
    }),
    limits: { maxTombstones: 4, maxRateKeys: 3 },
  });
  for (let attempt = 1; attempt <= 12; attempt += 1) {
    exchange.resetRetryBudget(GATEWAY_ID, DEVICE_ID);
    const binding = makeBinding(now, attempt);
    exchange.openSession(
      { connectionId: "gw", routeId: ROUTE_A, role: "gateway" },
      binding,
      DEFAULT_TICKET,
    );
    now = binding.expiresAt;
    exchange.expire(now);
  }
  const stats = exchange.stats();
  assert.equal(stats.tombstones <= 4, true);
  assert.equal(stats.sessions <= 4, true);
  assert.equal(stats.retryStates <= 3, true);
  assert.equal(stats.activeAttempts, 0);
});
