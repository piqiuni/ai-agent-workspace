import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  P2P_WIRE_VERSION,
  deriveCommitTokenDigest,
  parseSignalingEnvelope,
  planFragments,
} from "@sovrel/p2p-transport";

import { gatewayP2pSha256, sha256Hex } from "../src/mobile/p2p/binding.js";
import type {
  GatewayP2pAttemptHandle,
  GatewayP2pError,
  GatewayP2pProtocolConnection,
  GatewayP2pWriteSnapshot,
} from "../src/mobile/p2p/index.js";
import { toCandidateLine } from "../src/mobile/p2p/sdp.js";
import { createGatewayP2pGlobalWriteGate } from "../src/mobile/p2p/writeGate.js";
import {
  createP2pHarness,
  mobileRequest,
  sendMobileLogicalMessage,
} from "./p2p-harness.js";
import {
  ISSUED_AT,
  ManualDataChannel,
  ManualPeerConnection,
  deferred,
  hostCandidate,
  makeAuthority,
  makeCandidateBatchForMobile,
  makeEndOfCandidatesForMobile,
  makeOffer,
  makeSdp,
  makeTicketFixture,
  waitFor,
  type TicketFixture,
} from "./p2p-test-helpers.js";

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code)
    : undefined;
}

function makeConfirm(
  fixture: TicketFixture,
  handle: GatewayP2pAttemptHandle,
  options: { readonly seq?: number; readonly writeFenceGeneration?: number } = {},
) {
  const finalMaterial = handle.getBindingMaterial();
  const writeFenceGeneration = options.writeFenceGeneration ?? 1;
  const commitTokenDigest = deriveCommitTokenDigest(
    {
      p2pSessionId: fixture.ticket.p2pSessionId,
      connectionEpoch: 1,
      routeGeneration: fixture.ticket.routeGeneration,
      p2pBindingDigest: finalMaterial.p2pBindingDigest,
      writeFenceGeneration,
    },
    gatewayP2pSha256,
  );
  return parseSignalingEnvelope({
    v: P2P_WIRE_VERSION,
    type: "confirm",
    p2pSessionId: fixture.ticket.p2pSessionId,
    senderRole: "mobile",
    seq: options.seq ?? 2,
    nonce: Buffer.alloc(32, 0x2a).toString("hex"),
    sentAt: fixture.issuedAt,
    expiresAt: fixture.expiresAt,
    sessionScopeDigest: finalMaterial.sessionScopeDigest,
    signalingBindingDigest: finalMaterial.signalingBindingDigest,
    p2pBindingDigest: finalMaterial.p2pBindingDigest,
    connectionEpoch: 1,
    commitTokenDigest,
  });
}

test("adapter.close fences late openAttempt work after verify and authorization awaits", async () => {
  const verifyStarted = deferred<void>();
  const verifyHold = deferred<void>();
  const verifyHarness = createP2pHarness({
    verifyTicketHook: async (_ticket, _bytes, next) => {
      verifyStarted.resolve();
      await verifyHold.promise;
      return next();
    },
  });
  const pendingVerify = verifyHarness.adapter.openAttempt({
    projection: verifyHarness.projection(),
  });
  await verifyStarted.promise;
  const closingVerify = verifyHarness.adapter.close();
  verifyHold.resolve();
  await closingVerify;
  await assert.rejects(pendingVerify, (error) => codeOf(error) === "p2p_closed");
  assert.equal(verifyHarness.adapter.stats().attempts, 0);
  assert.equal(verifyHarness.runtime.peers.length, 0);

  const authStarted = deferred<void>();
  const authHold = deferred<void>();
  const authHarness = createP2pHarness({
    authorizeHook: async (input, next) => {
      if (input.stage === "ticket") {
        authStarted.resolve();
        await authHold.promise;
      }
      return next();
    },
  });
  const pendingAuth = authHarness.adapter.openAttempt({
    projection: authHarness.projection(),
  });
  await authStarted.promise;
  const closingAuth = authHarness.adapter.close();
  authHold.resolve();
  await closingAuth;
  await assert.rejects(pendingAuth, (error) => codeOf(error) === "p2p_closed");
  assert.equal(authHarness.adapter.stats().attempts, 0);
  assert.equal(authHarness.runtime.cleanupCalls, 0);
});

test("revocation during acceptOffer authorization never creates a PeerConnection", async () => {
  const started = deferred<void>();
  const hold = deferred<void>();
  let gate = false;
  const harness = createP2pHarness({
    authorizeHook: async (input, next) => {
      if (gate && input.stage === "pre-answer") {
        started.resolve();
        await hold.promise;
      }
      return next();
    },
  });
  const handle = await harness.adapter.openAttempt({
    projection: harness.projection(),
  });
  const offer = makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now });
  gate = true;
  const pending = handle.acceptOffer(offer.envelope);
  await started.promise;
  await harness.adapter.revokeDevice(harness.fixture().ticket.deviceId);
  hold.resolve();
  await assert.rejects(pending, (error) => codeOf(error) === "p2p_closed");
  assert.equal(harness.runtime.peers.length, 0);
  await waitFor(
    () => handle.getSnapshot().cleanupState === "complete",
    "closed attempt cleanup",
  );
  await harness.adapter.close();
});

test("revocation while awaiting the Answer closes the allocated PeerConnection", async () => {
  const harness = createP2pHarness();
  harness.runtime.peerFactory = (config) => {
    const peer = new ManualPeerConnection(config, harness.runtime.answerSdp);
    peer.pauseAnswer = true;
    return peer;
  };
  const handle = await harness.adapter.openAttempt({
    projection: harness.projection(),
  });
  const offer = makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now });
  const pending = handle.acceptOffer(offer.envelope);
  await waitFor(
    () => harness.runtime.peers[0]?.localDescriptionTypes.length === 1,
    "paused answer creation",
  );
  const peer = harness.runtime.peers[0]!;
  await harness.adapter.revokeDevice(harness.fixture().ticket.deviceId);
  peer.emitPendingAnswer();
  await assert.rejects(
    pending,
    (error) =>
      codeOf(error) === "p2p_identity_revoked" || codeOf(error) === "p2p_closed",
  );
  assert.equal(peer.closeCalls, 1);
  assert.equal(harness.runtime.cleanupCalls, 0);
  assert.equal(handle.getSnapshot().cleanupState, "complete");
  await harness.adapter.close();
});

test("revocation during candidate authorization prevents addRemoteCandidate", async () => {
  const started = deferred<void>();
  const hold = deferred<void>();
  let gate = false;
  const harness = createP2pHarness({
    authorizeHook: async (input, next) => {
      if (gate && input.stage === "final") {
        started.resolve();
        await hold.promise;
      }
      return next();
    },
  });
  const handle = await harness.adapter.openAttempt({
    projection: harness.projection(),
  });
  const offer = makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now });
  await handle.acceptOffer(offer.envelope);
  const peer = harness.runtime.peers[0]!;
  const batch = makeCandidateBatchForMobile({
    fixture: harness.fixture(),
    material: handle.getBindingMaterial(),
    seq: 2,
    nonceByte: 0x51,
    sentAt: harness.clock.now,
    candidates: [{ index: 0, candidate: hostCandidate() }],
  });
  gate = true;
  const pending = handle.acceptCandidateBatch(batch);
  await started.promise;
  await harness.adapter.revokeDevice(harness.fixture().ticket.deviceId);
  hold.resolve();
  await assert.rejects(pending, (error) => codeOf(error) === "p2p_closed");
  assert.equal(peer.remoteCandidates.length, 0);
  assert.equal(peer.closeCalls, 1);
  await harness.adapter.close();
});

test("revocation during write-safety inspection fences confirm", async () => {
  const started = deferred<void>();
  const hold = deferred<GatewayP2pWriteSnapshot>();
  const writeGate = {
    inspect: async () => {
      started.resolve();
      return hold.promise;
    },
    inspectSync: () => ({ inFlightWrites: 0, outcomeUnknownWrites: 0 }),
  };
  const harness = createP2pHarness({ writeGate });
  const opened = await harness.authenticate();
  const confirm = makeConfirm(harness.fixture(), opened.handle);
  const pending = opened.handle.acceptConfirm(confirm, { writeFenceGeneration: 1 });
  await started.promise;
  await harness.adapter.revokeDevice(harness.fixture().ticket.deviceId);
  hold.resolve({ inFlightWrites: 0, outcomeUnknownWrites: 0 });
  await assert.rejects(pending, (error) => codeOf(error) === "p2p_closed");
  assert.equal(opened.handle.getSnapshot().confirmed, false);
  assert.equal(opened.protocol.invalidateCalls, 1);
  await harness.adapter.close();
});

test("concurrent acceptOffer and repeated Offer share one Answer and one PeerConnection", async () => {
  const harness = createP2pHarness();
  const handle = await harness.adapter.openAttempt({
    projection: harness.projection(),
  });
  const offer = makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now });
  const [first, second] = await Promise.all([
    handle.acceptOffer(offer.envelope),
    handle.acceptOffer(offer.envelope),
  ]);
  assert.equal(first.p2pBindingDigest, second.p2pBindingDigest);
  assert.equal(harness.runtime.peers.length, 1);
  const replayed = await handle.acceptOffer(offer.envelope);
  assert.equal(replayed.p2pBindingDigest, first.p2pBindingDigest);
  assert.equal(harness.runtime.peers.length, 1);
  await harness.adapter.close();
});

test("Offer replay with changed nonce is rejected and concurrent opens consume one ticket", async () => {
  const replayHarness = createP2pHarness();
  const replayHandle = await replayHarness.adapter.openAttempt({
    projection: replayHarness.projection(),
  });
  const offer = makeOffer({
    fixture: replayHarness.fixture(),
    sentAt: replayHarness.clock.now,
  });
  await replayHandle.acceptOffer(offer.envelope);
  const changed = parseSignalingEnvelope({
    ...offer.envelope,
    nonce: Buffer.alloc(32, 0x45).toString("hex"),
  });
  await assert.rejects(
    () => replayHandle.acceptOffer(changed),
    (error) => codeOf(error) === "p2p_binding_mismatch",
  );
  await replayHarness.adapter.close();

  const harness = createP2pHarness();
  const projection = harness.projection();
  const results = await Promise.allSettled([
    harness.adapter.openAttempt({ projection }),
    harness.adapter.openAttempt({ projection }),
  ]);
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(codeOf(rejected[0]!.reason), "p2p_ticket_consumed");
  const active = fulfilled[0]!.value;
  await active.cancel("cancelled");
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection }),
    (error) => codeOf(error) === "p2p_ticket_consumed",
  );
  harness.clock.now = harness.fixture().expiresAt;
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection }),
    (error) => codeOf(error) === "p2p_ticket_expired",
  );
  await harness.adapter.close();
});

test("concurrent confirm executes one write fence and repeated confirm returns the cached result", async () => {
  let inspectCalls = 0;
  let inspectSyncCalls = 0;
  const writeGate = {
    inspect: async () => {
      inspectCalls += 1;
      return { inFlightWrites: 0, outcomeUnknownWrites: 0 };
    },
    inspectSync: () => {
      inspectSyncCalls += 1;
      return { inFlightWrites: 0, outcomeUnknownWrites: 0 };
    },
  };
  const harness = createP2pHarness({ writeGate });
  const opened = await harness.authenticate();
  const confirm = makeConfirm(harness.fixture(), opened.handle);
  const [first, second] = await Promise.all([
    opened.handle.acceptConfirm(confirm, { writeFenceGeneration: 1 }),
    opened.handle.acceptConfirm(confirm, { writeFenceGeneration: 1 }),
  ]);
  assert.deepEqual(first, second);
  assert.equal(opened.handle.getSnapshot().confirmed, true);
  assert.equal(inspectCalls, 1);
  assert.equal(inspectSyncCalls, 1);
  const replayed = await opened.handle.acceptConfirm(confirm, { writeFenceGeneration: 1 });
  assert.deepEqual(replayed, first);
  assert.equal(inspectCalls, 1);
  await harness.adapter.close();
});

test("candidate replay is idempotent while nonce reuse and sequence gaps fail closed", async () => {
  const harness = createP2pHarness();
  const handle = await harness.adapter.openAttempt({
    projection: harness.projection(),
  });
  const offer = makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now });
  await handle.acceptOffer(offer.envelope);
  const peer = harness.runtime.peers[0]!;
  const batch = makeCandidateBatchForMobile({
    fixture: harness.fixture(),
    material: handle.getBindingMaterial(),
    seq: 2,
    nonceByte: 0x51,
    sentAt: harness.clock.now,
    candidates: [
      { index: 0, candidate: hostCandidate(44_444) },
      { index: 1, candidate: hostCandidate(44_445) },
    ],
  });
  await handle.acceptCandidateBatch(batch);
  await handle.acceptCandidateBatch(batch);
  assert.equal(peer.remoteCandidates.length, 2);
  await harness.adapter.close();

  const diffHarness = createP2pHarness();
  const diffHandle = await diffHarness.adapter.openAttempt({
    projection: diffHarness.projection(),
  });
  await diffHandle.acceptOffer(
    makeOffer({ fixture: diffHarness.fixture(), sentAt: diffHarness.clock.now }).envelope,
  );
  await diffHandle.acceptCandidateBatch(
    makeCandidateBatchForMobile({
      fixture: diffHarness.fixture(),
      material: diffHandle.getBindingMaterial(),
      seq: 2,
      nonceByte: 0x51,
      sentAt: diffHarness.clock.now,
      candidates: [{ index: 0, candidate: hostCandidate() }],
    }),
  );
  await assert.rejects(
    () =>
      diffHandle.acceptCandidateBatch(
        makeCandidateBatchForMobile({
          fixture: diffHarness.fixture(),
          material: diffHandle.getBindingMaterial(),
          seq: 2,
          nonceByte: 0x52,
          sentAt: diffHarness.clock.now,
          candidates: [{ index: 1, candidate: hostCandidate(44_446) }],
        }),
      ),
    (error) => codeOf(error) === "p2p_binding_mismatch",
  );
  await diffHarness.adapter.close();

  const nonceHarness = createP2pHarness();
  const nonceHandle = await nonceHarness.adapter.openAttempt({
    projection: nonceHarness.projection(),
  });
  await nonceHandle.acceptOffer(
    makeOffer({ fixture: nonceHarness.fixture(), sentAt: nonceHarness.clock.now }).envelope,
  );
  await nonceHandle.acceptCandidateBatch(
    makeCandidateBatchForMobile({
      fixture: nonceHarness.fixture(),
      material: nonceHandle.getBindingMaterial(),
      seq: 2,
      nonceByte: 0x51,
      sentAt: nonceHarness.clock.now,
      candidates: [{ index: 0, candidate: hostCandidate() }],
    }),
  );
  await assert.rejects(
    () =>
      nonceHandle.acceptEndOfCandidates(
        makeEndOfCandidatesForMobile({
          fixture: nonceHarness.fixture(),
          material: nonceHandle.getBindingMaterial(),
          seq: 3,
          nonceByte: 0x51,
          sentAt: nonceHarness.clock.now,
          candidateCount: 1,
        }),
      ),
    (error) => codeOf(error) === "p2p_binding_mismatch",
  );
  await nonceHarness.adapter.close();
});

test("outbound Answer and candidate nonces share the two-way replay set", async () => {
  const answerHarness = createP2pHarness({
    randomBytes: () => Uint8Array.from(Buffer.alloc(32, 0x44)),
  });
  const answerHandle = await answerHarness.adapter.openAttempt({
    projection: answerHarness.projection(),
  });
  const offer = makeOffer({
    fixture: answerHarness.fixture(),
    sentAt: answerHarness.clock.now,
  });
  await assert.rejects(
    () => answerHandle.acceptOffer(offer.envelope),
    (error) => codeOf(error) === "p2p_binding_mismatch",
  );
  await waitFor(
    () => answerHandle.getSnapshot().cleanupState === "complete",
    "Answer nonce replay rejection",
  );
  await answerHarness.adapter.close();

  let randomCall = 0;
  const candidateHarness = createP2pHarness({
    randomBytes: (size) => {
      randomCall += 1;
      return Uint8Array.from(Buffer.alloc(size, randomCall === 1 ? 0x55 : 0x44));
    },
  });
  const errors: GatewayP2pError[] = [];
  const candidateHandle = await candidateHarness.adapter.openAttempt({
    projection: candidateHarness.projection(),
    callbacks: { onError: (error) => errors.push(error) },
  });
  await candidateHandle.acceptOffer(
    makeOffer({
      fixture: candidateHarness.fixture(),
      sentAt: candidateHarness.clock.now,
    }).envelope,
  );
  candidateHarness.runtime.peers[0]!.emitCandidate(toCandidateLine(hostCandidate()));
  await waitFor(
    () => candidateHandle.getSnapshot().cleanupState === "complete",
    "candidate nonce replay rejection",
  );
  assert.equal(errors[0]?.code, "p2p_binding_mismatch");
  assert.equal(
    candidateHandle.drainLocalSignaling().some((envelope) => envelope.type === "candidate-batch"),
    false,
  );
  await candidateHarness.adapter.close();

  const inboundHarness = createP2pHarness({
    randomBytes: () => Uint8Array.from(Buffer.alloc(32, 0x55)),
  });
  const inboundHandle = await inboundHarness.adapter.openAttempt({
    projection: inboundHarness.projection(),
  });
  await inboundHandle.acceptOffer(
    makeOffer({
      fixture: inboundHarness.fixture(),
      sentAt: inboundHarness.clock.now,
    }).envelope,
  );
  await assert.rejects(
    () =>
      inboundHandle.acceptCandidateBatch(
        makeCandidateBatchForMobile({
          fixture: inboundHarness.fixture(),
          material: inboundHandle.getBindingMaterial(),
          seq: 2,
          nonceByte: 0x55,
          sentAt: inboundHarness.clock.now,
          candidates: [{ index: 0, candidate: hostCandidate() }],
        }),
      ),
    (error) => codeOf(error) === "p2p_binding_mismatch",
  );
  await inboundHarness.adapter.close();
});

test("lease is required, bounded and renewal cancels and reschedules expiry", async () => {
  const missingLease = createP2pHarness();
  missingLease.setAuthority(
    0,
    makeAuthority(missingLease.fixture(), { lease: undefined as never }),
  );
  await assert.rejects(
    () =>
      missingLease.adapter.openAttempt({
        projection: missingLease.projection(),
      }),
    (error) => codeOf(error) === "p2p_authorization_changed",
  );
  await missingLease.adapter.close();

  for (const lease of [
    {
      sessionStartedAt: ISSUED_AT,
      issuedAt: ISSUED_AT,
      expiresAt: ISSUED_AT + 60_001,
      absoluteExpiresAt: ISSUED_AT + 8 * 60 * 60 * 1_000,
    },
    {
      sessionStartedAt: ISSUED_AT,
      issuedAt: ISSUED_AT,
      expiresAt: ISSUED_AT + 60_000,
      absoluteExpiresAt: ISSUED_AT + 8 * 60 * 60 * 1_000 + 1,
    },
    {
      sessionStartedAt: ISSUED_AT,
      issuedAt: ISSUED_AT + 1,
      expiresAt: ISSUED_AT + 60_000,
      absoluteExpiresAt: ISSUED_AT + 8 * 60 * 60 * 1_000,
    },
    {
      sessionStartedAt: ISSUED_AT + 1,
      issuedAt: ISSUED_AT + 1,
      expiresAt: ISSUED_AT + 60_001,
      absoluteExpiresAt: ISSUED_AT + 8 * 60 * 60 * 1_000 + 1,
    },
  ]) {
    const harness = createP2pHarness();
    harness.setAuthority(0, makeAuthority(harness.fixture(), { lease }));
    await assert.rejects(
      () => harness.adapter.openAttempt({ projection: harness.projection() }),
      (error) => codeOf(error) === "p2p_authorization_changed",
    );
    await harness.adapter.close();
  }

  const renewalHarness = createP2pHarness();
  const initialLease = {
    sessionStartedAt: ISSUED_AT,
    issuedAt: ISSUED_AT,
    expiresAt: ISSUED_AT + 5_000,
    absoluteExpiresAt: ISSUED_AT + 8 * 60 * 60 * 1_000,
  };
  renewalHarness.setAuthority(
    0,
    makeAuthority(renewalHarness.fixture(), { lease: initialLease }),
  );
  const errors: GatewayP2pError[] = [];
  const opened = await renewalHarness.authenticate(0, {
    onError: (error) => errors.push(error),
  });
  renewalHarness.clock.now = ISSUED_AT + 2_000;
  renewalHarness.setAuthority(
    0,
    makeAuthority(renewalHarness.fixture(), {
      lease: {
        ...initialLease,
        issuedAt: ISSUED_AT + 2_000,
        expiresAt: ISSUED_AT + 8_000,
      },
    }),
  );
  await opened.handle.renewAuthorization();
  renewalHarness.timers.advance(5_000);
  assert.equal(renewalHarness.adapter.stats().activeSessions, 1);
  renewalHarness.timers.advance(1_000);
  await waitFor(
    () => renewalHarness.adapter.stats().activeSessions === 0,
    "renewed lease expiry",
  );
  assert.equal(errors[0]?.code, "p2p_authorization_changed");
  await renewalHarness.adapter.close();
});

test("Offer-embedded candidates count against the signed per-end quota", async () => {
  const limits = {
    maxCandidatesPerEnd: 1,
    maxSignalingEnvelopes: 32,
    maxEnvelopeBytes: 64 * 1024,
    maxTotalCiphertextBytes: 256 * 1024,
    maxLogicalMessageBytes: 512 * 1024,
    maxFragments: 16,
  };
  const candidatePolicy = {
    gatherHost: true,
    gatherSrflx: false,
    gatherRelay: false as const,
    trickle: true as const,
    maxCandidatesPerEnd: 1,
  };
  const fixture = makeTicketFixture({ limits, candidatePolicy });
  const baseOfferSdp = makeSdp({
    type: "offer",
    iceUfrag: "offerUfrag",
    icePassword: "offerPassword123456",
    fingerprint: "AB:".repeat(31) + "AB",
  });
  const candidateLine = (port: number) =>
    `a=candidate:${port} 1 UDP 2000000000 192.0.2.10 ${port} typ host\r\n`;
  const twoCandidateHarness = createP2pHarness({ fixtures: [fixture] });
  const twoCandidateHandle = await twoCandidateHarness.adapter.openAttempt({
    projection: twoCandidateHarness.projection(),
  });
  await assert.rejects(
    () =>
      twoCandidateHandle.acceptOffer(
        makeOffer({
          fixture,
          sentAt: twoCandidateHarness.clock.now,
          sdp: baseOfferSdp + candidateLine(44_444) + candidateLine(44_445),
        }).envelope,
      ),
    (error) => codeOf(error) === "p2p_limit_exceeded",
  );
  assert.equal(twoCandidateHarness.runtime.peers.length, 0);
  await twoCandidateHarness.adapter.close();

  const oneCandidateHarness = createP2pHarness({ fixtures: [fixture] });
  const oneCandidateHandle = await oneCandidateHarness.adapter.openAttempt({
    projection: oneCandidateHarness.projection(),
  });
  const oneOffer = makeOffer({
    fixture,
    sentAt: oneCandidateHarness.clock.now,
    sdp: baseOfferSdp + candidateLine(44_444),
  });
  await oneCandidateHandle.acceptOffer(oneOffer.envelope);
  assert.equal(oneCandidateHandle.getSnapshot().remoteCandidateCount, 1);
  await assert.rejects(
    () =>
      oneCandidateHandle.acceptCandidateBatch(
        makeCandidateBatchForMobile({
          fixture,
          material: oneCandidateHandle.getBindingMaterial(),
          seq: 2,
          nonceByte: 0x51,
          sentAt: oneCandidateHarness.clock.now,
          candidates: [{ index: 0, candidate: hostCandidate(44_445) }],
        }),
      ),
    (error) => codeOf(error) === "p2p_limit_exceeded",
  );
  await oneCandidateHarness.adapter.close();
});

test("unverified reliable/ordered DataChannel fails closed", async () => {
  const harness = createP2pHarness();
  const errors: GatewayP2pError[] = [];
  const handle = await harness.adapter.openAttempt({
    projection: harness.projection(),
    callbacks: { onError: (error) => errors.push(error) },
  });
  await handle.acceptOffer(
    makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now }).envelope,
  );
  const peer = harness.runtime.peers[0]!;
  const channel = new ManualDataChannel({ reliability: null });
  peer.emitDataChannel(channel);
  await waitFor(
    () => handle.getSnapshot().cleanupState === "complete",
    "unverified reliability cleanup",
  );
  assert.equal(errors[0]?.code, "p2p_datachannel_rejected");
  assert.equal(channel.closeCalls, 1);
  assert.equal(peer.closeCalls, 1);
  await harness.adapter.close();
});

test("global write gate covers Relay and P2P in-flight state plus durable unknown writes", async () => {
  let relayInFlight = 1;
  let p2pInFlight = 0;
  let unknownWrites = 0;
  let inspectable = true;
  const gate = createGatewayP2pGlobalWriteGate({
    inspectRelay: () => ({
      inspectable,
      connections: 1,
      inFlightWrites: relayInFlight,
    }),
    inspectP2p: () => ({
      inspectable: true,
      connections: 1,
      inFlightWrites: p2pInFlight,
    }),
    countOutcomeUnknown: () => unknownWrites,
  });
  const input = {
    deviceId: harnessDeviceId(),
    p2pSessionId: "33333333-3333-4333-8333-333333333333",
    protocolConnection: null,
  };
  assert.deepEqual(await gate.inspect(input), {
    inFlightWrites: 1,
    outcomeUnknownWrites: 0,
  });
  relayInFlight = 0;
  p2pInFlight = 2;
  unknownWrites = 3;
  assert.deepEqual(gate.inspectSync!(input), {
    inFlightWrites: 2,
    outcomeUnknownWrites: 3,
  });
  inspectable = false;
  await assert.rejects(
    async () => gate.inspect(input),
    (error: unknown) => codeOf(error) === "p2p_write_hazard",
  );

  const protocolConnection = {
    receive: async () => {},
    close: async () => {},
    invalidateAuthorization: async () => {},
    inFlightCount: () => 0,
    outcomeUnknownCount: () => 0,
  } satisfies GatewayP2pProtocolConnection;
  const gateInput = { ...input, protocolConnection };
  let asyncGateInput: unknown = null;
  const asyncExtraGate = createGatewayP2pGlobalWriteGate({
    inspectRelay: () => ({ inspectable: true, connections: 0, inFlightWrites: 0 }),
    inspectP2p: () => ({ inspectable: true, connections: 0, inFlightWrites: 0 }),
    countOutcomeUnknown: () => 0,
    extra: {
      inspect: async (value) => {
        asyncGateInput = value;
        return { inFlightWrites: 2, outcomeUnknownWrites: 1 };
      },
    },
  });
  assert.deepEqual(await asyncExtraGate.inspect(gateInput), {
    inFlightWrites: 2,
    outcomeUnknownWrites: 1,
  });
  assert.equal(asyncGateInput, gateInput);
  assert.throws(
    () => asyncExtraGate.inspectSync!(gateInput),
    (error: unknown) => codeOf(error) === "p2p_write_hazard",
  );

  let syncGateInput: unknown = null;
  const syncExtraGate = createGatewayP2pGlobalWriteGate({
    inspectRelay: () => ({ inspectable: true, connections: 0, inFlightWrites: 0 }),
    inspectP2p: () => ({ inspectable: true, connections: 0, inFlightWrites: 0 }),
    countOutcomeUnknown: () => 0,
    extra: {
      inspectSync: (value) => {
        syncGateInput = value;
        return { inFlightWrites: 1, outcomeUnknownWrites: 0 };
      },
      inspect: async () => {
        throw new Error("sync gate should be preferred");
      },
    },
  });
  assert.deepEqual(await syncExtraGate.inspect(gateInput), {
    inFlightWrites: 1,
    outcomeUnknownWrites: 0,
  });
  assert.equal(syncGateInput, gateInput);

  let relayGateInFlight = 1;
  const relayGate = createGatewayP2pGlobalWriteGate({
    inspectRelay: () => ({
      inspectable: true,
      connections: 1,
      inFlightWrites: relayGateInFlight,
    }),
    inspectP2p: () => ({ inspectable: true, connections: 0, inFlightWrites: 0 }),
    countOutcomeUnknown: () => 0,
  });
  const harness = createP2pHarness({ writeGate: relayGate });
  const opened = await harness.authenticate();
  const confirm = makeConfirm(harness.fixture(), opened.handle);
  await assert.rejects(
    () => opened.handle.acceptConfirm(confirm, { writeFenceGeneration: 1 }),
    (error) => codeOf(error) === "p2p_write_hazard",
  );
  assert.equal(opened.handle.getSnapshot().authState, "authenticated");
  relayGateInFlight = 0;
  const confirmed = await opened.handle.acceptConfirm(confirm, {
    writeFenceGeneration: 1,
  });
  assert.equal(confirmed.p2pSessionId, harness.fixture().ticket.p2pSessionId);
  await harness.adapter.close();

  const trackedHarness = createP2pHarness();
  const tracked = await trackedHarness.authenticate();
  const trackedDeviceId = trackedHarness.fixture().ticket.deviceId;
  assert.deepEqual(trackedHarness.adapter.inspectWriteState(trackedDeviceId), {
    inspectable: true,
    connections: 0,
    inFlightWrites: 0,
  });
  tracked.protocol.inFlight = 1;
  assert.deepEqual(trackedHarness.adapter.inspectWriteState(trackedDeviceId), {
    inspectable: true,
    connections: 1,
    inFlightWrites: 1,
  });
  await tracked.handle.close("failed");
  assert.deepEqual(
    trackedHarness.adapter.inspectWriteState(trackedDeviceId),
    { inspectable: true, connections: 1, inFlightWrites: 1 },
  );
  tracked.protocol.inFlight = 0;
  assert.deepEqual(
    trackedHarness.adapter.inspectWriteState(trackedDeviceId),
    { inspectable: true, connections: 0, inFlightWrites: 0 },
  );
  await trackedHarness.adapter.close();
});

test("staged quarantine allows hello and explicit shadow resync only", async () => {
  const disallowed = createP2pHarness();
  const errors: GatewayP2pError[] = [];
  const disallowedOpened = await disallowed.authenticate(0, {
    onError: (error) => errors.push(error),
  });
  await sendMobileLogicalMessage(
    disallowedOpened.dataChannel,
    disallowedOpened.mobileSession,
    mobileRequest("sessions.read", "31313131-3131-4313-8313-313131313131"),
    1,
  );
  await waitFor(
    () => disallowedOpened.handle.getSnapshot().cleanupState === "complete",
    "staged read rejection",
  );
  assert.equal(errors[0]?.code, "p2p_staged_request_blocked");
  assert.equal(disallowedOpened.protocol.received.length, 0);
  await disallowed.adapter.close();

  const ackHarness = createP2pHarness();
  const ackErrors: GatewayP2pError[] = [];
  const ackOpened = await ackHarness.authenticate(0, {
    onError: (error) => ackErrors.push(error),
  });
  await sendMobileLogicalMessage(
    ackOpened.dataChannel,
    ackOpened.mobileSession,
    {
      v: 1,
      type: "stream.ack",
      subscriptionId: "32323232-3232-4323-8232-323232323233",
      cursor: { streamId: "shadow-stream", epoch: "shadow", seq: 1 },
    },
    1,
  );
  await waitFor(
    () => ackOpened.handle.getSnapshot().cleanupState === "complete",
    "staged stream ack rejection",
  );
  assert.equal(ackErrors[0]?.code, "p2p_staged_request_blocked");
  assert.equal(ackOpened.protocol.received.length, 0);
  await ackHarness.adapter.close();

  const opaqueHarness = createP2pHarness();
  const opaqueErrors: GatewayP2pError[] = [];
  let opaqueDelivered = 0;
  const opaqueOpened = await opaqueHarness.authenticate(0, {
    onError: (error) => opaqueErrors.push(error),
    onOpaqueLogicalMessage: () => {
      opaqueDelivered += 1;
    },
  });
  const opaque = Uint8Array.of(1, 2, 3, 4);
  for (const fragment of planFragments("binary", 1, opaque, sha256Hex(opaque))) {
    opaqueOpened.dataChannel.emitMessage(
      Buffer.from(await opaqueOpened.mobileSession.seal(fragment.bytes)),
    );
  }
  await waitFor(
    () => opaqueOpened.handle.getSnapshot().cleanupState === "complete",
    "staged opaque rejection",
  );
  assert.equal(opaqueErrors[0]?.code, "p2p_staged_request_blocked");
  assert.equal(opaqueDelivered, 0);
  await opaqueHarness.adapter.close();

  const allowed = createP2pHarness({
    allowStagedRequest: (_auth, request) => request.method === "shadow.resync",
  });
  const allowedOpened = await allowed.authenticate();
  const subscriptionId = "32323232-3232-4323-8232-323232323232";
  allowedOpened.protocol.onReceive = async (input) => {
    const request = input as {
      readonly type?: string;
      readonly requestId?: string;
      readonly method?: string;
    };
    if (request.type === "request" && request.method === "shadow.resync") {
      await allowedOpened.protocol.send({
        v: 1,
        type: "response",
        replyTo: request.requestId!,
        ok: true,
        result: { subscriptionId, topic: "shadow", mode: "snapshot_first" },
      });
      await allowedOpened.protocol.send({
        v: 1,
        type: "stream",
        subscriptionId,
        topic: "shadow",
        event: {
          kind: "snapshot",
          page: null,
          final: true,
          cursor: { streamId: "shadow-stream", epoch: "shadow", seq: 1 },
        },
        ackRequired: true,
      });
    }
  };
  await sendMobileLogicalMessage(
    allowedOpened.dataChannel,
    allowedOpened.mobileSession,
    mobileRequest(
      "shadow.resync",
      "33333333-3333-4333-8333-333333333334",
      undefined,
    ),
    1,
  );
  await waitFor(() => allowedOpened.protocol.received.length === 1, "shadow request");
  await sendMobileLogicalMessage(
    allowedOpened.dataChannel,
    allowedOpened.mobileSession,
    {
      v: 1,
      type: "stream.ack",
      subscriptionId,
      cursor: { streamId: "shadow-stream", epoch: "shadow", seq: 1 },
    },
    2,
  );
  await waitFor(() => allowedOpened.protocol.received.length === 2, "shadow ack");
  assert.equal(allowedOpened.handle.getSnapshot().authState, "authenticated");
  await allowed.adapter.close();
});

test("compliance evidence records embedded OpenSSL and native addon dependencies", () => {
  interface SbomComponent {
    readonly "bom-ref": string;
    readonly name: string;
    readonly version: string;
    readonly licenses?: readonly { readonly license?: { readonly id?: string } }[];
    readonly properties?: readonly { readonly name: string; readonly value: string }[];
    readonly hashes?: readonly { readonly alg: string; readonly content: string }[];
  }
  interface Sbom {
    readonly version: number;
    readonly components: readonly SbomComponent[];
    readonly dependencies: readonly {
      readonly ref: string;
      readonly dependsOn: readonly string[];
    }[];
  }
  const base = new URL("../src/mobile/p2p/compliance/", import.meta.url);
  const sbom = JSON.parse(
    readFileSync(new URL("node-datachannel.sbom.cdx.json", base), "utf8"),
  ) as Sbom;
  assert.equal(sbom.version, 4);
  assert.equal(sbom.components.length, 10);
  const componentRefs = new Set(sbom.components.map((component) => component["bom-ref"]));
  const openssl = sbom.components.find((component) => component.name === "OpenSSL");
  assert.ok(openssl);
  assert.equal(openssl.version, "3.6.5");
  assert.equal(openssl.licenses?.[0]?.license?.id, "Apache-2.0");
  assert.equal(
    openssl.properties?.find((property) => property.name === "sovrel:commit")?.value,
    "c8bd5a57108599ac650bbae77fcabe3109dab2e8",
  );
  const dependencies = new Map(
    sbom.dependencies.map((entry) => [entry.ref, entry.dependsOn]),
  );
  for (const component of sbom.components) {
    assert.equal(dependencies.has(component["bom-ref"]), true, component.name);
  }
  for (const entry of sbom.dependencies) {
    for (const ref of entry.dependsOn) {
      assert.equal(componentRefs.has(ref), true, `${entry.ref} -> ${ref}`);
    }
  }
  assert.deepEqual(
    dependencies.get("libdatachannel@0.24.6")?.includes("openssl@3.6.5"),
    true,
  );
  const nativeAddons = sbom.components.filter((component) =>
    component.name.startsWith("@node-datachannel/"),
  );
  assert.deepEqual(
    nativeAddons.map((addon) => addon["bom-ref"]),
    ["@node-datachannel/win32-x64-msvc@0.33.7"],
  );
  const windowsAddonDependencies =
    dependencies.get("@node-datachannel/win32-x64-msvc@0.33.7") ?? [];
  assert.equal(windowsAddonDependencies.includes("libdatachannel@0.24.6"), true);
  assert.equal(windowsAddonDependencies.includes("openssl@3.6.5"), true);
  const lock = JSON.parse(
    readFileSync(new URL("../../../../../package-lock.json", base), "utf8"),
  ) as {
    readonly packages?: Record<
      string,
      { readonly version?: string; readonly integrity?: string }
    >;
  };
  const lockedAddon = lock.packages?.["node_modules/@node-datachannel/win32-x64-msvc"];
  assert.equal(lockedAddon?.version, "0.33.7");
  assert.ok(lockedAddon?.integrity);
  const sbomAddonHash = nativeAddons[0]?.hashes?.[0];
  assert.equal(sbomAddonHash?.alg, "SHA-512");
  assert.equal(
    `sha512-${Buffer.from(sbomAddonHash?.content ?? "", "hex").toString("base64")}`,
    lockedAddon.integrity,
  );
  assert.equal(
    sbom.components.some((component) =>
      /(?:android|darwin|linux|win32-arm64)/u.test(component.name),
    ),
    false,
  );
  const notices = readFileSync(new URL("THIRD_PARTY_NOTICES.md", base), "utf8");
  assert.match(notices, /OpenSSL 3\.6\.5/);
  assert.match(notices, /c8bd5a57108599ac650bbae77fcabe3109dab2e8/);
  assert.match(notices, /cover only the shipped Windows x64/u);
  assert.match(notices, /outside the scope of this notice and SBOM/u);
  assert.equal(notices.includes(lockedAddon.integrity), true);
  assert.doesNotMatch(notices, /every prebuilt native addon/iu);
  const disclosure = readFileSync(new URL("SOURCE-DISCLOSURE.md", base), "utf8");
  assert.match(disclosure, /OpenSSL 3\.6\.5/);
  assert.match(disclosure, /c8bd5a57108599ac650bbae77fcabe3109dab2e8/);
  assert.match(disclosure, /win32-x64-msvc@0\.33\.7/u);
  assert.match(
    disclosure,
    /@node-datachannel\/win32-x64-msvc\/-\/win32-x64-msvc-0\.33\.7\.tgz/u,
  );
  assert.match(disclosure, /intentionally outside this disclosure/u);
});

function harnessDeviceId(): string {
  return makeTicketFixture().ticket.deviceId;
}
