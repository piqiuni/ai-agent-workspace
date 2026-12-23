import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import {
  encodeLengthPrefixedMessage,
  stringifyJson,
  validateWelcome,
  type JsonValue,
  type ProtocolMessage,
} from "@sovrel/mobile-contracts";
import {
  FragmentReassembler,
  P2P_WIRE_VERSION,
  PRIMARY_TRANSPORT_PROFILE,
  deriveCommitTokenDigest,
  parseSignalingEnvelope,
  planFragments,
  verifySignalingEnvelope,
  deriveCandidateEnvelopeDigest,
  type CandidateDescriptor,
  type CandidateEnvelope,
} from "@sovrel/p2p-transport";

import { GatewayP2pAdapter } from "../src/mobile/p2p/adapter.js";
import {
  createFinalBindingMaterial,
  createPhaseBindingMaterial,
  gatewayP2pSha256,
  sha256Hex,
  verifyCandidateTicketSignature,
} from "../src/mobile/p2p/binding.js";
import {
  createNodeDataChannelRuntime,
} from "../src/mobile/p2p/nodeRuntime.js";
import {
  parseCandidateLine,
  offerDescriptionFromSdp,
  toCandidateLine,
} from "../src/mobile/p2p/sdp.js";
import {
  createMobileProtocolConnection,
  MobileProtocolRegistry,
} from "../src/mobile/protocol/index.js";
import { InMemoryOperationLedger } from "../src/mobile/protocol/operationLedger.js";
import type {
  GatewayP2pAuthoritySnapshot,
  GatewayP2pAttemptHandle,
  GatewayP2pDataChannel,
  GatewayP2pRtcConfig,
} from "../src/mobile/p2p/types.js";
import {
  MockNoiseEngine,
  MockNoiseSession,
  deferred,
  makeAuthority,
  makeProjection,
  makeTicketFixture,
  waitFor,
} from "./p2p-test-helpers.js";

interface NativeDataChannel {
  onOpen(callback: () => void): void;
  onClosed(callback: () => void): void;
  onMessage(callback: (message: string | Buffer | ArrayBuffer) => void): void;
  onError(callback: (error: string) => void): void;
  sendMessageBinary(data: Buffer | Uint8Array): boolean;
  close(): void;
  isOpen(): boolean;
  maxMessageSize(): number;
}

interface NativePeerConnection {
  onLocalDescription(callback: (sdp: string, type: string) => void): void;
  onLocalCandidate(callback: (candidate: string, mid: string) => void): void;
  onDataChannel(callback: (channel: NativeDataChannel) => void): void;
  onIceStateChange(callback: (state: string) => void): void;
  onGatheringStateChange(callback: (state: string) => void): void;
  onStateChange(callback: (state: string) => void): void;
  setLocalDescription(type?: "offer" | "answer"): void;
  setRemoteDescription(sdp: string, type: "offer" | "answer"): void;
  addRemoteCandidate(candidate: string, mid: string): void;
  createDataChannel(
    label: string,
    options?: { ordered?: boolean; unordered?: boolean },
  ): NativeDataChannel;
  close(): void;
}

interface NativeModule {
  PeerConnection: new (name: string, config: GatewayP2pRtcConfig) => NativePeerConnection;
  cleanup(): void;
}

const nativeModule = createRequire(import.meta.url)("node-datachannel") as NativeModule;

function uuidFromCounter(counter: number): string {
  const hex = counter.toString(16).padStart(12, "0");
  return `10000000-0000-4000-8000-${hex}`;
}

test(
  "production node-datachannel runtime without options rejects a real channel reliability proof",
  { timeout: 20_000 },
  async () => {
    const config: GatewayP2pRtcConfig = {
      iceServers: [],
      enableIceTcp: false,
      disableAutoNegotiation: true,
      forceMediaTransport: false,
      iceTransportPolicy: "all",
      maxMessageSize: 262_144,
      disableFingerprintVerification: false,
      disableAutoGathering: false,
    };
    const runtime = createNodeDataChannelRuntime();
    const answerer = runtime.createPeerConnection("production-answerer", config);
    const offerer = new nativeModule.PeerConnection("production-offerer", config);
    const localChannel = offerer.createDataChannel("sovrel-p2p-v1", { ordered: true });
    const offerDescription = deferred<string>();
    const answerDescription = deferred<string>();
    const offerGathered = deferred<void>();
    const answerGathered = deferred<void>();
    const remoteChannel = deferred<GatewayP2pDataChannel>();
    const offererCandidates: Array<{ readonly candidate: string; readonly mid: string }> = [];
    const answererCandidates: Array<{ readonly candidate: string; readonly mid: string }> = [];
    localChannel.onOpen(() => {});
    localChannel.onClosed(() => {});
    localChannel.onError(() => {});
    localChannel.onMessage(() => {});
    try {
      offerer.onLocalDescription((sdp, type) => {
        if (type === "offer") offerDescription.resolve(sdp);
      });
      answerer.onLocalDescription((sdp, type) => {
        if (type === "answer") answerDescription.resolve(sdp);
      });
      offerer.onGatheringStateChange((state) => {
        if (state === "complete") offerGathered.resolve();
      });
      answerer.onGatheringStateChange((state) => {
        if (state === "complete") answerGathered.resolve();
      });
      offerer.onLocalCandidate((candidate, mid) => {
        offererCandidates.push({ candidate, mid });
      });
      answerer.onLocalCandidate((candidate, mid) => {
        answererCandidates.push({ candidate, mid });
      });
      offerer.onIceStateChange(() => {});
      answerer.onIceStateChange(() => {});
      offerer.onStateChange(() => {});
      answerer.onStateChange(() => {});
      answerer.onDataChannel((channel) => remoteChannel.resolve(channel));
      offerer.setLocalDescription("offer");
      const offerSdp = await offerDescription.promise;
      answerer.setRemoteDescription(offerSdp, "offer");
      answerer.setLocalDescription("answer");
      const [answerSdp] = await Promise.all([
        answerDescription.promise,
        answerGathered.promise,
      ]);
      offerer.setRemoteDescription(answerSdp, "answer");
      await offerGathered.promise;
      for (const candidate of offererCandidates) {
        answerer.addRemoteCandidate(candidate.candidate, candidate.mid);
      }
      for (const candidate of answererCandidates) {
        offerer.addRemoteCandidate(candidate.candidate, candidate.mid);
      }
      const channel = await Promise.race([
        remoteChannel.promise,
        new Promise<never>((_, reject) => {
          const timer = setTimeout(() => reject(new Error("production channel timeout")), 5_000);
          timer.unref?.();
        }),
      ]);
      assert.equal(channel.getLabel(), "sovrel-p2p-v1");
      assert.equal(channel.getProtocol(), "");
      assert.ok(channel.maxMessageSize() >= 262_144);
      assert.equal(channel.getReliability?.(), null);
      channel.close();
    } finally {
      localChannel.close();
      answerer.close();
      offerer.close();
      runtime.cleanup?.();
    }
  },
);

test(
  "controlled-peer loopback uses a test attestation; production remains fail-closed",
  { timeout: 20_000 },
  async () => {
    const fixture = makeTicketFixture();
    const ticket = fixture.ticket;
    const clock = { now: fixture.issuedAt };
    const runtime = createNodeDataChannelRuntime({
      controlledPeerReliabilityVerifier: (channel) =>
        channel.getLabel() === PRIMARY_TRANSPORT_PROFILE.dataChannelLabel &&
        channel.getProtocol() === "" &&
        channel.maxMessageSize() >= PRIMARY_TRANSPORT_PROFILE.maxMessageSize
          ? { ordered: true, reliable: true }
          : null,
    });
    const noise = new MockNoiseEngine();
    const registry = new MobileProtocolRegistry();
    registry.declareCapability({ id: "p2p.echo", revision: 1, support: "supported" });
    registry.registerMethod({
      capabilityId: "p2p.echo",
      name: "p2p.echo.read",
      revision: 1,
      safety: "read",
      handler: async (params) => ({
        data: "x".repeat(10_000),
        marker: params.marker ?? "",
      }),
    });
    let protocolUuid = 100;
    let authority: GatewayP2pAuthoritySnapshot = makeAuthority(fixture);
    const adapter = new GatewayP2pAdapter({
      enabled: true,
      now: () => clock.now,
      runtimeFactory: { create: () => runtime },
      noiseEngine: noise,
      verifyTicket: (candidate, canonicalBytes) =>
        verifyCandidateTicketSignature(
          candidate,
          canonicalBytes,
          fixture.gatewayEdPublicKey,
        ),
      authorize: async () => authority,
      createProtocolConnection: (input) =>
        createMobileProtocolConnection({
          enabled: true,
          send: input.send,
          auth: input.auth,
          gatewayId: fixture.ticket.gatewayId,
          gatewayVersion: "0.1.73",
          registry,
          operationLedger: new InMemoryOperationLedger({ now: () => clock.now }),
          now: () => clock.now,
          randomUUID: () => uuidFromCounter(protocolUuid++),
        }),
      classifyRequest: (auth, method) =>
        registry.resolve(auth).methods.get(method)?.registration.safety ?? null,
      gatewayX25519PrivateKey: () => Uint8Array.from(Buffer.alloc(32, 0x66)),
    });

    const mobileConfig: GatewayP2pRtcConfig = {
      iceServers: [],
      enableIceTcp: false,
      disableAutoNegotiation: true,
      forceMediaTransport: false,
      iceTransportPolicy: "all",
      maxMessageSize: 262_144,
      disableFingerprintVerification: false,
      disableAutoGathering: false,
    };
    const mobilePc = new nativeModule.PeerConnection("mobile-loopback", mobileConfig);
    const mobileChannel = mobilePc.createDataChannel("sovrel-p2p-v1", { ordered: true });
    const mobileSession = new MockNoiseSession(1);
    const mobileReassembler = new FragmentReassembler({
      verifyLogicalMessageSha256: (message, expected) => sha256Hex(message) === expected,
    });
    const mobileMessages: ProtocolMessage[] = [];
    const mobileCandidates: CandidateDescriptor[] = [];
    let mobileOfferMid = "0";
    let mobileAnswerReady = false;
    let mobileChannelOpen = false;
    let mobileGatheringComplete = false;
    let mobileCandidatesSent = false;
    let handshakeResponseSeen = false;
    let handle: GatewayP2pAttemptHandle | null = null;
    let answerSdp = "";
    let finalMaterial: ReturnType<typeof createFinalBindingMaterial> | null = null;
    let gatewayCandidateCount = 0;
    const gatewayCandidates: CandidateDescriptor[] = [];
    const opaqueLengths: number[] = [];
    let flowFailure: unknown = null;
    let mobileCandidateSeq = 2;
    let mobileMessageSeq = 1;
    const failFlow = (error: unknown) => {
      if (flowFailure === null) flowFailure = error;
      try {
        mobileChannel.close();
      } catch {
        /* already closed */
      }
      try {
        mobilePc.close();
      } catch {
        /* already closed */
      }
    };
    const waitHealthy = async (predicate: () => boolean, label: string) =>
      waitFor(() => {
        if (flowFailure !== null) throw flowFailure;
        return predicate();
      }, label);

    async function sendMobileLogical(message: ProtocolMessage): Promise<void> {
      const json = stringifyJson(JSON.parse(JSON.stringify(message)) as JsonValue);
      const logical = encodeLengthPrefixedMessage(new TextEncoder().encode(json));
      const fragments = planFragments(
        "json",
        mobileMessageSeq,
        logical,
        sha256Hex(logical),
      );
      mobileMessageSeq += 1;
      for (const fragment of fragments) {
        const frame = await mobileSession.seal(fragment.bytes);
        assert.equal(mobileChannel.sendMessageBinary(Buffer.from(frame)), true);
      }
    }

    async function sendMobileBinary(payload: Uint8Array): Promise<void> {
      const fragments = planFragments(
        "binary",
        mobileMessageSeq,
        payload,
        sha256Hex(payload),
      );
      mobileMessageSeq += 1;
      for (const fragment of fragments) {
        const frame = await mobileSession.seal(fragment.bytes);
        assert.equal(mobileChannel.sendMessageBinary(Buffer.from(frame)), true);
      }
    }

    async function flushMobileCandidates(): Promise<void> {
      if (
        !handle ||
        !finalMaterial ||
        !mobileAnswerReady ||
        !mobileGatheringComplete ||
        mobileCandidatesSent
      ) {
        return;
      }
      mobileCandidatesSent = true;
      if (mobileCandidates.length === 0) return;
      const batch = parseSignalingEnvelope({
        v: P2P_WIRE_VERSION,
        type: "candidate-batch",
        p2pSessionId: ticket.p2pSessionId,
        senderRole: "mobile",
        seq: mobileCandidateSeq,
        nonce: Buffer.alloc(32, 0x80 + mobileCandidateSeq).toString("hex"),
        sentAt: clock.now,
        expiresAt: ticket.expiresAt,
        sessionScopeDigest: finalMaterial.sessionScopeDigest,
        signalingBindingDigest: finalMaterial.signalingBindingDigest,
        p2pBindingDigest: finalMaterial.p2pBindingDigest,
        candidates: mobileCandidates.map((candidate, index) => {
          const unsigned = {
            v: P2P_WIRE_VERSION,
            p2pSessionId: ticket.p2pSessionId,
            senderRole: "mobile" as const,
            sessionScopeDigest: finalMaterial!.sessionScopeDigest,
            signalingBindingDigest: finalMaterial!.signalingBindingDigest,
            p2pBindingDigest: finalMaterial!.p2pBindingDigest,
            candidateIndex: index,
            candidate,
            candidateDigest: "",
          } satisfies CandidateEnvelope;
          return {
            ...unsigned,
            candidateDigest: deriveCandidateEnvelopeDigest(unsigned, gatewayP2pSha256),
          };
        }),
      });
      await handle.acceptCandidateBatch(batch);
      mobileCandidateSeq += 1;
      const end = parseSignalingEnvelope({
        v: P2P_WIRE_VERSION,
        type: "end-of-candidates",
        p2pSessionId: ticket.p2pSessionId,
        senderRole: "mobile",
        seq: mobileCandidateSeq,
        nonce: Buffer.alloc(32, 0x90 + mobileCandidateSeq).toString("hex"),
        sentAt: clock.now,
        expiresAt: ticket.expiresAt,
        sessionScopeDigest: finalMaterial.sessionScopeDigest,
        signalingBindingDigest: finalMaterial.signalingBindingDigest,
        p2pBindingDigest: finalMaterial.p2pBindingDigest,
        candidateCount: mobileCandidates.length,
      });
      await handle.acceptEndOfCandidates(end);
      mobileCandidateSeq += 1;
    }

    mobileChannel.onMessage((message) => {
      try {
        const bytes = Buffer.from(message as Buffer);
        if (!handshakeResponseSeen) {
          assert.ok(bytes.byteLength <= 4_096);
          handshakeResponseSeen = true;
          void sendMobileLogical({
            v: 1,
            type: "hello",
            clientRequestId: "11111111-1111-4111-8111-111111111111",
            protocolVersions: [1],
            client: { platform: "ios", appVersion: "1.0.0" },
          });
          return;
        }
        void (async () => {
          const plaintext = await mobileSession.open(bytes);
          const message = mobileReassembler.push(plaintext);
          if (!message) return;
          const parsed = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(message.logicalMessage.subarray(4)),
          ) as ProtocolMessage;
          mobileMessages.push(parsed);
        })().catch((error) => {
          failFlow(error);
        });
      } catch (error) {
        failFlow(error);
      }
    });
    mobileChannel.onOpen(() => {
      mobileChannelOpen = true;
      assert.equal(mobileChannel.sendMessageBinary(Buffer.from([0x01])), true);
    });
    mobileChannel.onError((error) => {
      failFlow(new Error(`mobile DataChannel error: ${error}`));
    });
    mobilePc.onLocalCandidate((candidate, mid) => {
      if (mid !== mobileOfferMid) return;
      const parsed = parseCandidateLine(candidate);
      if (parsed.transport !== "udp" || parsed.type !== "host") return;
      mobileCandidates.push(parsed);
    });
    mobilePc.onGatheringStateChange((state) => {
      if (state !== "complete") return;
      mobileGatheringComplete = true;
      void flushMobileCandidates().catch(failFlow);
    });
    mobilePc.onLocalDescription((sdp, type) => {
      if (type !== "offer") return;
      void (async () => {
        const offerDescription = offerDescriptionFromSdp(sdp, ticket.candidatePolicy);
        const phase = createPhaseBindingMaterial(ticket, offerDescription);
        const offerEnvelope = parseSignalingEnvelope({
          v: P2P_WIRE_VERSION,
          type: "offer",
          p2pSessionId: ticket.p2pSessionId,
          senderRole: "mobile",
          seq: 1,
          nonce: Buffer.alloc(32, 0x41).toString("hex"),
          sentAt: clock.now,
          expiresAt: ticket.expiresAt,
          sessionScopeDigest: phase.sessionScopeDigest,
          signalingBindingDigest: phase.signalingBindingDigest,
          offerDigest: phase.offerDigest,
          webrtcDescription: offerDescription,
        });
        handle = await adapter.openAttempt({
          projection: makeProjection(fixture),
          callbacks: {
            onOpaqueLogicalMessage: (message) => {
              opaqueLengths.push(message.logicalMessage.byteLength);
            },
            onSignalingEnvelope: async (envelope) => {
              if (envelope.type === "candidate-batch") {
                gatewayCandidateCount += envelope.candidates.length;
                for (const candidate of envelope.candidates) {
                  if (mobileAnswerReady) {
                    mobilePc.addRemoteCandidate(
                      toCandidateLine(candidate.candidate),
                      mobileOfferMid,
                    );
                  } else {
                    gatewayCandidates.push(candidate.candidate);
                  }
                }
              }
            },
          },
        });
        const answer = await handle.acceptOffer(offerEnvelope);
        answerSdp = answer.webrtcDescription.sdp;
        finalMaterial = createFinalBindingMaterial(
          phase,
          answer.webrtcDescription,
          PRIMARY_TRANSPORT_PROFILE,
        );
        verifySignalingEnvelope(
          answer,
          finalMaterial,
          ticket,
          gatewayP2pSha256,
          clock.now,
        );
        mobilePc.setRemoteDescription(answerSdp, "answer");
        for (const candidate of gatewayCandidates) {
          mobilePc.addRemoteCandidate(toCandidateLine(candidate), mobileOfferMid);
        }
        mobileAnswerReady = true;
        await flushMobileCandidates();
      })().catch((error) => {
        failFlow(error);
      });
    });
    mobilePc.onIceStateChange((state) => {
      if (state === "failed") failFlow(new Error("mobile ICE failed"));
    });

    try {
      mobilePc.setLocalDescription("offer");
      await waitHealthy(() => handle !== null && finalMaterial !== null, "Gateway answer");
      await waitHealthy(() => mobileChannelOpen, "mobile DataChannel open");
      await waitHealthy(() => mobileMessages.some((message) => message.type === "welcome"), "welcome");
      const welcome = mobileMessages.find((message) => message.type === "welcome")!;
      assert.equal(validateWelcome(welcome).ok, true);
      const activeHandle = handle as GatewayP2pAttemptHandle | null;
      const activeMaterial = finalMaterial as ReturnType<typeof createFinalBindingMaterial> | null;
      assert.ok(activeHandle && activeMaterial);
      const commitTokenDigest = deriveCommitTokenDigest(
        {
          p2pSessionId: ticket.p2pSessionId,
          connectionEpoch: 1,
          routeGeneration: ticket.routeGeneration,
          p2pBindingDigest: activeMaterial.p2pBindingDigest,
          writeFenceGeneration: 1,
        },
        gatewayP2pSha256,
      );
      await activeHandle.acceptConfirm(
        parseSignalingEnvelope({
          v: P2P_WIRE_VERSION,
          type: "confirm",
          p2pSessionId: ticket.p2pSessionId,
          senderRole: "mobile",
          seq: mobileCandidateSeq,
          nonce: Buffer.alloc(32, 0x91).toString("hex"),
          sentAt: clock.now,
          expiresAt: ticket.expiresAt,
          sessionScopeDigest: activeMaterial.sessionScopeDigest,
          signalingBindingDigest: activeMaterial.signalingBindingDigest,
          p2pBindingDigest: activeMaterial.p2pBindingDigest,
          connectionEpoch: 1,
          commitTokenDigest,
        }),
        { writeFenceGeneration: 1 },
      );

      await sendMobileLogical({
        v: 1,
        type: "request",
        requestId: "22222222-2222-4222-8222-222222222222",
        method: "p2p.echo.read",
        params: { marker: "loopback" },
      });
      await waitHealthy(
        () => mobileMessages.some((message) => message.type === "response"),
        "echo response",
      );
      const response = mobileMessages.find((message) => message.type === "response");
      assert.ok(response && response.type === "response" && response.ok);
      assert.equal((response.result as { readonly data: string }).data.length, 10_000);
      assert.equal((response.result as { readonly marker: string }).marker, "loopback");
      const opaque = new Uint8Array(200_000);
      for (let index = 0; index < opaque.byteLength; index += 1) {
        opaque[index] = index & 0xff;
      }
      await sendMobileBinary(opaque);
      await waitHealthy(() => opaqueLengths.length === 1, "opaque loopback reassembly");
      assert.equal(opaqueLengths[0], 200_000);
      assert.equal(gatewayCandidateCount > 0, true);
      assert.equal(noise.starts.length, 1);
      assert.equal(handle!.getSnapshot().authState, "authenticated");
    } finally {
      mobileChannel.close();
      mobilePc.close();
      const activeHandle = handle as GatewayP2pAttemptHandle | null;
      if (activeHandle) await activeHandle.close("normal").catch(() => {});
      await adapter.close().catch(() => {});
    }
  },
);

