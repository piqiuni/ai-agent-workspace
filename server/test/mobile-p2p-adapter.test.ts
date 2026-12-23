import assert from "node:assert/strict";
import test from "node:test";
import {
  parseCandidateTicket,
  parseSignalingEnvelope,
  verifySignalingEnvelope,
} from "@sovrel/p2p-transport";

import { gatewayP2pSha256 } from "../src/mobile/p2p/binding.js";
import {
  GatewayP2pAdapter,
  type GatewayP2pAttemptHandle,
  type GatewayP2pAuthoritySnapshot,
  type GatewayP2pError,
} from "../src/mobile/p2p/index.js";
import { createP2pHarness } from "./p2p-harness.js";
import {
  ISSUED_AT,
  ROUTE_ID,
  SESSION_ID,
  hostCandidate,
  makeAuthority,
  makeCandidateBatchForMobile,
  makeEndOfCandidatesForMobile,
  makeOffer,
  makeProjection,
  makeTicketFixture,
  makeTicketFixtures,
  waitFor,
} from "./p2p-test-helpers.js";

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code)
    : undefined;
}

test("signed ticket projection produces a digest-bound answer with STUN/TURN disabled", async () => {
  const harness = createP2pHarness();
  const opened = await harness.openToDataChannel();
  const answer = parseSignalingEnvelope(opened.answer);
  const finalMaterial = opened.handle.getBindingMaterial();

  assert.equal(answer.type, "answer");
  assert.equal(answer.senderRole, "gateway");
  verifySignalingEnvelope(
    answer,
    finalMaterial,
    harness.fixture().ticket,
    gatewayP2pSha256,
    harness.clock.now,
  );
  assert.equal(answer.p2pBindingDigest, opened.handle.p2pBindingDigest);
  assert.deepEqual(opened.peer.config.iceServers, []);
  assert.equal(opened.peer.config.enableIceTcp, false);
  assert.equal(opened.peer.config.disableAutoNegotiation, true);
  assert.equal(opened.peer.config.disableFingerprintVerification, false);
  assert.equal(opened.peer.config.maxMessageSize, 262_144);
  assert.equal(opened.handle.getSnapshot().dataChannelState, "open");
  assert.equal(opened.handle.getSnapshot().authState, "handshaking");

  await waitFor(() => harness.noise.starts.length > 0, "Noise start");
  assert.equal(harness.noise.starts[0]?.p2pBindingDigest, finalMaterial.p2pBindingDigest);
  await harness.adapter.close();
  assert.equal(harness.runtime.cleanupCalls, 1);
});

test("only explicitly configured self-hosted STUN is permitted; TURN and public STUN are rejected", async () => {
  const stunFixture = makeTicketFixture({
    candidatePolicy: {
      gatherHost: true,
      gatherSrflx: true,
      gatherRelay: false,
      trickle: true,
      maxCandidatesPerEnd: 8,
    },
    allowedIceProfiles: [
      {
        id: "ice.self-hosted-v1",
        transport: "udp",
        stunMode: "self-hosted",
        stunServiceId: "stun.internal",
        turnEnabled: false,
        publicStunEnabled: false,
      },
    ],
  });
  const withStun = createP2pHarness({
    fixtures: [stunFixture],
    stunServers: [{ serviceId: "stun.internal", urls: ["stun:127.0.0.1:3478"] }],
    stunAllowedHosts: ["127.0.0.1"],
  });
  const opened = await withStun.openToDataChannel();
  assert.deepEqual(opened.peer.config.iceServers, ["stun:127.0.0.1:3478"]);
  await withStun.adapter.close();

  const withoutStun = createP2pHarness({ fixtures: [stunFixture] });
  await assert.rejects(
    async () => {
      const handle = await withoutStun.adapter.openAttempt({
        projection: withoutStun.projection(),
      });
      const offer = makeOffer({
        fixture: stunFixture,
        sentAt: withoutStun.clock.now,
      });
      await handle.acceptOffer(offer.envelope);
    },
    (error) => codeOf(error) === "p2p_policy_disallowed",
  );
  await withoutStun.adapter.close();

  const withoutAllowlist = createP2pHarness({
    fixtures: [stunFixture],
    stunServers: [{ serviceId: "stun.internal", urls: ["stun:127.0.0.1:3478"] }],
  });
  await assert.rejects(
    async () => {
      const handle = await withoutAllowlist.adapter.openAttempt({
        projection: withoutAllowlist.projection(),
      });
      const offer = makeOffer({
        fixture: stunFixture,
        sentAt: withoutAllowlist.clock.now,
      });
      await handle.acceptOffer(offer.envelope);
    },
    (error) => codeOf(error) === "p2p_policy_disallowed",
  );
  await withoutAllowlist.adapter.close();

  const withTurn = createP2pHarness({
    fixtures: [stunFixture],
    stunServers: [{ serviceId: "stun.internal", urls: ["turn:127.0.0.1:3478"] }],
    stunAllowedHosts: ["127.0.0.1"],
  });
  await assert.rejects(
    async () => {
      const handle = await withTurn.adapter.openAttempt({
        projection: withTurn.projection(),
      });
      const offer = makeOffer({
        fixture: stunFixture,
        sentAt: withTurn.clock.now,
      });
      await handle.acceptOffer(offer.envelope);
    },
    (error) => codeOf(error) === "p2p_policy_disallowed",
  );
  await withTurn.adapter.close();

  const withUnlistedHost = createP2pHarness({
    fixtures: [stunFixture],
    stunServers: [{ serviceId: "stun.internal", urls: ["stun:192.0.2.44:3478"] }],
    stunAllowedHosts: ["127.0.0.1"],
  });
  await assert.rejects(
    async () => {
      const handle = await withUnlistedHost.adapter.openAttempt({
        projection: withUnlistedHost.projection(),
      });
      const offer = makeOffer({
        fixture: stunFixture,
        sentAt: withUnlistedHost.clock.now,
      });
      await handle.acceptOffer(offer.envelope);
    },
    (error) => codeOf(error) === "p2p_policy_disallowed",
  );
  await withUnlistedHost.adapter.close();

  const base = makeTicketFixture();
  const publicStunTicket = {
    ...base.ticket,
    allowedIceProfiles: [
      {
        ...base.ticket.allowedIceProfiles[0]!,
        turnEnabled: true,
      },
    ],
  };
  assert.throws(
    () => parseCandidateTicket(publicStunTicket),
  );
});

test("ticket, projection, expiry and authority tampering fail closed", async () => {
  const fixture = makeTicketFixture();
  const harness = createP2pHarness({ fixtures: [fixture] });

  const tampered = {
    ...fixture.ticket,
    authContext: { ...fixture.ticket.authContext, signature: "a".repeat(128) },
  };
  await assert.rejects(
    () =>
      harness.adapter.openAttempt({
        projection: { ...makeProjection(fixture), ticket: tampered as typeof fixture.ticket },
      }),
    (error) => codeOf(error) === "p2p_ticket_rejected",
  );

  const mismatchedProjection = {
    ...makeProjection(fixture),
    candidateTicketDigest: "0".repeat(64),
  };
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection: mismatchedProjection }),
    (error) => codeOf(error) === "p2p_binding_mismatch",
  );

  harness.setAuthority(0, makeAuthority(fixture, { routeGeneration: 2 }));
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection: harness.projection() }),
    (error) => codeOf(error) === "p2p_authorization_changed",
  );

  harness.setAuthority(0, null);
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection: harness.projection() }),
    (error) => codeOf(error) === "p2p_identity_revoked",
  );

  harness.setAuthority(0, makeAuthority(fixture));
  harness.clock.now = fixture.expiresAt;
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection: harness.projection() }),
    (error) => codeOf(error) === "p2p_ticket_expired",
  );
  await harness.adapter.close();
});

test("authority is re-queried after signaling awaits and stale grants close the session", async () => {
  const fixture = makeTicketFixture();
  const harness = createP2pHarness({ fixtures: [fixture] });
  const opened = await harness.openToDataChannel();
  harness.setAuthority(0, makeAuthority(fixture, { grantRevision: 2 }));
  const batch = makeCandidateBatchForMobile({
    fixture,
    material: opened.handle.getBindingMaterial(),
    seq: 2,
    nonceByte: 0x51,
    sentAt: harness.clock.now,
    candidates: [{ index: 0, candidate: hostCandidate() }],
  });
  await assert.rejects(
    () => opened.handle.acceptCandidateBatch(batch),
    (error) => codeOf(error) === "p2p_authorization_changed",
  );
  await waitFor(
    () => opened.handle.getSnapshot().cleanupState === "complete",
    "closed attempt cleanup",
  );
  assert.equal(opened.handle.getSnapshot().authState, "failed");
  await harness.adapter.close();
});

test("one attempt per device supersedes unfinished attempts and caps concurrent attempts at four", async () => {
  const sameDevice = makeTicketFixtures([
    { p2pSessionId: "44444444-4444-4444-8444-444444444441" },
    { p2pSessionId: "44444444-4444-4444-8444-444444444442" },
  ]);
  const sameHarness = createP2pHarness({ fixtures: sameDevice });
  const first = await sameHarness.adapter.openAttempt({
    projection: sameHarness.projection(0),
  });
  const second = await sameHarness.adapter.openAttempt({
    projection: sameHarness.projection(1),
  });
  assert.equal(first.getSnapshot().phase, "closed");
  assert.equal(second.getSnapshot().phase, "ticketed");
  await sameHarness.adapter.close();

  const many = makeTicketFixtures(
    Array.from({ length: 5 }, (_, index) => ({
      deviceId: `dev:v1:55555555-5555-4555-8555-55555555555${index}`,
      p2pSessionId: `66666666-6666-4666-8666-66666666666${index}`,
    })),
  );
  const harness = createP2pHarness({ fixtures: many });
  for (let index = 0; index < 4; index += 1) {
    await harness.adapter.openAttempt({ projection: harness.projection(index) });
  }
  assert.equal(harness.adapter.stats().attempts, 4);
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection: harness.projection(4) }),
    (error) => codeOf(error) === "p2p_attempt_limit",
  );
  await harness.adapter.close();
});

test("expired attempts are evicted before the concurrent attempt limit is applied", async () => {
  const fixtures = makeTicketFixtures([
    ...Array.from({ length: 4 }, (_, index) => ({
      deviceId: `dev:v1:77777777-7777-4777-8777-77777777777${index}`,
      p2pSessionId: `88888888-8888-4888-8888-88888888888${index}`,
      issuedAt: ISSUED_AT,
    })),
    {
      deviceId: "dev:v1:77777777-7777-4777-8777-777777777774",
      p2pSessionId: "88888888-8888-4888-8888-888888888884",
      issuedAt: ISSUED_AT + 20_000,
    },
  ]);
  const harness = createP2pHarness({ fixtures });
  for (let index = 0; index < 4; index += 1) {
    await harness.adapter.openAttempt({ projection: harness.projection(index) });
  }
  harness.clock.now = ISSUED_AT + 20_000;
  await harness.adapter.evictExpired();
  assert.equal(harness.adapter.stats().attempts, 0);
  const fresh = await harness.adapter.openAttempt({ projection: harness.projection(4) });
  assert.equal(fresh.getSnapshot().phase, "ticketed");
  await harness.adapter.close();
});

test("eight active sessions are allowed and a ninth Noise authentication fails closed", async () => {
  const fixtures = makeTicketFixtures(
    Array.from({ length: 9 }, (_, index) => ({
      deviceId: `dev:v1:99999999-9999-4999-8999-99999999999${index}`,
      p2pSessionId: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${index}`,
    })),
  );
  const harness = createP2pHarness({ fixtures });
  for (let index = 0; index < 8; index += 1) {
    await harness.authenticate(index);
  }
  assert.equal(harness.adapter.stats().activeSessions, 8);
  const errors: GatewayP2pError[] = [];
  const ninth = await harness.openToDataChannel(8, {
    onError: (error) => errors.push(error),
  });
  await waitFor(() => harness.noise.starts.length >= 9, "ninth Noise start");
  ninth.dataChannel.emitMessage(Buffer.from([0x01]));
  await waitFor(
    () => ninth.handle.getSnapshot().phase === "failed" || ninth.handle.getSnapshot().phase === "closed",
    "ninth session rejection",
  );
  assert.equal(errors[0]?.code, "p2p_session_limit");
  assert.equal(harness.adapter.stats().activeSessions, 8);
  await harness.adapter.close();
});

test("multi-device revocation invalidates only the target device", async () => {
  const fixtures = makeTicketFixtures([
    {
      deviceId: "dev:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb0",
      p2pSessionId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc0",
    },
    {
      deviceId: "dev:v1:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1",
      p2pSessionId: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
    },
  ]);
  const harness = createP2pHarness({ fixtures });
  const first = await harness.authenticate(0);
  const second = await harness.authenticate(1);
  await harness.adapter.revokeDevice(fixtures[0]!.ticket.deviceId);
  assert.notEqual(first.handle.getSnapshot().phase, "authenticated");
  assert.equal(second.handle.getSnapshot().authState, "authenticated");
  assert.equal(first.protocol.invalidateCalls, 1);
  assert.equal(second.protocol.invalidateCalls, 0);
  assert.equal(harness.adapter.stats().activeSessions, 1);
  await harness.adapter.close();
});

