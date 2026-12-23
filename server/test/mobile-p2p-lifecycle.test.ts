import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeLengthPrefixedMessage,
  stringifyJson,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";
import {
  FragmentReassembler,
  P2P_WIRE_VERSION,
  deriveCommitTokenDigest,
  parseSignalingEnvelope,
  planFragments,
} from "@sovrel/p2p-transport";

import { gatewayP2pSha256, sha256Hex } from "../src/mobile/p2p/binding.js";
import type { GatewayP2pError } from "../src/mobile/p2p/index.js";
import {
  createP2pHarness,
  mobileRequest,
  sendMobileLogicalMessage,
} from "./p2p-harness.js";
import {
  ISSUED_AT,
  ManualDataChannel,
  ManualPeerConnection,
  MockNoiseSession,
  deferred,
  makeAuthority,
  makeOffer,
  makeSdp,
  waitFor,
} from "./p2p-test-helpers.js";

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { readonly code?: unknown }).code)
    : undefined;
}

async function confirmActiveSession(
  handle: import("../src/mobile/p2p/index.js").GatewayP2pAttemptHandle,
  fixture: import("./p2p-test-helpers.js").TicketFixture,
  options: { readonly seq?: number; readonly sentAt?: number; readonly writeFenceGeneration?: number } = {},
) {
  const finalMaterial = handle.getBindingMaterial();
  const writeFenceGeneration = options.writeFenceGeneration ?? 1;
  const connectionEpoch = 1;
  const commitTokenDigest = deriveCommitTokenDigest(
    {
      p2pSessionId: fixture.ticket.p2pSessionId,
      connectionEpoch,
      routeGeneration: fixture.ticket.routeGeneration,
      p2pBindingDigest: finalMaterial.p2pBindingDigest,
      writeFenceGeneration,
    },
    gatewayP2pSha256,
  );
  const confirm = parseSignalingEnvelope({
    v: P2P_WIRE_VERSION,
    type: "confirm",
    p2pSessionId: fixture.ticket.p2pSessionId,
    senderRole: "mobile",
    seq: options.seq ?? 2,
    nonce: Buffer.alloc(32, 0x70 + (options.seq ?? 2)).toString("hex"),
    sentAt: options.sentAt ?? fixture.issuedAt,
    expiresAt: fixture.expiresAt,
    sessionScopeDigest: finalMaterial.sessionScopeDigest,
    signalingBindingDigest: finalMaterial.signalingBindingDigest,
    p2pBindingDigest: finalMaterial.p2pBindingDigest,
    connectionEpoch,
    commitTokenDigest,
  });
  return {
    confirm,
    result: await handle.acceptConfirm(confirm, { writeFenceGeneration }),
  };
}

test("DataChannel label, protocol and size constraints fail closed", async () => {
  const wrongLabel = createP2pHarness();
  const errors: GatewayP2pError[] = [];
  const handle = await wrongLabel.adapter.openAttempt({
    projection: wrongLabel.projection(),
    callbacks: { onError: (error) => errors.push(error) },
  });
  const offer = makeOffer({ fixture: wrongLabel.fixture(), sentAt: wrongLabel.clock.now });
  await handle.acceptOffer(offer.envelope);
  const peer = wrongLabel.runtime.peers[0]!;
  const channel = new ManualDataChannel({ label: "wrong-channel" });
  peer.emitDataChannel(channel);
  await waitFor(
    () => handle.getSnapshot().cleanupState === "complete",
    "wrong label cleanup",
  );
  assert.equal(errors[0]?.code, "p2p_datachannel_rejected");
  assert.equal(channel.closeCalls, 1);
  assert.equal(peer.closeCalls, 1);
  assert.equal(wrongLabel.runtime.cleanupCalls, 0);
  await wrongLabel.adapter.close();

  const extra = createP2pHarness();
  const opened = await extra.openToDataChannel(0, {
    onError: (error) => errors.push(error),
  });
  const second = new ManualDataChannel();
  opened.peer.emitDataChannel(second);
  await waitFor(
    () => opened.handle.getSnapshot().cleanupState === "complete",
    "extra DataChannel cleanup",
  );
  assert.equal(errors.at(-1)?.code, "p2p_datachannel_rejected");
  assert.equal(second.closeCalls, 1);
  assert.equal(opened.peer.closeCalls, 1);
  await extra.adapter.close();

  const small = createP2pHarness();
  small.runtime.peerFactory = (config) => {
    const peerConnection = new ManualPeerConnection(config, small.runtime.answerSdp);
    peerConnection.maxMessageSizeValue = 65_536;
    return peerConnection;
  };
  const smallHandle = await small.adapter.openAttempt({
    projection: small.projection(),
  });
  const smallOffer = makeOffer({ fixture: small.fixture(), sentAt: small.clock.now });
  await assert.rejects(
    () => smallHandle.acceptOffer(smallOffer.envelope),
    (error) => codeOf(error) === "p2p_policy_disallowed",
  );
  assert.equal(small.runtime.peers[0]?.closeCalls, 1);
  await small.adapter.close();
});

test("oversized handshake and concatenated Noise frames close the P2P session", async () => {
  const handshakeHarness = createP2pHarness();
  const handshakeErrors: GatewayP2pError[] = [];
  const handshakeOpened = await handshakeHarness.openToDataChannel(0, {
    onError: (error) => handshakeErrors.push(error),
  });
  await waitFor(() => handshakeHarness.noise.starts.length > 0, "Noise start");
  handshakeOpened.dataChannel.emitMessage(Buffer.alloc(4_097, 1));
  await waitFor(
    () => handshakeOpened.handle.getSnapshot().cleanupState === "complete",
    "oversized handshake cleanup",
  );
  assert.equal(handshakeErrors[0]?.code, "p2p_noise_protocol_error");
  assert.equal(handshakeOpened.peer.closeCalls, 1);
  await handshakeHarness.adapter.close();

  const frameHarness = createP2pHarness();
  const frameErrors: GatewayP2pError[] = [];
  const opened = await frameHarness.authenticate(0, {
    onError: (error) => frameErrors.push(error),
  });
  const mobileSession = new MockNoiseSession(1);
  const first = await mobileSession.seal(Uint8Array.of(1, 2));
  const second = await mobileSession.seal(Uint8Array.of(3, 4));
  opened.dataChannel.emitMessage(Buffer.concat([first, second]));
  await waitFor(
    () => opened.handle.getSnapshot().cleanupState === "complete",
    "concatenated frame cleanup",
  );
  assert.equal(frameErrors[0]?.code, "p2p_noise_protocol_error");
  assert.equal(opened.peer.closeCalls, 1);
  await frameHarness.adapter.close();
});

test("reordered Noise records fail closed instead of silently trusting channel order", async () => {
  const harness = createP2pHarness();
  const errors: GatewayP2pError[] = [];
  const opened = await harness.authenticate(0, {
    onError: (error) => errors.push(error),
  });
  const mobileSession = new MockNoiseSession(1);
  await mobileSession.seal(Uint8Array.of(1, 2));
  const second = await mobileSession.seal(Uint8Array.of(3, 4));
  opened.dataChannel.emitMessage(Buffer.from(second));
  await waitFor(
    () => opened.handle.getSnapshot().cleanupState === "complete",
    "reordered Noise record cleanup",
  );
  assert.equal(errors[0]?.code, "p2p_noise_protocol_error");
  assert.equal(opened.peer.closeCalls, 1);
  assert.equal(opened.protocol.received.length, 0);
  await harness.adapter.close();
});

test("revocation during pre-Noise authorization prevents responder allocation", async () => {
  const started = deferred<void>();
  const hold = deferred<void>();
  let finalCalls = 0;
  const harness = createP2pHarness({
    authorizeHook: async (input, next) => {
      if (input.stage === "final") {
        finalCalls += 1;
        if (finalCalls === 2) {
          started.resolve();
          await hold.promise;
        }
      }
      return next();
    },
  });
  const errors: GatewayP2pError[] = [];
  const opened = await harness.openToDataChannel(0, {
    onError: (error) => errors.push(error),
  });
  await started.promise;
  assert.equal(harness.noise.starts.length, 0);
  await harness.adapter.revokeDevice(harness.fixture().ticket.deviceId);
  hold.resolve();
  await waitFor(
    () => opened.handle.getSnapshot().cleanupState === "complete",
    "pre-Noise authorization cleanup",
  );
  assert.equal(harness.noise.starts.length, 0);
  assert.equal(errors[0]?.code, "p2p_identity_revoked");
  await harness.adapter.close();
});

test("fragments logical messages inside Noise and carries the exact 65,539-byte outer frame", async () => {
  const harness = createP2pHarness();
  const opaqueMessages: Array<{ readonly kind: string; readonly bytes: Uint8Array }> = [];
  const opened = await harness.authenticate(0, {
    onOpaqueLogicalMessage: (message) => {
      opaqueMessages.push({ kind: message.kind, bytes: message.logicalMessage });
    },
  });
  await confirmActiveSession(opened.handle, harness.fixture());
  const finalMaterial = opened.handle.getBindingMaterial();
  const mobileSession = new MockNoiseSession(1);
  const reassembler = new FragmentReassembler({
    verifyLogicalMessageSha256: (message, expected) => sha256Hex(message) === expected,
  });

  const base: ProtocolMessage = {
    v: 1,
    type: "response",
    replyTo: "12121212-1212-4212-8212-121212121212",
    ok: true,
    result: { data: "" },
  };
  const baseJson = stringifyJson(JSON.parse(JSON.stringify(base)) as JsonValue);
  const baseLogical = encodeLengthPrefixedMessage(new TextEncoder().encode(baseJson));
  const fillerLength = 65_439 - baseLogical.byteLength;
  const exactBoundary: ProtocolMessage = {
    ...base,
    result: { data: "x".repeat(fillerLength) },
  };
  const sentStart = opened.dataChannel.sent.length;
  await opened.protocol.send(exactBoundary);
  assert.equal(opened.dataChannel.sent.length, sentStart + 1);
  assert.equal(opened.dataChannel.sent[sentStart]!.byteLength, 65_539);
  const firstFrame = await mobileSession.open(opened.dataChannel.sent[sentStart]!);
  const firstMessage = reassembler.push(firstFrame);
  assert.ok(firstMessage);
  assert.equal(firstMessage.logicalMessage.byteLength, 65_439);
  const decodedFirst = JSON.parse(
    new TextDecoder().decode(firstMessage.logicalMessage.subarray(4)),
  ) as { readonly result: { readonly data: string } };
  assert.equal(decodedFirst.result.data.length, fillerLength);

  const start = opened.dataChannel.sent.length;
  const multiFillerLength = 65_536 - Buffer.byteLength(baseJson, "utf8");
  await opened.protocol.send({
    ...base,
    replyTo: "13131313-1313-4313-8313-131313131313",
    result: { data: "y".repeat(multiFillerLength) },
  });
  const multiFrames = opened.dataChannel.sent.slice(start);
  assert.equal(multiFrames.length, 2);
  let multiMessage = undefined;
  for (const frame of multiFrames) {
    assert.ok(frame.byteLength <= 65_539);
    multiMessage = reassembler.push(await mobileSession.open(frame));
  }
  assert.ok(multiMessage);
  assert.equal(multiMessage.logicalMessage.byteLength, 65_540);
  const decodedMulti = JSON.parse(
    new TextDecoder().decode(multiMessage.logicalMessage.subarray(4)),
  ) as { readonly result: { readonly data: string } };
  assert.equal(decodedMulti.result.data.length, multiFillerLength);

  const inboundSession = new MockNoiseSession(1);
  const opaquePayload = new Uint8Array(200_000);
  for (let index = 0; index < opaquePayload.byteLength; index += 1) {
    opaquePayload[index] = index & 0xff;
  }
  const opaqueFragments = planFragments(
    "binary",
    1,
    opaquePayload,
    sha256Hex(opaquePayload),
  );
  assert.ok(opaqueFragments.length > 1);
  for (const fragment of opaqueFragments) {
    opened.dataChannel.emitMessage(Buffer.from(await inboundSession.seal(fragment.bytes)));
  }
  await waitFor(() => opaqueMessages.length === 1, "opaque reassembly");
  assert.equal(opaqueMessages[0]?.kind, "binary");
  assert.deepEqual(Buffer.from(opaqueMessages[0]!.bytes), Buffer.from(opaquePayload));

  await sendMobileLogicalMessage(
    opened.dataChannel,
    inboundSession,
    {
      ...mobileRequest("sessions.read", "14141414-1414-4414-8414-141414141414"),
      params: { blob: "z".repeat(10_000) },
    },
    2,
  );
  await waitFor(() => opened.protocol.received.length === 1, "inbound reassembly");
  const received = opened.protocol.received[0] as {
    readonly params: { readonly blob: string };
  };
  assert.equal(received.params.blob.length, 10_000);
  await harness.adapter.close();
});

test("fragment gaps and duplicates permanently close the P2P session", async () => {
  for (const mode of ["gap", "duplicate"] as const) {
    const harness = createP2pHarness();
    const errors: GatewayP2pError[] = [];
    const opened = await harness.authenticate(0, {
      onError: (error) => errors.push(error),
    });
    const mobileSession = new MockNoiseSession(1);
    const logical = new TextEncoder().encode("x".repeat(70_000));
    const fragments = planFragments(
      "binary",
      1,
      logical,
      sha256Hex(logical),
      2,
    );
    const selected = mode === "gap" ? [fragments[1]!, fragments[0]!] : [fragments[0]!, fragments[0]!];
    for (const fragment of selected) {
      opened.dataChannel.emitMessage(Buffer.from(await mobileSession.seal(fragment.bytes)));
    }
    await waitFor(
      () => opened.handle.getSnapshot().cleanupState === "complete",
      `${mode} cleanup`,
    );
    assert.equal(errors[0]?.code, "p2p_fragment_protocol_error");
    assert.equal(opened.peer.closeCalls, 1);
    await harness.adapter.close();
  }
});

test("cancellation and revocation abort pending Noise work and ignore late resolution", async () => {
  const startHarness = createP2pHarness();
  const startHold = deferred<void>();
  startHarness.noise.holdStart = startHold.promise;
  const started = await startHarness.openToDataChannel();
  await waitFor(() => startHarness.noise.starts.length === 1, "held Noise start");
  await started.handle.cancel("cancelled");
  assert.equal(startHarness.noise.abortedStarts, 1);
  startHold.resolve();
  await waitFor(
    () => started.handle.getSnapshot().cleanupState === "complete",
    "cancelled responder cleanup",
  );
  assert.equal(startHarness.noise.aborts.length, 0);
  assert.equal(startHarness.protocols.length, 0);
  assert.equal(started.peer.closeCalls, 1);
  assert.equal(started.handle.getSnapshot().cleanupState, "complete");
  assert.equal(startHarness.runtime.cleanupCalls, 0);
  await startHarness.adapter.close();

  const finishHarness = createP2pHarness();
  const finishHold = deferred<void>();
  finishHarness.noise.holdFinish = finishHold.promise;
  const finishing = await finishHarness.openToDataChannel();
  await waitFor(() => finishHarness.noise.starts.length === 1, "finish Noise start");
  finishing.dataChannel.emitMessage(Buffer.from([0x01]));
  await waitFor(() => finishing.dataChannel.sent.length > 0, "responder frame");
  await finishHarness.adapter.revokeDevice(finishHarness.fixture().ticket.deviceId);
  finishHold.resolve();
  await waitFor(
    () => finishHarness.noise.sessions[0]?.closed === true || finishHarness.noise.aborts.length > 0,
    "late Noise finish cleanup",
  );
  assert.equal(finishHarness.protocols.length, 0);
  assert.equal(finishing.protocolStart, 0);
  assert.equal(finishing.handle.getSnapshot().cleanupState, "complete");
  await finishHarness.adapter.close();
});

test("close waits for an uncancellable responder and reports failed abort cleanup", async () => {
  const waitHarness = createP2pHarness();
  const startHold = deferred<void>();
  waitHarness.noise.holdStart = startHold.promise;
  waitHarness.noise.ignoreStartAbort = true;
  const waiting = await waitHarness.openToDataChannel();
  await waitFor(() => waitHarness.noise.starts.length === 1, "uncancellable Noise start");
  let cancelSettled = false;
  const cancel = waiting.handle.cancel("cancelled").then(() => {
    cancelSettled = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelSettled, false);
  assert.notEqual(waiting.handle.getSnapshot().cleanupState, "complete");
  startHold.resolve();
  await cancel;
  assert.equal(cancelSettled, true);
  assert.equal(waitHarness.noise.aborts.length, 1);
  assert.equal(waiting.handle.getSnapshot().cleanupState, "complete");
  await waitHarness.adapter.close();

  const failureHarness = createP2pHarness();
  const failureHold = deferred<void>();
  failureHarness.noise.holdStart = failureHold.promise;
  failureHarness.noise.ignoreStartAbort = true;
  failureHarness.noise.abortError = new Error("sidecar close failed");
  const failing = await failureHarness.openToDataChannel();
  await waitFor(() => failureHarness.noise.starts.length === 1, "failing Noise start");
  const cancellation = failing.handle.cancel("cancelled");
  failureHold.resolve();
  await assert.rejects(
    cancellation,
    (error) => codeOf(error) === "p2p_cleanup_failed",
  );
  assert.equal(failing.handle.getSnapshot().cleanupState, "failed");
  assert.equal(failureHarness.adapter.stats().cleanupBlocked, true);
  await failureHarness.adapter.close();
});

test("native cleanup failure blocks new attempts and process cleanup happens only at adapter close", async () => {
  const harness = createP2pHarness();
  const handle = await harness.adapter.openAttempt({ projection: harness.projection() });
  const offer = makeOffer({ fixture: harness.fixture(), sentAt: harness.clock.now });
  await handle.acceptOffer(offer.envelope);
  const peer = harness.runtime.peers[0]!;
  peer.closeError = new Error("native close failed");
  await assert.rejects(
    () => handle.cancel("cancelled"),
    (error) => codeOf(error) === "p2p_cleanup_failed",
  );
  assert.equal(harness.adapter.stats().cleanupBlocked, true);
  assert.equal(harness.runtime.cleanupCalls, 0);
  await assert.rejects(
    () => harness.adapter.openAttempt({ projection: harness.projection() }),
    (error) => codeOf(error) === "p2p_cleanup_blocked",
  );
  await harness.adapter.close();
  assert.equal(harness.runtime.cleanupCalls, 1);
});

test("unknown or in-flight writes block confirm without closing the staged session", async () => {
  const harness = createP2pHarness();
  const opened = await harness.authenticate();
  const finalMaterial = opened.handle.getBindingMaterial();
  const writeFenceGeneration = 4;
  const connectionEpoch = 1;
  const commitTokenDigest = deriveCommitTokenDigest(
    {
      p2pSessionId: harness.fixture().ticket.p2pSessionId,
      connectionEpoch,
      routeGeneration: harness.fixture().ticket.routeGeneration,
      p2pBindingDigest: finalMaterial.p2pBindingDigest,
      writeFenceGeneration,
    },
    gatewayP2pSha256,
  );
  const confirm = parseSignalingEnvelope({
    v: P2P_WIRE_VERSION,
    type: "confirm",
    p2pSessionId: harness.fixture().ticket.p2pSessionId,
    senderRole: "mobile",
    seq: 2,
    nonce: Buffer.alloc(32, 0x77).toString("hex"),
    sentAt: harness.clock.now,
    expiresAt: harness.fixture().expiresAt,
    sessionScopeDigest: finalMaterial.sessionScopeDigest,
    signalingBindingDigest: finalMaterial.signalingBindingDigest,
    p2pBindingDigest: finalMaterial.p2pBindingDigest,
    connectionEpoch,
    commitTokenDigest,
  });

  opened.protocol.inFlight = 1;
  await assert.rejects(
    () => opened.handle.acceptConfirm(confirm, { writeFenceGeneration }),
    (error) => codeOf(error) === "p2p_write_hazard",
  );
  assert.equal(opened.handle.getSnapshot().confirmed, false);
  assert.equal(opened.handle.getSnapshot().authState, "authenticated");

  opened.protocol.inFlight = 0;
  opened.protocol.outcomeUnknown = 1;
  await assert.rejects(
    () => opened.handle.acceptConfirm(confirm, { writeFenceGeneration }),
    (error) => codeOf(error) === "p2p_write_hazard",
  );
  assert.equal(opened.handle.getSnapshot().authState, "authenticated");

  opened.protocol.outcomeUnknown = 0;
  const confirmed = await opened.handle.acceptConfirm(confirm, { writeFenceGeneration });
  assert.equal(confirmed.connectionEpoch, 1);
  assert.equal(opened.handle.getSnapshot().confirmed, true);
  await harness.adapter.close();
});

test("staged P2P rejects business writes before confirmation and never dispatches them", async () => {
  const harness = createP2pHarness();
  const errors: GatewayP2pError[] = [];
  const opened = await harness.authenticate(0, {
    onError: (error) => errors.push(error),
  });
  await sendMobileLogicalMessage(
    opened.dataChannel,
    opened.mobileSession,
    mobileRequest(
      "sessions.write",
      "15151515-1515-4515-8515-151515151515",
      "16161616-1616-4616-8616-161616161616",
    ),
    1,
  );
  await waitFor(
    () => opened.handle.getSnapshot().cleanupState === "complete",
    "staged write rejection",
  );
  assert.equal(opened.protocol.received.length, 0);
  assert.equal(errors[0]?.code, "p2p_staged_request_blocked");
  await harness.adapter.close();
});

test("ticket expiry and lease expiry are enforced with deterministic timers", async () => {
  const ticketHarness = createP2pHarness();
  await ticketHarness.adapter.openAttempt({ projection: ticketHarness.projection() });
  ticketHarness.timers.advance(15_000);
  await waitFor(
    () => ticketHarness.adapter.stats().attempts === 0,
    "ticket expiry cleanup",
  );
  assert.equal(ticketHarness.runtime.cleanupCalls, 0);
  await ticketHarness.adapter.close();

  const leaseHarness = createP2pHarness();
  leaseHarness.setAuthority(
    0,
    makeAuthority(leaseHarness.fixture(), {
      lease: {
        sessionStartedAt: ISSUED_AT,
        issuedAt: ISSUED_AT,
        expiresAt: ISSUED_AT + 5_000,
        absoluteExpiresAt: ISSUED_AT + 8 * 60 * 60 * 1_000,
      },
    }),
  );
  const errors: GatewayP2pError[] = [];
  await leaseHarness.authenticate(0, { onError: (error) => errors.push(error) });
  leaseHarness.timers.advance(5_000);
  await waitFor(
    () => leaseHarness.adapter.stats().activeSessions === 0,
    "lease expiry cleanup",
  );
  assert.equal(errors[0]?.code, "p2p_authorization_changed");
  await leaseHarness.adapter.close();
});

