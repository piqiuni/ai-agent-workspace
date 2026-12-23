import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  P2PSignalingError,
  P2PSignalingExchange,
  deriveCandidateEnvelopeDigest,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
  type CandidateBatchSignalingEnvelope,
  type CloseSignalingEnvelope,
  type OfferDescription,
  type OfferSignalingEnvelope,
  type P2PSignalingAuthorizationBinding,
  type P2PSignalingAuthorizer,
  type P2PSignalingExchangeLimits,
  type P2PSignalingPrincipal,
  type P2PSignalingSessionBinding,
} from "../src/p2p/index.js";

const ROUTE_A = "route_a_abcdefghijklmnop";
const ROUTE_B = "route_b_abcdefghijklmnop";
const GATEWAY_ID = "gateway.fixture-1";
const DEVICE_ID = "device.fixture-1";
const FINGERPRINT = Array.from({ length: 32 }, () => "AA").join(":");

function digest(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function hex64(fill: number): string {
  return Buffer.alloc(32, fill).toString("hex");
}

function uuid(n: number): string {
  return `11111111-1111-4111-8111-${n.toString(16).padStart(12, "0")}`;
}

function offerDescription(label = "offer"): OfferDescription {
  return {
    descriptionType: "offer",
    sdp: `v=0\r\no=${label}\r\n`,
    iceUfrag: "abcd",
    icePassword: "abcdefghijklmnop",
    dtlsRole: "actpass",
    dtlsFingerprints: [{ algorithm: "sha-256", value: FINGERPRINT }],
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx: true,
      gatherRelay: false,
      trickle: true,
      maxCandidatesPerEnd: 32,
    },
  };
}

class Directory {
  readonly bindings = new Map<string, P2PSignalingAuthorizationBinding>();

  allow(
    routeId: string,
    gatewayId = GATEWAY_ID,
    deviceId = DEVICE_ID,
  ): void {
    this.bindings.set(
      routeId,
      Object.freeze({
        accountId: "acct_valid_123456789012",
        routeId,
        gatewayId,
        deviceId,
        gatewayKeyEpoch: 1,
        deviceKeyEpoch: 1,
        grantRevision: 1,
        routeGeneration: 1,
      }),
    );
  }

  authorizer(): P2PSignalingAuthorizer {
    return ({ principal }) => {
      const binding = this.bindings.get(principal.routeId);
      return binding
        ? { allowed: true, binding }
        : { allowed: false, reason: "not_found" };
    };
  }
}

function makeBinding(
  routeId: string,
  now: number,
  session: number,
  overrides: Partial<P2PSignalingSessionBinding> = {},
): P2PSignalingSessionBinding {
  const base = {
    version: 1 as const,
    routeId,
    p2pSessionId: uuid(session),
    gatewayId: GATEWAY_ID,
    deviceId: DEVICE_ID,
    gatewayKeyEpoch: 1,
    deviceKeyEpoch: 1,
    grantRevision: 1,
    routeGeneration: 1,
    capabilitySetDigest: digest(`capabilities-${session}`),
    p2pPolicyRevision: 1,
    killGeneration: 0,
    bootstrapDigest: digest(`bootstrap-${session}`),
    candidateTicketDigest: digest(`ticket-${session}`),
    connectionNonce: hex64(session),
    issuedAt: now,
    expiresAt: now + 15_000,
    ...overrides,
  };
  return Object.freeze({
    ...base,
    sessionScopeDigest: deriveSessionScopeDigest(base),
  });
}

function gateway(routeId = ROUTE_A): P2PSignalingPrincipal {
  return { connectionId: "conn-gateway", routeId, role: "gateway" };
}

function mobile(routeId = ROUTE_A): P2PSignalingPrincipal {
  return { connectionId: "conn-mobile", routeId, role: "mobile" };
}

function offerEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  description = offerDescription(),
): OfferSignalingEnvelope {
  const offerDigest = deriveOfferDigest(description);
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
    webrtcDescription: description,
  };
}

function candidateEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  seq: number,
  nonceFill: number,
  offerDigest: string,
  indexes: readonly number[],
): CandidateBatchSignalingEnvelope {
  const signalingBindingDigest = deriveSignalingBindingDigest(
    binding.sessionScopeDigest,
    offerDigest,
  );
  return {
    v: 1,
    type: "candidate-batch",
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest,
    candidates: indexes.map((candidateIndex) => {
      const candidate = {
        foundation: "cand",
        component: "rtp" as const,
        transport: "udp" as const,
        address: "192.0.2.10",
        port: 50_000 + candidateIndex,
        priority: 1,
        type: "host" as const,
      };
      return {
        v: 1 as const,
        p2pSessionId: binding.p2pSessionId,
        senderRole: "mobile" as const,
        sessionScopeDigest: binding.sessionScopeDigest,
        signalingBindingDigest,
        candidateIndex,
        candidate,
        candidateDigest: deriveCandidateEnvelopeDigest({
          v: 1,
          p2pSessionId: binding.p2pSessionId,
          senderRole: "mobile",
          sessionScopeDigest: binding.sessionScopeDigest,
          signalingBindingDigest,
          candidateIndex,
          candidate,
        }),
      };
    }),
  };
}

function closeEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  offerDigest: string,
  seq: number,
  nonceFill: number,
): CloseSignalingEnvelope {
  return {
    v: 1,
    type: "close",
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: deriveSignalingBindingDigest(
      binding.sessionScopeDigest,
      offerDigest,
    ),
    reason: "cancelled",
  };
}

function assertCode(fn: () => unknown, code: P2PSignalingError["code"]): void {
  assert.throws(fn, (error: unknown) => {
    assert.equal(error instanceof P2PSignalingError, true);
    assert.equal((error as P2PSignalingError).code, code);
    return true;
  });
}

function setup(options: {
  readonly now?: () => number;
  readonly limits?: Partial<P2PSignalingExchangeLimits>;
}) {
  const now = options.now ?? (() => 100_000);
  const routeId = ROUTE_A;
  const directory = new Directory();
  directory.allow(routeId);
  const exchange = new P2PSignalingExchange({
    now,
    authorizer: directory.authorizer(),
    ...(options.limits ? { limits: options.limits } : {}),
  });
  return { directory, exchange, routeId };
}

test("exchange enforces fixed ticket lease, expiry, retry backoff/limit, and reset", () => {
  let now = 200_000;
  const { exchange, routeId } = setup({ now: () => now });
  assertCode(
    () =>
      exchange.openSession(
        gateway(routeId),
        makeBinding(routeId, now, 6, { expiresAt: now + 15_001 }),
      ),
    "invalid_request",
  );
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    if (attempt > 1) now += 300_001;
    const binding = makeBinding(routeId, now, 10 + attempt);
    exchange.openSession(gateway(routeId), binding);
    now = binding.expiresAt;
    assertCode(
      () => exchange.query(gateway(routeId), { p2pSessionId: binding.p2pSessionId }),
      "session_expired",
    );
  }
  now += 1_000;
  assertCode(
    () => exchange.openSession(gateway(routeId), makeBinding(routeId, now, 30)),
    "retry_limit",
  );
  exchange.resetRetryBudget(GATEWAY_ID, DEVICE_ID);
  assert.equal(
    exchange.openSession(gateway(routeId), makeBinding(routeId, now, 31)).created,
    true,
  );

  const closeSetup = setup({ now: () => now });
  const closing = makeBinding(routeId, now, 32);
  closeSetup.exchange.openSession(gateway(routeId), closing);
  const offer = offerEnvelope(closing, now);
  closeSetup.exchange.submit(mobile(routeId), offer);
  closeSetup.exchange.submit(
    mobile(routeId),
    closeEnvelope(closing, now, offer.offerDigest, 2, 32),
  );
  assertCode(
    () => closeSetup.exchange.openSession(gateway(routeId), makeBinding(routeId, now, 33)),
    "retry_cooldown",
  );
});

test("exchange enforces envelope, byte, candidate, rate, and concurrency limits", () => {
  const now = 100_000;
  const { exchange, routeId } = setup({
    now: () => now,
    limits: {
      maxEnvelopeBytes: 1_500,
      maxCandidatesPerRole: 2,
      maxOperationsPerWindow: 20,
    },
  });
  const binding = makeBinding(routeId, now, 40);
  exchange.openSession(gateway(routeId), binding);
  assertCode(
    () =>
      exchange.submit(
        mobile(routeId),
        offerEnvelope(binding, now, offerDescription("x".repeat(1_500))),
      ),
    "payload_too_large",
  );
  const offer = offerEnvelope(binding, now);
  exchange.submit(mobile(routeId), offer);
  exchange.submit(
    mobile(routeId),
    candidateEnvelope(binding, now, 2, 13, offer.offerDigest, [0, 1]),
  );
  assertCode(
    () =>
      exchange.submit(
        mobile(routeId),
        candidateEnvelope(binding, now, 3, 14, offer.offerDigest, [2]),
      ),
    "limit_exceeded",
  );

  const byteLimited = setup({
    now: () => now,
    limits: { maxEnvelopeBytes: 4_096, maxSessionCiphertextBytes: 2_200 },
  });
  const byteBinding = makeBinding(routeId, now, 44);
  byteLimited.exchange.openSession(gateway(routeId), byteBinding);
  const byteOffer = offerEnvelope(byteBinding, now, offerDescription("y".repeat(600)));
  byteLimited.exchange.submit(mobile(routeId), byteOffer);
  assertCode(
    () =>
      byteLimited.exchange.submit(
        mobile(routeId),
        candidateEnvelope(byteBinding, now, 2, 15, byteOffer.offerDigest, [0, 1]),
      ),
    "limit_exceeded",
  );

  const rateLimited = setup({ now: () => now, limits: { maxOperationsPerWindow: 3 } });
  const rateBinding = makeBinding(routeId, now, 45);
  rateLimited.exchange.openSession(gateway(routeId), rateBinding);
  rateLimited.exchange.query(mobile(routeId), { p2pSessionId: rateBinding.p2pSessionId });
  rateLimited.exchange.query(mobile(routeId), { p2pSessionId: rateBinding.p2pSessionId });
  rateLimited.exchange.query(mobile(routeId), { p2pSessionId: rateBinding.p2pSessionId });
  assertCode(
    () => rateLimited.exchange.query(mobile(routeId), { p2pSessionId: rateBinding.p2pSessionId }),
    "rate_limited",
  );

  const concurrency = setup({
    now: () => now,
    limits: { maxConcurrentAttempts: 2, maxActiveSessions: 3 },
  });
  const gatewayB = "gateway.fixture-2";
  const deviceB = "device.fixture-2";
  const gatewayC = "gateway.fixture-3";
  const deviceC = "device.fixture-3";
  concurrency.directory.allow(ROUTE_A);
  concurrency.directory.allow(ROUTE_B, gatewayB, deviceB);
  concurrency.exchange.openSession(gateway(ROUTE_A), makeBinding(ROUTE_A, now, 41));
  const routeC = "route_c_abcdefghijklmnop";
  concurrency.directory.allow(routeC, gatewayC, deviceC);
  concurrency.exchange.openSession(
    gateway(ROUTE_B),
    makeBinding(ROUTE_B, now, 42, { gatewayId: gatewayB, deviceId: deviceB }),
  );
  assertCode(
    () =>
      concurrency.exchange.openSession(
        gateway(routeC),
        makeBinding(routeC, now, 43, { gatewayId: gatewayC, deviceId: deviceC }),
      ),
    "limit_exceeded",
  );
});
