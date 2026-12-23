import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PublicRelayControlPlane } from "../src/control/index.js";
import {
  P2PSignalingError,
  P2PSignalingExchange,
  createControlPlaneP2PSignalingAuthorizer,
  deriveAnswerDigest,
  deriveCandidateEnvelopeDigest,
  deriveCommitTokenDigest,
  deriveFinalBindingDigest,
  deriveOfferDigest,
  deriveSessionScopeDigest,
  deriveSignalingBindingDigest,
  parseP2PSignalingEnvelope,
  type AnswerDescription,
  type AnswerSignalingEnvelope,
  type CandidateBatchSignalingEnvelope,
  type CandidateEnvelope,
  type CloseSignalingEnvelope,
  type ConfirmSignalingEnvelope,
  type EndOfCandidatesSignalingEnvelope,
  type OfferSignalingEnvelope,
  type OfferDescription,
  type P2PSignalingAuditEvent,
  type P2PSignalingAuthorizationBinding,
  type P2PSignalingAuthorizer,
  type P2PSignalingEnvelope,
  type P2PSignalingExchangeLimits,
  type P2PSignalingPrincipal,
  type P2PSignalingSessionBinding,
  type P2PSignalingTicketProjection,
} from "../src/p2p/index.js";

const ROUTE_A = "route_a_abcdefghijklmnop";
const ROUTE_B = "route_b_abcdefghijklmnop";
const GATEWAY_ID = "gateway.fixture-1";
const DEVICE_ID = "device.fixture-1";
const DEVICE_B = "device.fixture-2";
const METADATA_KEY = Buffer.alloc(32, 0x91);
const FINGERPRINT = Array.from({ length: 32 }, () => "AA").join(":");
const DEFAULT_TICKET: P2PSignalingTicketProjection = {
  allowedIceProfiles: [{
    id: "p2p.ice-udp", transport: "udp", stunMode: "self-hosted",
    stunServiceId: "stun.fixture", turnEnabled: false, publicStunEnabled: false,
  }],
  candidatePolicy: {
    gatherHost: true, gatherSrflx: true, gatherRelay: false,
    trickle: true, maxCandidatesPerEnd: 32,
  },
  limits: {
    maxCandidatesPerEnd: 32, maxSignalingEnvelopes: 32, maxEnvelopeBytes: 64 * 1024,
    maxTotalCiphertextBytes: 256 * 1024, maxLogicalMessageBytes: 512 * 1024, maxFragments: 16,
  },
};

function digest(label: string): string {
  return createHash("sha256").update(label).digest("hex");
}

function hex64(fill: number): string {
  return Buffer.alloc(32, fill).toString("hex");
}

function uuid(n: number): string {
  const suffix = n.toString(16).padStart(12, "0");
  return `11111111-1111-4111-8111-${suffix}`;
}

function offerDescription(label = "offer"): OfferDescription {
  return {
    descriptionType: "offer", sdp: `v=0\r\no=${label}\r\n`,
    iceUfrag: "abcd", icePassword: "abcdefghijklmnop",
    dtlsRole: "actpass",
    dtlsFingerprints: [{ algorithm: "sha-256", value: FINGERPRINT }],
    candidatePolicy: {
      gatherHost: true, gatherSrflx: true, gatherRelay: false, trickle: true,
      maxCandidatesPerEnd: 32,
    },
  };
}

function answerDescription(label = "answer"): AnswerDescription {
  return {
    descriptionType: "answer", sdp: `v=0\r\no=${label}\r\n`,
    iceUfrag: "efgh", icePassword: "qrstuvwxyzabcdef",
    dtlsRole: "active",
    dtlsFingerprints: [{ algorithm: "sha-256", value: FINGERPRINT }],
    candidatePolicy: {
      gatherHost: true, gatherSrflx: true, gatherRelay: false, trickle: true,
      maxCandidatesPerEnd: 32,
    },
  };
}

class Directory {
  readonly bindings = new Map<string, P2PSignalingAuthorizationBinding>();
  readonly revoked = new Set<string>();
  readonly stale = new Set<string>();

  allow(routeId: string, binding: Partial<P2PSignalingAuthorizationBinding> = {}): void {
    this.bindings.set(
      routeId,
      Object.freeze({
        accountId: "acct_valid_123456789012",
        routeId,
        gatewayId: GATEWAY_ID,
        deviceId: DEVICE_ID,
        gatewayKeyEpoch: 1,
        deviceKeyEpoch: 1,
        grantRevision: 1,
        routeGeneration: 1,
        ...binding,
      }),
    );
  }

  authorizer(): P2PSignalingAuthorizer {
    return ({ principal }) => {
      if (this.revoked.has(principal.routeId)) {
        return { allowed: false, reason: "revoked" };
      }
      if (this.stale.has(principal.routeId)) {
        return { allowed: false, reason: "stale_binding" };
      }
      const binding = this.bindings.get(principal.routeId);
      if (!binding) return { allowed: false, reason: "not_found" };
      return { allowed: true, binding };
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
    ...(overrides.sessionScopeDigest === undefined
      ? {}
      : { sessionScopeDigest: overrides.sessionScopeDigest }),
  });
}

function gateway(routeId = ROUTE_A, connectionId = "conn-gateway"): P2PSignalingPrincipal {
  return { connectionId, routeId, role: "gateway" };
}

function mobile(routeId = ROUTE_A, connectionId = "conn-mobile"): P2PSignalingPrincipal {
  return { connectionId, routeId, role: "mobile" };
}

function offerEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  description = offerDescription(),
  overrides: Readonly<Record<string, unknown>> = {},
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
    ...overrides,
  } as OfferSignalingEnvelope;
}

function answerEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  offerDigest: string,
  description = answerDescription(),
  overrides: Readonly<Record<string, unknown>> = {},
): AnswerSignalingEnvelope {
  const answerDigest = deriveAnswerDigest(description);
  const transportProfileDigest = digest(`profile-${binding.p2pSessionId}`);
  return {
    v: 1,
    type: "answer",
    p2pSessionId: binding.p2pSessionId,
    senderRole: "gateway",
    seq: 1,
    nonce: hex64(2),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: deriveSignalingBindingDigest(
      binding.sessionScopeDigest,
      offerDigest,
    ),
    answerDigest,
    transportProfileDigest,
    p2pBindingDigest: deriveFinalBindingDigest(
      binding.sessionScopeDigest,
      offerDigest,
      answerDigest,
      transportProfileDigest,
    ),
    webrtcDescription: description,
    ...overrides,
  } as AnswerSignalingEnvelope;
}

function candidateItem(
  binding: P2PSignalingSessionBinding,
  senderRole: "gateway" | "mobile",
  offerDigest: string,
  finalDigest: string | null,
  candidateIndex: number,
): CandidateEnvelope {
  const signalingBindingDigest = deriveSignalingBindingDigest(
    binding.sessionScopeDigest,
    offerDigest,
  );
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
    v: 1,
    p2pSessionId: binding.p2pSessionId,
    senderRole,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest,
    ...(finalDigest === null ? {} : { p2pBindingDigest: finalDigest }),
    candidateIndex,
    candidate,
    candidateDigest: deriveCandidateEnvelopeDigest({
      v: 1,
      p2pSessionId: binding.p2pSessionId,
      senderRole,
      sessionScopeDigest: binding.sessionScopeDigest,
      signalingBindingDigest,
      ...(finalDigest === null ? {} : { p2pBindingDigest: finalDigest }),
      candidateIndex,
      candidate,
    }),
  };
}

function candidateEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  options: {
    readonly senderRole: "gateway" | "mobile";
    readonly seq: number;
    readonly nonceFill: number;
    readonly finalDigest: string | null;
    readonly offerDigest: string;
    readonly indexes: readonly number[];
  },
): CandidateBatchSignalingEnvelope {
  const signalingBindingDigest = deriveSignalingBindingDigest(
    binding.sessionScopeDigest,
    options.offerDigest,
  );
  return {
    v: 1,
    type: "candidate-batch",
    p2pSessionId: binding.p2pSessionId,
    senderRole: options.senderRole,
    seq: options.seq,
    nonce: hex64(options.nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest,
    ...(options.finalDigest === null ? {} : { p2pBindingDigest: options.finalDigest }),
    candidates: options.indexes.map((index) =>
      candidateItem(
        binding,
        options.senderRole,
        options.offerDigest,
        options.finalDigest,
        index,
      ),
    ),
  };
}

function endOfCandidatesEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  senderRole: "gateway" | "mobile",
  seq: number,
  nonceFill: number,
  offerDigest: string,
  finalDigest: string | null,
  candidateCount: number,
): EndOfCandidatesSignalingEnvelope {
  return {
    v: 1,
    type: "end-of-candidates",
    p2pSessionId: binding.p2pSessionId,
    senderRole,
    seq,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: deriveSignalingBindingDigest(
      binding.sessionScopeDigest,
      offerDigest,
    ),
    ...(finalDigest === null ? {} : { p2pBindingDigest: finalDigest }),
    candidateCount,
  };
}

function confirmEnvelope(
  binding: P2PSignalingSessionBinding,
  now: number,
  offerDigest: string,
  finalDigest: string,
  seq: number,
  nonceFill: number,
  senderRole: "gateway" | "mobile" = "mobile",
): ConfirmSignalingEnvelope {
  return {
    v: 1,
    type: "confirm",
    p2pSessionId: binding.p2pSessionId,
    senderRole,
    seq,
    nonce: hex64(nonceFill),
    sentAt: now,
    expiresAt: binding.expiresAt,
    sessionScopeDigest: binding.sessionScopeDigest,
    signalingBindingDigest: deriveSignalingBindingDigest(
      binding.sessionScopeDigest,
      offerDigest,
    ),
    p2pBindingDigest: finalDigest,
    connectionEpoch: 1,
    commitTokenDigest: deriveCommitTokenDigest({
      p2pSessionId: binding.p2pSessionId,
      connectionEpoch: 1,
      routeGeneration: binding.routeGeneration,
      p2pBindingDigest: finalDigest,
      writeFenceGeneration: 0,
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

function setup(
  options: {
    readonly now?: () => number;
    readonly limits?: Partial<P2PSignalingExchangeLimits>;
    readonly routeId?: string;
  } = {},
) {
  const now = options.now ?? (() => 100_000);
  const routeId = options.routeId ?? ROUTE_A;
  const directory = new Directory();
  directory.allow(routeId);
  const audit: P2PSignalingAuditEvent[] = [];
  const exchange = new P2PSignalingExchange({
    now,
    authorizer: directory.authorizer(),
    ...(options.limits ? { limits: options.limits } : {}),
    audit: (event) => audit.push(event),
  });
  return { directory, exchange, audit, now, routeId };
}

test("exchange completes role-bound offer/answer/candidates/confirm with safe audit", () => {
  const now = 100_000;
  const { exchange, audit, routeId } = setup({ now: () => now });
  const binding = makeBinding(routeId, now, 1);
  const opened = exchange.openSession(gateway(routeId), binding, DEFAULT_TICKET);
  assert.equal(opened.created, true);
  assert.equal(opened.session.state, "ticket_issued");

  const offer = offerEnvelope(binding, now, offerDescription("secret-offer"));
  const parsedOffer = parseP2PSignalingEnvelope(offer);
  const submitted = exchange.submit(mobile(routeId), offer);
  assert.equal(submitted.state, "offer_submitted");
  assert.equal(exchange.submit(mobile(routeId), offer).duplicate, true);
  const gatewayInbox = exchange.query(gateway(routeId), { p2pSessionId: binding.p2pSessionId });
  assert.equal(gatewayInbox.messages.length, 1);
  assert.deepEqual(gatewayInbox.messages[0]!.envelope, offer);
  exchange.confirmReceipt(gateway(routeId), {
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq: 1,
    nonce: offer.nonce,
    envelopeDigest: parsedOffer.envelopeDigest,
  });

  const answer = answerEnvelope(binding, now, offer.offerDigest!);
  exchange.submit(gateway(routeId), answer);
  const parsedAnswer = parseP2PSignalingEnvelope(answer);
  const mobileInbox = exchange.query(mobile(routeId), { p2pSessionId: binding.p2pSessionId });
  assert.equal(mobileInbox.sessionState, "answer_submitted");
  exchange.confirmReceipt(mobile(routeId), {
    p2pSessionId: binding.p2pSessionId,
    senderRole: "gateway",
    seq: 1,
    nonce: answer.nonce,
    envelopeDigest: parsedAnswer.envelopeDigest,
  });
  const finalDigest = answer.p2pBindingDigest!;

  const candidates = candidateEnvelope(binding, now, {
    senderRole: "mobile",
    seq: 2,
    nonceFill: 3,
    finalDigest,
    offerDigest: offer.offerDigest!,
    indexes: [0, 1],
  });
  exchange.submit(mobile(routeId), candidates);
  const pending = exchange.query(gateway(routeId), { p2pSessionId: binding.p2pSessionId });
  assert.equal(pending.messages.length, 1);
  exchange.confirmReceipt(gateway(routeId), {
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq: 2,
    nonce: candidates.nonce,
    envelopeDigest: parseP2PSignalingEnvelope(candidates).envelopeDigest,
  });
  exchange.submit(
    mobile(routeId),
    endOfCandidatesEnvelope(
      binding,
      now,
      "mobile",
      3,
      4,
      offer.offerDigest!,
      finalDigest,
      2,
    ),
  );
  const confirmation = confirmEnvelope(
    binding,
    now,
    offer.offerDigest!,
    finalDigest,
    4,
    5,
  );
  assert.equal(
    exchange.submit(mobile(routeId), confirmation, { writeFenceGeneration: 0 }).state,
    "confirmed",
  );
  const tail = exchange.query(gateway(routeId), { p2pSessionId: binding.p2pSessionId });
  assert.equal(tail.messages.length, 2);
  assert.equal(tail.messages[0]!.envelope.type, "end-of-candidates");
  assert.equal(tail.messages[1]!.envelope.type, "confirm");

  const serialized = JSON.stringify(audit);
  for (const forbidden of [
    "secret-offer",
    "abcdefghijklmnop",
    "192.0.2.10",
    binding.p2pSessionId,
    binding.routeId,
    binding.deviceId,
    binding.sessionScopeDigest,
  ]) {
    assert.equal(serialized.includes(forbidden), false);
  }
  assert.equal(audit.every((event) => Object.keys(event).length === 7), true);
  assert.equal(exchange.stats().activeAttempts, 0);
});

test("exchange rejects role swaps, tampering, replay, and out-of-order confirmations", () => {
  const now = 100_000;
  const { exchange, routeId } = setup({ now: () => now });
  const binding = makeBinding(routeId, now, 2);
  exchange.openSession(gateway(routeId), binding, DEFAULT_TICKET);
  assertCode(
    () => exchange.openSession(mobile(routeId), binding, DEFAULT_TICKET),
    "forbidden",
  );

  const tamperedDescription = {
    ...offerDescription(),
    sdp: "v=0\r\ntampered\r\n",
  };
  assertCode(
    () =>
      exchange.submit(
        mobile(routeId),
        offerEnvelope(binding, now, tamperedDescription, {
          offerDigest: digest("wrong-offer"),
        }),
      ),
    "digest_mismatch",
  );
  const offer = offerEnvelope(binding, now);
  assertCode(
    () => exchange.submit(gateway(routeId), { ...offer, senderRole: "gateway" }),
    "role_swap",
  );
  exchange.submit(mobile(routeId), offer);
  assertCode(
    () =>
      exchange.submit(mobile(routeId), {
        ...offer,
        webrtcDescription: { ...offerDescription(), sdp: "v=0\r\nchanged\r\n" },
      }),
    "digest_mismatch",
  );
  const changedNonce = candidateEnvelope(binding, now, {
    senderRole: "mobile",
    seq: 2,
    nonceFill: 7,
    finalDigest: null,
    offerDigest: offer.offerDigest!,
    indexes: [0],
  });
  assertCode(
    () => exchange.submit(mobile(routeId), { ...changedNonce, nonce: offer.nonce }),
    "replay",
  );
  assertCode(
    () =>
      exchange.submit(
        mobile(routeId),
        endOfCandidatesEnvelope(
          binding,
          now,
          "mobile",
          3,
          9,
          offer.offerDigest!,
          null,
          0,
        ),
      ),
    "out_of_order",
  );
  assertCode(
    () => exchange.submit(mobile(routeId), answerEnvelope(binding, now, offer.offerDigest!)),
    "role_swap",
  );

  const answer = answerEnvelope(binding, now, offer.offerDigest!);
  exchange.submit(gateway(routeId), answer);
  const candidates = candidateEnvelope(binding, now, {
    senderRole: "mobile",
    seq: 2,
    nonceFill: 10,
    finalDigest: answer.p2pBindingDigest!,
    offerDigest: offer.offerDigest!,
    indexes: [0],
  });
  exchange.submit(mobile(routeId), candidates);
  const offerDigest = parseP2PSignalingEnvelope(offer).envelopeDigest;
  assertCode(
    () =>
      exchange.confirmReceipt(gateway(routeId), {
        p2pSessionId: binding.p2pSessionId,
        senderRole: "mobile",
        seq: 2,
        nonce: candidates.nonce,
        envelopeDigest: parseP2PSignalingEnvelope(candidates).envelopeDigest,
      }),
    "confirmation_out_of_order",
  );
  assertCode(
    () =>
      exchange.confirmReceipt(gateway(routeId), {
        p2pSessionId: binding.p2pSessionId,
        senderRole: "mobile",
        seq: 1,
        nonce: offer.nonce,
        envelopeDigest: digest("wrong"),
      }),
    "tamper",
  );
  exchange.confirmReceipt(gateway(routeId), {
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq: 1,
    nonce: offer.nonce,
    envelopeDigest: offerDigest,
  });
  assertCode(
    () =>
      exchange.confirmReceipt(gateway(routeId), {
        p2pSessionId: binding.p2pSessionId,
        senderRole: "mobile",
        seq: 1,
        nonce: offer.nonce,
        envelopeDigest: offerDigest,
      }),
    "duplicate_confirmation",
  );
  assertCode(
    () =>
      exchange.confirmReceipt(mobile(routeId), {
        p2pSessionId: binding.p2pSessionId,
        senderRole: "mobile",
        seq: 2,
        nonce: candidates.nonce,
        envelopeDigest: parseP2PSignalingEnvelope(candidates).envelopeDigest,
      }),
    "role_swap",
  );

  const tamperedBatch = candidateEnvelope(binding, now, {
    senderRole: "mobile",
    seq: 3,
    nonceFill: 11,
    finalDigest: answer.p2pBindingDigest!,
    offerDigest: offer.offerDigest!,
    indexes: [1],
  });
  exchange.confirmReceipt(gateway(routeId), {
    p2pSessionId: binding.p2pSessionId,
    senderRole: "mobile",
    seq: 2,
    nonce: candidates.nonce,
    envelopeDigest: parseP2PSignalingEnvelope(candidates).envelopeDigest,
  });
  assert.equal(tamperedBatch.type, "candidate-batch");
  const tamperedCandidate = {
    ...tamperedBatch,
    candidates: tamperedBatch.candidates.map((candidate) => ({
      ...candidate,
      candidate: { ...candidate.candidate, port: 9 },
    })),
  };
  assertCode(
    () => exchange.submit(mobile(routeId), tamperedCandidate),
    "digest_mismatch",
  );

  const routeB = setup({ now: () => now, routeId: ROUTE_B });
  assertCode(
    () => routeB.exchange.query(mobile(ROUTE_B), { p2pSessionId: binding.p2pSessionId }),
    "not_found",
  );
});

test("exchange rejects cross-device access, stale binding, and live revocation", () => {
  const now = 100_000;
  const { directory, exchange, routeId } = setup({ now: () => now });
  const binding = makeBinding(routeId, now, 3);
  exchange.openSession(gateway(routeId), binding, DEFAULT_TICKET);
  exchange.submit(mobile(routeId), offerEnvelope(binding, now));
  directory.bindings.set(routeId, {
    ...directory.bindings.get(routeId)!,
    deviceId: DEVICE_B,
  });
  assertCode(
    () => exchange.query(mobile(routeId), { p2pSessionId: binding.p2pSessionId }),
    "stale_binding",
  );

  directory.allow(routeId, { grantRevision: 2, routeGeneration: 2 });
  const second = makeBinding(routeId, now, 4, {
    grantRevision: 2,
    routeGeneration: 2,
  });
  exchange.openSession(gateway(routeId), second, DEFAULT_TICKET);
  directory.bindings.set(routeId, {
    ...directory.bindings.get(routeId)!,
    grantRevision: 3,
  });
  assertCode(
    () => exchange.query(gateway(routeId), { p2pSessionId: second.p2pSessionId }),
    "stale_binding",
  );

  directory.allow(routeId, { grantRevision: 4, routeGeneration: 4 });
  const third = makeBinding(routeId, now, 5, {
    grantRevision: 4,
    routeGeneration: 4,
  });
  exchange.openSession(gateway(routeId), third, DEFAULT_TICKET);
  directory.revoked.add(routeId);
  assertCode(
    () => exchange.query(mobile(routeId), { p2pSessionId: third.p2pSessionId }),
    "revoked",
  );
});

test("control-plane adapter verifies active pairing, key epoch, route, and revocation", () => {
  const now = 100_000;
  const plane = new PublicRelayControlPlane({
    now: () => now,
    metadataHmacKey: METADATA_KEY,
  });
  const created = plane.createAccount({ displayName: "p2p-account" });
  const gatewayDevice = plane.registerDevice(created.account.accountId, {
    kind: "gateway",
    displayName: "p2p-gateway",
  });
  const mobileDevice = plane.registerDevice(created.account.accountId, {
    kind: "mobile",
    displayName: "p2p-mobile",
  });
  const route = plane.registerRoute(created.account.accountId, {
    gatewayDeviceId: gatewayDevice.deviceId,
    mobileDeviceId: mobileDevice.deviceId,
  });
  assert.equal(plane.authorizeP2PSignaling(route.routeId, "gateway").allowed, true);

  const authorizer = createControlPlaneP2PSignalingAuthorizer(
    plane,
    () => ({ grantRevision: 2, routeGeneration: 7 }),
  );
  const exchange = new P2PSignalingExchange({ now: () => now, authorizer });
  const binding = makeBinding(ROUTE_A, now, 50, {
    routeId: route.routeId,
    gatewayId: gatewayDevice.deviceId,
    deviceId: mobileDevice.deviceId,
    gatewayKeyEpoch: gatewayDevice.keyEpoch,
    deviceKeyEpoch: mobileDevice.keyEpoch,
    grantRevision: 2,
    routeGeneration: 7,
  });
  exchange.openSession(gateway(route.routeId), binding, DEFAULT_TICKET);
  plane.revokeDevice(created.account.accountId, mobileDevice.deviceId);
  assertCode(
    () => exchange.query(mobile(route.routeId), { p2pSessionId: binding.p2pSessionId }),
    "revoked",
  );
});
