import assert from "node:assert/strict";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  parseLeaseReport,
  parseSignalingEnvelope,
  verifyLeaseReport,
  verifySignalingEnvelope,
  encodeCandidateTicketDigestInput,
  PRIMARY_TRANSPORT_PROFILE,
  type AnswerSignalingEnvelope,
} from "@sovrel/p2p-transport";

import { encodeMobileNoisePreamble } from "../../mobile/src/transport/mobileNoisePreamble.js";
import {
  deviceKeyFingerprint,
  type DevicePublicBundle,
} from "../src/deviceTranscript.js";
import {
  createMobileGatewayRuntime,
  type MobileGatewayRuntime,
} from "../src/mobile/gateway/runtime.js";
import type {
  GatewayNoiseHandshake,
  GatewayNoiseEngine,
  GatewayNoiseSession,
} from "../src/mobile/gateway/noiseTransport.js";
import type {
  GatewayRelaySocketConnection,
  GatewayRelaySocketFactory,
} from "../src/mobile/gateway/relaySocketFactory.js";
import { mobileGrantSetDigest } from "../src/mobile/identity/capabilities.js";
import { mobilePairingBootstrapDigest } from "../src/mobile/identity/pairingProbe.js";
import { buildMobilePairingTranscript } from "../src/mobile/identity/transcript.js";
import type { MobileGrant } from "../src/mobile/identity/types.js";
import { hashMobilePairingCode } from "../src/mobile/identity/validation.js";
import {
  createFinalBindingMaterial,
  createPhaseBindingMaterial,
  gatewayP2pSha256,
  verifyCandidateTicketSignature,
} from "../src/mobile/p2p/binding.js";
import {
  decodeRelayP2pSignalingFrame,
  encodeRelayP2pSignalingEnvelope,
  looksLikeRelayP2pSignalingFrame,
} from "../src/mobile/p2p/relaySignalingFrame.js";
import { offerDescriptionFromSdp } from "../src/mobile/p2p/sdp.js";
import {
  ManualDataChannel,
  ManualRuntime,
  ManualRuntimeFactory,
  ManualTimers,
  MockNoiseEngine,
  fingerprint,
  makeSdp,
  waitFor,
} from "./p2p-test-helpers.js";

const NOW = 1_800_000_000_000;
const RELAY_START = NOW - 60_000;
const OWNER = "64b000000000000000000001";
const REQUEST_ID = "mpr:v1:77777777-7777-4777-8777-777777777777";
const ROUTE_ID = "route_production_p2p_01";
const DEVICE_ID = "dev:v1:44444444-4444-4444-8444-444444444444";
const GATEWAY_PREFIX = 0x47;
const MOBILE_PREFIX = 0x4d;

class ManualRelaySocket implements GatewayRelaySocketConnection {
  readonly accepted = {
    connectionId: "55555555-5555-4555-8555-555555555555",
    maxFrameBytes: 65_536,
    maxQueuedBytes: 131_072,
  };
  readonly sent: Uint8Array[] = [];
  readonly closeCalls: Array<{ readonly code: number; readonly reason: string }> = [];
  #message: ((frame: Uint8Array) => void) | null = null;
  #close: ((event: { readonly code: number; readonly reason: string }) => void) | null = null;
  #closed = false;

  async send(frame: Uint8Array): Promise<void> {
    this.sent.push(Uint8Array.from(frame));
  }

  onMessage(listener: (frame: Uint8Array) => void): () => void {
    this.#message = listener;
    return () => {
      if (this.#message === listener) this.#message = null;
    };
  }

  onClose(listener: (event: { readonly code: number; readonly reason: string }) => void): () => void {
    this.#close = listener;
    return () => {
      if (this.#close === listener) this.#close = null;
    };
  }

  async close(code = 1000, reason = "client_close"): Promise<void> {
    this.closeCalls.push({ code, reason });
    this.serverClose(code, reason);
  }

  serverClose(code = 4005, reason = "counterpart_offline"): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#close?.({ code, reason });
  }

  emitMessage(frame: Uint8Array): void {
    if (!this.#closed) this.#message?.(Uint8Array.from(frame));
  }
}

function relayNoiseSession(): GatewayNoiseSession {
  let closed = false;
  return {
    async seal(payload) {
      if (closed) throw new Error("relay_noise_closed");
      return Uint8Array.from([GATEWAY_PREFIX, ...payload]);
    },
    async open(frame) {
      if (closed) throw new Error("relay_noise_closed");
      if (frame.byteLength < 2 || frame[0] !== MOBILE_PREFIX) {
        throw new Error("relay_noise_invalid");
      }
      return Uint8Array.from(frame.subarray(1));
    },
    async close() {
      closed = true;
    },
  };
}

function relayNoiseEngine(): GatewayNoiseEngine {
  return {
    async startResponder(): Promise<GatewayNoiseHandshake> {
      const session = relayNoiseSession();
      return {
        async readInitiatorMessage(frame) {
          if (frame.byteLength === 0) throw new Error("relay_handshake_empty");
          return new Uint8Array();
        },
        async createResponderMessage() {
          return Uint8Array.of(0x02);
        },
        async finish() {
          return {
            handshakeHash: new Uint8Array(32),
            session,
          };
        },
        async abort() {
          await session.close();
        },
      };
    },
  };
}

function deviceFixture() {
  const signing = crypto.generateKeyPairSync("ed25519");
  const encryption = crypto.generateKeyPairSync("x25519");
  const bundle: DevicePublicBundle = {
    version: "device-public-bundle-v1",
    deviceId: DEVICE_ID,
    ed25519PublicKey: (signing.publicKey.export({ format: "jwk" }) as { x: string }).x,
    x25519PublicKey: (encryption.publicKey.export({ format: "jwk" }) as { x: string }).x,
    signingAlgorithm: "Ed25519",
    encryptionAlgorithm: "X25519",
    keyEpoch: 3,
    createdAt: RELAY_START - 500,
  };
  return { bundle, signingPrivateKey: signing.privateKey };
}

function relayPreamble(input: {
  readonly runtime: MobileGatewayRuntime;
  readonly device: DevicePublicBundle;
  readonly capabilitySetDigest: string;
  readonly bootstrapDigest: string;
}): Uint8Array {
  return encodeMobileNoisePreamble(
    {
      protocol: "Noise_IK_25519_ChaChaPoly_BLAKE2s",
      protocolVersion: 1,
      gatewayId: input.runtime.gateway.gatewayId,
      deviceId: input.device.deviceId,
      gatewayKeyEpoch: input.runtime.gateway.keyEpoch,
      deviceKeyEpoch: input.device.keyEpoch,
      capabilitySetDigest: Buffer.from(input.capabilitySetDigest, "hex"),
      route: { kind: "relay", routeId: ROUTE_ID },
      bootstrapDigest: Buffer.from(input.bootstrapDigest, "hex"),
      connectionNonce: Buffer.alloc(32, 0x61),
    },
    input.device,
  );
}

function mobileRelayFrame(message: unknown): Uint8Array {
  const plaintext = new TextEncoder().encode(JSON.stringify(message));
  const sealed = new Uint8Array(plaintext.byteLength + 1);
  sealed[0] = MOBILE_PREFIX;
  sealed.set(plaintext, 1);
  return encodeRelayP2pSignalingEnvelope("mobile", sealed);
}

function decodeGatewayRelayFrame(frame: Uint8Array): Record<string, unknown> | null {
  if (!looksLikeRelayP2pSignalingFrame(frame)) return null;
  const decoded = decodeRelayP2pSignalingFrame(frame);
  assert.equal(decoded.kind, "envelope");
  if (decoded.kind !== "envelope") return null;
  assert.equal(decoded.role, "gateway");
  const sealed = Buffer.from(decoded.payload);
  assert.equal(sealed[0], GATEWAY_PREFIX);
  return JSON.parse(sealed.subarray(1).toString("utf8")) as Record<string, unknown>;
}

test("production Relay signaling issues tickets, opens attempts, routes offers, and renews leases", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec("PRAGMA foreign_keys = ON");
  const clock = { now: RELAY_START };
  const sockets: ManualRelaySocket[] = [];
  const socketFactory: GatewayRelaySocketFactory = {
    async open() {
      const socket = new ManualRelaySocket();
      sockets.push(socket);
      return socket;
    },
  };
  const manualRuntime = new ManualRuntime(
    makeSdp({
      type: "answer",
      iceUfrag: "answerUfrag",
      icePassword: "answerPassword12345",
      fingerprint: fingerprint(0xcd),
    }),
  );
  const p2pTimers = new ManualTimers();
  const p2pNoise = new MockNoiseEngine();
  let runtime!: MobileGatewayRuntime;
  try {
    runtime = createMobileGatewayRuntime({
      database,
      masterSecret: Buffer.alloc(32, 0x21),
      gatewayVersion: "0.1.73-test",
      enabled: true,
      now: () => clock.now,
      noiseEngine: relayNoiseEngine(),
      relaySocketFactory: socketFactory,
      relayRetryPolicy: { initialDelayMs: 5, maxDelayMs: 20 },
      p2p: {
        enabled: true,
        productionPolicy: {
          p2pPolicyRevision: 3,
          killGeneration: 2,
          leaseDurationMs: 30_000,
          maxSessionDurationMs: 120_000,
        },
        noiseEngine: p2pNoise,
        runtimeFactory: new ManualRuntimeFactory(manualRuntime),
        timers: p2pTimers,
      },
    });
    const device = deviceFixture();
    const grants: MobileGrant[] = [{
      capability: "sessions.read",
      resource: { kind: "gateway", id: runtime.gateway.gatewayId },
      constraints: {},
    }];
    const pairingCode = Buffer.alloc(32, 0x42).toString("base64url");
    const created = runtime.identityService.createPairingIntent({
      userId: OWNER,
      gatewayDisplayName: "Production P2P Gateway",
      gatewayPublicBundle: runtime.gateway.publicBundle,
      routes: [{ kind: "relay", origin: "wss://relay.example.test", routeId: ROUTE_ID }],
      requestedGrants: grants,
      pairingCode,
      ttlMs: 5 * 60_000,
    });
    assert.equal(created.ok, true);
    if (!created.ok) throw new Error("pairing intent creation failed");
    await waitFor(() => sockets.length === 1, "Gateway Relay join");
    const socket = sockets[0]!;
    const bootstrapDigest = mobilePairingBootstrapDigest(created.value.bootstrap);

    const nonce = Buffer.alloc(32, 7).toString("base64url");
    const transcript = buildMobilePairingTranscript({
      gatewayId: created.value.gatewayId,
      gatewayFingerprint: created.value.gatewayFingerprint,
      intentId: created.value.intentId,
      pairingCodeHash: hashMobilePairingCode(pairingCode),
      deviceBundle: device.bundle,
      deviceFingerprint: deviceKeyFingerprint(device.bundle),
      grants,
      nonce,
      issuedAt: RELAY_START,
    });
    const redeemed = runtime.identityService.redeemPairingRequest({
      requestId: REQUEST_ID,
      bootstrap: created.value.bootstrap,
      devicePublicBundle: device.bundle,
      platform: "android",
      displayLabel: "Production Phone",
      requestedGrants: grants,
      nonce,
      issuedAt: RELAY_START,
      signature: crypto.sign(null, transcript, device.signingPrivateKey).toString("base64url"),
    });
    assert.equal(redeemed.ok, true);
    const approved = runtime.identityService.approvePairingRequest({
      requestId: REQUEST_ID,
      actorUserId: OWNER,
      approvedGrants: grants,
    });
    assert.equal(approved.ok, true);
    const capabilitySetDigest = mobileGrantSetDigest(grants);

    socket.emitMessage(relayPreamble({
      runtime,
      device: device.bundle,
      capabilitySetDigest,
      bootstrapDigest,
    }));
    socket.emitMessage(Uint8Array.of(0x01));
    await waitFor(
      () => runtime.relayIngress.inspectP2pRoute(
        ROUTE_ID,
        DEVICE_ID,
        socket.accepted.connectionId,
      ) !== null,
      "Relay Noise session transition",
    );
    clock.now = NOW;
    const pendingMessages: Record<string, unknown>[] = [];
    const drainGatewayMessages = () => {
      for (const frame of socket.sent.splice(0)) {
        const decoded = decodeGatewayRelayFrame(frame);
        if (decoded) pendingMessages.push(decoded);
      }
    };
    const nextGatewayMessage = async (): Promise<Record<string, unknown>> => {
      await waitFor(
        () => {
          drainGatewayMessages();
          return pendingMessages.length > 0;
        },
        "gateway P2P signaling message",
      );
      return pendingMessages.shift()!;
    };
    drainGatewayMessages();

    const malformed = new Uint8Array([
      MOBILE_PREFIX,
      ...new TextEncoder().encode("{not-json"),
    ]);
    socket.emitMessage(encodeRelayP2pSignalingEnvelope("mobile", malformed));
    assert.deepEqual(await nextGatewayMessage(), {
      v: 1,
      op: "p2p.error",
      code: "p2p_invalid_request",
    });

    socket.emitMessage(mobileRelayFrame({ v: 1, op: "p2p.ticket.request" }));
    const ticketMessage = await nextGatewayMessage();
    assert.equal(ticketMessage.op, "p2p.ticket.issued");
    const ticket = ticketMessage.ticket as Parameters<typeof verifyCandidateTicketSignature>[0];
    assert.equal(ticket.gatewayId, runtime.gateway.gatewayId);
    assert.equal(ticket.deviceId, DEVICE_ID);
    assert.equal(ticket.routeGeneration, 1);
    assert.equal(ticket.grantRevision, 1);
    assert.equal(ticket.capabilitySetDigest, capabilitySetDigest);
    assert.equal(ticket.bootstrapDigest, bootstrapDigest);
    assert.equal(
      verifyCandidateTicketSignature(
        ticket,
        encodeCandidateTicketDigestInput(ticket),
        Buffer.from(runtime.gateway.publicBundle.ed25519PublicKey, "base64url"),
      ),
      true,
    );
    assert.equal(runtime.p2p?.stats().attempts, 1);

    socket.emitMessage(mobileRelayFrame({
      v: 1,
      op: "p2p.lease.renew",
      p2pSessionId: "99999999-9999-4999-8999-999999999999",
    }));
    const unknownSession = await nextGatewayMessage();
    assert.deepEqual(unknownSession, {
      v: 1,
      op: "p2p.error",
      code: "p2p_session_not_found",
      p2pSessionId: "99999999-9999-4999-8999-999999999999",
    });

    const offer = offerDescriptionFromSdp(
      makeSdp({
        type: "offer",
        iceUfrag: "offerUfrag",
        icePassword: "offerPassword123456",
        fingerprint: fingerprint(0xab),
      }),
      ticket.candidatePolicy,
    );
    const phase = createPhaseBindingMaterial(ticket, offer);
    const offerEnvelope = parseSignalingEnvelope({
      v: 1,
      type: "offer",
      p2pSessionId: ticket.p2pSessionId,
      senderRole: "mobile",
      seq: 1,
      nonce: "11".repeat(32),
      sentAt: clock.now,
      expiresAt: ticket.expiresAt,
      sessionScopeDigest: phase.sessionScopeDigest,
      signalingBindingDigest: phase.signalingBindingDigest,
      offerDigest: phase.offerDigest,
      webrtcDescription: offer,
    });
    socket.emitMessage(mobileRelayFrame(offerEnvelope));
    const answerMessage = await nextGatewayMessage();
    assert.equal(answerMessage.type, "answer");
    const answer = parseSignalingEnvelope(answerMessage);
    assert.equal(answer.type, "answer");
    const answerEnvelope = answer as AnswerSignalingEnvelope;
    const finalMaterial = createFinalBindingMaterial(
      phase,
      answerEnvelope.webrtcDescription,
      PRIMARY_TRANSPORT_PROFILE,
    );
    verifySignalingEnvelope(
      answerEnvelope,
      finalMaterial,
      ticket,
      gatewayP2pSha256,
      clock.now,
    );
    const peer = manualRuntime.peers[0];
    assert.ok(peer);
    const dataChannel = new ManualDataChannel();
    peer.emitDataChannel(dataChannel);
    dataChannel.emitOpen();
    dataChannel.emitMessage(Buffer.from([0x01]));
    await waitFor(
      () => runtime.p2p?.stats().activeSessions === 1,
      "P2P Noise authentication",
    );
    const initialLeaseMessage = await nextGatewayMessage();
    const initialLease = parseLeaseReport(initialLeaseMessage);
    verifyLeaseReport(initialLease, ticket, finalMaterial, clock.now);
    assert.deepEqual(initialLease, {
      v: 1,
      p2pSessionId: ticket.p2pSessionId,
      routeGeneration: ticket.routeGeneration,
      grantRevision: ticket.grantRevision,
      p2pPolicyRevision: ticket.p2pPolicyRevision,
      killGeneration: ticket.killGeneration,
      p2pBindingDigest: finalMaterial.p2pBindingDigest,
      sessionStartedAt: ticket.issuedAt,
      issuedAt: NOW,
      expiresAt: NOW + 30_000,
      absoluteExpiresAt: NOW + 120_000,
    });
    assert.throws(
      () => parseLeaseReport({ ...initialLease, op: "p2p.lease" }),
      (error: unknown) => (error as { readonly code?: string }).code === "unknown_field",
    );
    assert.throws(
      () =>
        verifyLeaseReport(
          parseLeaseReport({
            ...initialLease,
            killGeneration: initialLease.killGeneration + 1,
          }),
          ticket,
          finalMaterial,
          clock.now,
        ),
      (error: unknown) => (error as { readonly code?: string }).code === "digest_mismatch",
    );

    p2pTimers.advance(1);
    const endOfCandidatesMessage = await nextGatewayMessage();
    assert.equal(endOfCandidatesMessage.type, "end-of-candidates");

    clock.now = NOW + 15_000;
    p2pTimers.advance(14_999);
    const renewedLeaseMessage = await nextGatewayMessage();
    const renewedLease = parseLeaseReport(renewedLeaseMessage);
    verifyLeaseReport(renewedLease, ticket, finalMaterial, clock.now);
    assert.equal(renewedLease.sessionStartedAt, ticket.issuedAt);
    assert.equal(renewedLease.issuedAt, NOW + 15_000);
    assert.equal(renewedLease.expiresAt, NOW + 45_000);
    assert.equal(renewedLease.absoluteExpiresAt, NOW + 120_000);

    dataChannel.emitError("datachannel_failure");
    const terminalError = await nextGatewayMessage();
    assert.deepEqual(terminalError, {
      v: 1,
      op: "p2p.error",
      p2pSessionId: ticket.p2pSessionId,
      code: "p2p_webrtc_failed",
    });
    await waitFor(
      () => runtime.p2p?.stats().activeSessions === 0,
      "DataChannel failure cleanup",
    );

    socket.serverClose();
    await waitFor(() => p2pNoise.sessions[0]?.closed === true, "Relay close P2P cleanup");
    assert.equal(p2pTimers.activeCount(), 0);
  } finally {
    await runtime?.close().catch(() => {});
    database.close();
  }
});

test("production runtime refuses P2P while the mobile protocol is disabled", async () => {
  const database = new DatabaseSync(":memory:");
  try {
    assert.throws(
      () =>
        createMobileGatewayRuntime({
          database,
          masterSecret: Buffer.alloc(32, 1),
          gatewayVersion: "0.1.73-test",
          enabled: false,
          noiseEngine: relayNoiseEngine(),
          p2p: {
            enabled: true,
            productionPolicy: {
              p2pPolicyRevision: 1,
              killGeneration: 0,
              leaseDurationMs: 30_000,
              maxSessionDurationMs: 60_000,
            },
            noiseEngine: new MockNoiseEngine(),
          },
        }),
      /gateway_p2p_requires_mobile_protocol/u,
    );
  } finally {
    database.close();
  }
});
