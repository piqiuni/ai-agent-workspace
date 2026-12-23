import {
  PRIMARY_TRANSPORT_PROFILE,
  assertCandidatePolicyMatchesTicket,
  type AnswerSignalingEnvelope,
  type CandidateTicket,
  type CloseReason,
  type P2pBindingMaterial,
  type Sha256Hex,
  type SignalingEnvelope,
  type SignalingPhaseBindingMaterial,
} from "@sovrel/p2p-transport";

import {
  assertGatewayP2pAuthorityContinuity,
  assertGatewayP2pAuthorityMatches,
  assertNoGatewayP2pWriteHazard,
} from "./authority.js";
import {
  createFinalBindingMaterial,
  createPhaseBindingMaterial,
  randomNonceHex,
} from "./binding.js";
import {
  GatewayP2pError,
  errorCodeForCloseReason,
  gatewayP2pCleanError,
  gatewayP2pCloseReasonForError,
  normalizeGatewayP2pError,
} from "./errors.js";
import { resolveGatewayP2pRtcConfig } from "./ice.js";
import { GatewayP2pLeaseController } from "./lease.js";
import { GatewayP2pSignalingReplay } from "./replay.js";
import { GatewayP2pPeerLifecycle } from "./attemptPeer.js";
import { GatewayP2pProtocolBridge } from "./attemptProtocol.js";
import { GatewayP2pAttemptSignaling } from "./attemptSignaling.js";
import { finalizeGatewayP2pAttempt } from "./attemptClose.js";
import {
  answerDescriptionFromSdp,
  assertCandidateAllowed,
  assertDescriptionMatchesSdp,
  parseCandidateLine,
  parseGatewayP2pSdp,
  toCandidateLine,
} from "./sdp.js";
import {
  assertSignalingSender,
  createGatewayAnswerEnvelope,
  parseGatewayP2pSignaling,
  requireSignalingType,
  verifyGatewayP2pSignaling,
} from "./signaling.js";
import { scheduleGatewayP2pTimeout } from "./timers.js";
import type {
  GatewayP2pAttemptCallbacks,
  GatewayP2pAttemptContext,
  GatewayP2pAttemptHandle,
  GatewayP2pAttemptInitialize,
  GatewayP2pAttemptSnapshot,
  GatewayP2pAuthState,
  GatewayP2pAuthoritySnapshot,
  GatewayP2pCandidateState,
  GatewayP2pCleanupState,
  GatewayP2pConfirmResult,
  GatewayP2pDataChannelState,
  GatewayP2pIceState,
  GatewayP2pNoiseSession,
  GatewayP2pWriteSnapshot,
  GatewayP2pWriteStatePart,
} from "./types.js";

export class GatewayP2pAttempt implements GatewayP2pAttemptHandle {
  readonly p2pSessionId: string;
  readonly #context: GatewayP2pAttemptContext;
  readonly #ticket: CandidateTicket;
  readonly #projection: GatewayP2pAttemptInitialize["projection"];
  readonly #scope: GatewayP2pAttemptInitialize["scope"];
  readonly #initialAuthority: GatewayP2pAuthoritySnapshot;
  readonly #callbacks: GatewayP2pAttemptCallbacks;
  readonly #signaling: GatewayP2pAttemptSignaling;
  readonly #protocol: GatewayP2pProtocolBridge;
  readonly #replay = new GatewayP2pSignalingReplay();
  readonly #lease: GatewayP2pLeaseController;
  #phase: import("./types.js").GatewayP2pAttemptPhase = "ticketed";
  #candidateState: GatewayP2pCandidateState = "not_requested";
  #iceState: GatewayP2pIceState = "not_started";
  #authState: GatewayP2pAuthState = "not_started";
  #dataChannelState: GatewayP2pDataChannelState = "not_created";
  #cleanupState: GatewayP2pCleanupState = "not_started";
  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | null = null;
  #confirmed = false;
  #confirmResult: GatewayP2pConfirmResult | null = null;
  #offerMid = "0";
  #peer: GatewayP2pPeerLifecycle | null = null;
  #offerCandidateCount = 0;
  #remoteCandidateIndexes = new Set<number>();
  #remoteEnded = false;
  #controlChain: Promise<void> = Promise.resolve();
  #cancelTicketTimer: (() => void) | null = null;
  #cancelGatherTimer: (() => void) | null = null;
  #gatheringCompleteSignaled = false;

  constructor(context: GatewayP2pAttemptContext, input: GatewayP2pAttemptInitialize) {
    this.#context = context;
    this.#ticket = input.ticket;
    this.#projection = input.projection;
    this.#scope = input.scope;
    this.#initialAuthority = input.initialAuthority;
    this.#callbacks = input.callbacks ?? {};
    this.p2pSessionId = input.ticket.p2pSessionId;
    assertGatewayP2pAuthorityMatches(
      input.initialAuthority,
      input.ticket,
      input.projection,
      this.#context.now(),
    );
    this.#lease = new GatewayP2pLeaseController({
      timers: this.#context.timers,
      now: this.#context.now,
      onExpired: () => {
        void this.#closeInternal(
          new GatewayP2pError("p2p_authorization_changed", "P2P lease expired"),
          "timeout",
        ).catch(() => {});
      },
    });
    this.#signaling = new GatewayP2pAttemptSignaling({
      ticket: input.ticket,
      now: this.#context.now,
      randomBytes: this.#context.randomBytes,
      fence: () => this.isOpen(),
      reserveOutbound: (envelope) => {
        this.#replay.claim(envelope);
      },
      ...(this.#callbacks.onSignalingEnvelope === undefined
        ? {}
        : { onEnvelope: this.#callbacks.onSignalingEnvelope }),
      onFlushError: (error) => {
        void this.#closeInternal(error, gatewayP2pCloseReasonForError(error)).catch(() => {});
      },
    });
    this.#protocol = new GatewayP2pProtocolBridge({
      deviceId: this.#ticket.deviceId,
      p2pSessionId: this.#ticket.p2pSessionId,
      createProtocolConnection: this.#context.createProtocolConnection,
      ...(this.#context.writeGate === undefined ? {} : { writeGate: this.#context.writeGate }),
      ...(this.#context.classifyRequest === undefined
        ? {}
        : { classifyRequest: this.#context.classifyRequest }),
      ...(this.#context.allowStagedRequest === undefined
        ? {}
        : { allowStagedRequest: this.#context.allowStagedRequest }),
      authorize: () => this.#authorize("final", this.#signaling.requireFinalMaterial()),
      sendLogical: async (kind, payload) => {
        const peer = this.#peer;
        if (!peer) {
          throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise session is not ready");
        }
        await peer.sendLogical(kind, payload);
      },
      isOpen: () => this.isOpen(),
      isConfirmed: () => this.#confirmed,
      ...(this.#callbacks.onOpaqueLogicalMessage === undefined
        ? {}
        : { onOpaqueLogicalMessage: this.#callbacks.onOpaqueLogicalMessage }),
    });
    this.#cancelTicketTimer = scheduleGatewayP2pTimeout(
      this.#context.timers,
      Math.max(1, input.ticket.expiresAt - this.#context.now()),
      () => {
        if (this.#authState === "authenticated") return;
        void this.#closeInternal(
          new GatewayP2pError("p2p_ticket_expired", "P2P ticket expired"),
          "timeout",
        ).catch(() => {});
      },
    );
  }

  get p2pBindingDigest(): Sha256Hex {
    return this.#signaling.requireFinalMaterial().p2pBindingDigest;
  }

  isOpen(): boolean {
    return !this.#closed && !this.#closing;
  }

  sessionExpiresAt(): number | null {
    return this.#authState === "authenticated" ? this.#lease.current?.expiresAt ?? null : null;
  }

  ticketExpiresAt(): number {
    return this.#ticket.expiresAt;
  }

  getSnapshot(): GatewayP2pAttemptSnapshot {
    const phaseMaterial = this.#signaling.phaseMaterial;
    const finalMaterial = this.#signaling.finalMaterial;
    return Object.freeze({
      v: 1 as const,
      p2pSessionId: this.#ticket.p2pSessionId,
      gatewayId: this.#ticket.gatewayId,
      deviceId: this.#ticket.deviceId,
      routeGeneration: this.#ticket.routeGeneration,
      grantRevision: this.#ticket.grantRevision,
      phase: this.#phase,
      candidateState: this.#candidateState,
      iceState: this.#iceState,
      authState: this.#authState,
      dataChannelState: this.#dataChannelState,
      cleanupState: this.#cleanupState,
      localCandidateCount: this.#signaling.localCandidateCount,
      remoteCandidateCount: this.#offerCandidateCount + this.#remoteCandidateIndexes.size,
      sessionScopeDigest: this.#scope.sessionScopeDigest,
      ...(phaseMaterial === null
        ? {}
        : { signalingBindingDigest: phaseMaterial.signalingBindingDigest }),
      ...(finalMaterial === null ? {} : { p2pBindingDigest: finalMaterial.p2pBindingDigest }),
      confirmed: this.#confirmed,
    });
  }

  getBindingMaterial(): P2pBindingMaterial {
    return this.#signaling.requireFinalMaterial();
  }

  getLeaseState(): import("./types.js").GatewayP2pLeaseState | null {
    return this.#lease.current;
  }

  inspectWriteState(): GatewayP2pWriteStatePart {
    return this.#protocol.inspectWriteState();
  }

  async renewAuthorization(): Promise<void> {
    await this.#serializeControl(async () => {
      this.#assertOpen();
      if (this.#authState !== "authenticated") {
        throw new GatewayP2pError("p2p_noise_protocol_error", "P2P session is not authenticated");
      }
      await this.#authorize("final", this.#signaling.requireFinalMaterial());
      this.#assertOpen();
    });
  }

  acceptOffer(input: unknown): Promise<AnswerSignalingEnvelope> {
    return this.#serializeControl(() => this.#acceptOffer(input));
  }

  acceptCandidateBatch(input: unknown): Promise<void> {
    return this.#serializeControl(() => this.#acceptCandidateBatch(input));
  }

  acceptEndOfCandidates(input: unknown): Promise<void> {
    return this.#serializeControl(() => this.#acceptEndOfCandidates(input));
  }

  acceptClose(input: unknown): Promise<void> {
    return this.#serializeControl(() => this.#acceptClose(input));
  }

  acceptConfirm(
    input: unknown,
    options: {
      readonly writeFenceGeneration?: number;
      readonly expectedCommitTokenDigest?: Sha256Hex;
    } = {},
  ): Promise<GatewayP2pConfirmResult> {
    return this.#serializeControl(() => this.#acceptConfirm(input, options));
  }

  drainLocalSignaling(): readonly SignalingEnvelope[] {
    return this.#signaling.drain();
  }

  async getWriteSafety(): Promise<GatewayP2pWriteSnapshot> {
    return this.#protocol.inspectWriteSafety();
  }

  async cancel(reason: CloseReason = "cancelled"): Promise<void> {
    await this.#closeInternal(
      new GatewayP2pError(errorCodeForCloseReason(reason), "P2P attempt cancelled"),
      reason,
      reason === "revoked",
    );
  }

  async close(reason: CloseReason = "normal"): Promise<void> {
    await this.#closeInternal(
      new GatewayP2pError(errorCodeForCloseReason(reason), "P2P session closed"),
      reason,
      reason === "revoked",
    );
  }

  async revoke(): Promise<void> {
    await this.cancel("revoked");
  }

  async #acceptOffer(input: unknown): Promise<AnswerSignalingEnvelope> {
    return this.#failClosed("p2p_offer_invalid", async () => {
      this.#assertOpen();
      const envelope = requireSignalingType(parseGatewayP2pSignaling(input), "offer");
      assertSignalingSender(envelope, "mobile");
      const offer = envelope.webrtcDescription;
      const existingPhase = this.#signaling.phaseMaterial;
      if (!existingPhase && this.#phase !== "ticketed") {
        throw new GatewayP2pError("p2p_offer_invalid", "An Offer was already accepted");
      }
      const phaseMaterial =
        existingPhase ?? createPhaseBindingMaterial(this.#ticket, offer);
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(envelope, phaseMaterial, this.#ticket, this.#context.now());
      assertCandidatePolicyMatchesTicket(offer.candidatePolicy, this.#ticket);
      const parsedOffer = parseGatewayP2pSdp(offer.sdp, "offer");
      assertDescriptionMatchesSdp(offer, parsedOffer);
      for (const candidate of parsedOffer.candidates) {
        assertCandidateAllowed(candidate, this.#ticket);
      }
      await this.#authorize("pre-answer", phaseMaterial);
      this.#assertOpen();
      const disposition = this.#replay.claim(envelope);
      if (disposition === "idempotent") {
        const answer = this.#signaling.answerEnvelope;
        if (!answer || !existingPhase) {
          throw new GatewayP2pError("p2p_offer_invalid", "Cached Offer result is unavailable");
        }
        return answer;
      }
      if (this.#phase !== "ticketed" || existingPhase) {
        throw new GatewayP2pError("p2p_offer_invalid", "An Offer was already accepted");
      }
      this.#assertTicketActive();
      this.#signaling.account(envelope, parsedOffer.candidates.length);
      this.#signaling.setPhaseMaterial(phaseMaterial);
      this.#offerMid = parsedOffer.mid;
      this.#offerCandidateCount = parsedOffer.candidates.length;
      this.#candidateState = "gathering";
      this.#iceState = "checking";
      const peer = new GatewayP2pPeerLifecycle({
        p2pSessionId: this.#ticket.p2pSessionId,
        runtime: this.#context.runtime,
        timers: this.#context.timers,
        noiseEngine: this.#context.noiseEngine,
        gatewayX25519PrivateKey: this.#context.gatewayX25519PrivateKey,
        authorizeFinal: () =>
          this.#authorize("final", this.#signaling.requireFinalMaterial()),
        getFinalMaterial: () => this.#signaling.requireFinalMaterial(),
        getNoiseBinding: () => {
          const binding = this.#signaling.noiseBinding;
          if (!binding) throw new GatewayP2pError("p2p_offer_invalid", "P2P binding is not ready");
          return binding;
        },
        onLocalCandidate: (candidate, mid) => this.#handleLocalCandidate(candidate, mid),
        onLocalCandidateError: (error) => {
          void this.#closeInternal(error, gatewayP2pCloseReasonForError(error)).catch(() => {});
        },
        onGatheringState: (state) => this.#handleGatheringState(state),
        onAuthenticated: async (auth, session) => {
          await this.#activateProtocol(auth, session);
        },
        onMessage: async (message) => {
          await this.#protocol.deliverLogicalMessage(message);
        },
        onFailure: (error) => {
          void this.#closeInternal(error, gatewayP2pCloseReasonForError(error)).catch(() => {});
        },
        onStateChange: (update) => this.#applyPeerState(update),
      });
      this.#peer = peer;
      this.#emitState();
      const rtcConfig = resolveGatewayP2pRtcConfig(
        this.#ticket,
        this.#context.stunServers,
        this.#context.stunAllowedHosts,
      );
      const answerSdp = await peer.acceptOffer({
        sdp: offer.sdp,
        mid: parsedOffer.mid,
        config: rtcConfig,
      });
      this.#assertOpen();
      const answer = answerDescriptionFromSdp(answerSdp, this.#ticket.candidatePolicy);
      assertCandidatePolicyMatchesTicket(answer.candidatePolicy, this.#ticket);
      const finalMaterial = createFinalBindingMaterial(
        phaseMaterial,
        answer,
        PRIMARY_TRANSPORT_PROFILE,
      );
      this.#assertTicketActive();
      const now = this.#context.now();
      const answerEnvelope = createGatewayAnswerEnvelope({
        ticket: this.#ticket,
        material: finalMaterial,
        answer,
        nonce: randomNonceHex(this.#context.randomBytes),
        sentAt: now,
        expiresAt: this.#ticket.expiresAt,
      });
      assertSignalingSender(answerEnvelope, "gateway");
      verifyGatewayP2pSignaling(answerEnvelope, finalMaterial, this.#ticket, now);
      this.#replay.claim(answerEnvelope);
      this.#signaling.account(answerEnvelope);
      await this.#authorize("final", finalMaterial);
      this.#assertOpen();
      this.#assertTicketActive();
      this.#signaling.setFinalMaterial(finalMaterial, answerEnvelope);
      this.#phase = "checking";
      this.#emitState();
      this.#signaling.queueFlush();
      return answerEnvelope;
    });
  }

  async #acceptCandidateBatch(input: unknown): Promise<void> {
    return this.#failClosed("p2p_candidate_rejected", async () => {
      this.#assertOpen();
      const material = this.#signaling.currentMaterial();
      const envelope = requireSignalingType(
        parseGatewayP2pSignaling(input),
        "candidate-batch",
      );
      assertSignalingSender(envelope, "mobile");
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(envelope, material, this.#ticket, this.#context.now());
      for (const candidate of envelope.candidates) {
        assertCandidateAllowed(candidate.candidate, this.#ticket);
      }
      await this.#authorize(material.stage === "final" ? "final" : "pre-answer", material);
      this.#assertOpen();
      const disposition = this.#replay.claim(envelope);
      if (disposition === "idempotent") return;
      if (this.#remoteEnded) {
        throw new GatewayP2pError(
          "p2p_candidate_rejected",
          "Candidates arrived after end-of-candidates",
        );
      }
      for (const candidate of envelope.candidates) {
        if (this.#remoteCandidateIndexes.has(candidate.candidateIndex)) {
          throw new GatewayP2pError(
            "p2p_candidate_rejected",
            "Candidate index was already used",
          );
        }
      }
      const peer = this.#peer;
      if (!peer) throw new GatewayP2pError("p2p_offer_invalid", "PeerConnection is not ready");
      this.#signaling.account(envelope);
      for (const candidate of envelope.candidates) {
        peer.addRemoteCandidate(toCandidateLine(candidate.candidate), this.#offerMid);
        this.#remoteCandidateIndexes.add(candidate.candidateIndex);
      }
      this.#emitState();
    });
  }

  async #acceptEndOfCandidates(input: unknown): Promise<void> {
    return this.#failClosed("p2p_candidate_rejected", async () => {
      this.#assertOpen();
      const material = this.#signaling.currentMaterial();
      const envelope = requireSignalingType(
        parseGatewayP2pSignaling(input),
        "end-of-candidates",
      );
      assertSignalingSender(envelope, "mobile");
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(envelope, material, this.#ticket, this.#context.now());
      await this.#authorize(material.stage === "final" ? "final" : "pre-answer", material);
      this.#assertOpen();
      const disposition = this.#replay.claim(envelope);
      if (disposition === "idempotent") return;
      const batchCount = this.#remoteCandidateIndexes.size;
      const totalCount = batchCount + this.#offerCandidateCount;
      if (envelope.candidateCount !== batchCount && envelope.candidateCount !== totalCount) {
        throw new GatewayP2pError(
          "p2p_candidate_rejected",
          "End-of-candidates count does not match received candidates",
        );
      }
      this.#signaling.account(envelope);
      this.#remoteEnded = true;
      this.#emitState();
    });
  }

  async #acceptClose(input: unknown): Promise<void> {
    return this.#failClosed("p2p_invalid_request", async () => {
      const material = this.#signaling.currentMaterial();
      const envelope = requireSignalingType(parseGatewayP2pSignaling(input), "close");
      assertSignalingSender(envelope, "mobile");
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(envelope, material, this.#ticket, this.#context.now());
      if (!this.isOpen()) {
        const disposition = this.#replay.claim(envelope);
        if (disposition === "idempotent") return;
        throw new GatewayP2pError("p2p_closed", "P2P attempt is closed");
      }
      await this.#authorize(material.stage === "final" ? "final" : "pre-answer", material);
      this.#assertOpen();
      const disposition = this.#replay.claim(envelope);
      if (disposition === "idempotent") return;
      this.#signaling.account(envelope);
      await this.#closeInternal(
        new GatewayP2pError(errorCodeForCloseReason(envelope.reason), "Peer closed P2P"),
        envelope.reason,
      );
    });
  }

  async #acceptConfirm(
    input: unknown,
    options: {
      readonly writeFenceGeneration?: number;
      readonly expectedCommitTokenDigest?: Sha256Hex;
    },
  ): Promise<GatewayP2pConfirmResult> {
    try {
      this.#assertOpen();
      const finalMaterial = this.#signaling.requireFinalMaterial();
      const envelope = requireSignalingType(parseGatewayP2pSignaling(input), "confirm");
      assertSignalingSender(envelope, "mobile");
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(
        envelope,
        finalMaterial,
        this.#ticket,
        this.#context.now(),
        options,
      );
      await this.#authorize("final", finalMaterial);
      this.#assertOpen();
      const disposition = this.#replay.claim(envelope);
      if (this.#confirmResult) {
        if (disposition === "idempotent") return this.#confirmResult;
        throw new GatewayP2pError("p2p_binding_mismatch", "P2P session was already confirmed");
      }
      if (this.#authState !== "authenticated" || !this.#peer?.authenticated) {
        throw new GatewayP2pError(
          "p2p_noise_protocol_error",
          "P2P Noise must be authenticated before confirm",
        );
      }
      const safety = await this.#protocol.inspectWriteSafety();
      this.#assertOpen();
      await this.#authorize("final", finalMaterial);
      this.#assertOpen();
      const fenced = this.#protocol.inspectWriteSafetySync();
      this.#assertOpen();
      assertNoGatewayP2pWriteHazard(safety);
      assertNoGatewayP2pWriteHazard(fenced);
      this.#signaling.account(envelope);
      this.#confirmed = true;
      this.#phase = "confirmed";
      this.#confirmResult = Object.freeze({
        p2pSessionId: this.#ticket.p2pSessionId,
        connectionEpoch: envelope.connectionEpoch,
        p2pBindingDigest: finalMaterial.p2pBindingDigest,
        ...(options.writeFenceGeneration === undefined
          ? {}
          : { writeFenceGeneration: options.writeFenceGeneration }),
      });
      this.#emitState();
      return this.#confirmResult;
    } catch (error) {
      const normalized = normalizeGatewayP2pError(error, "p2p_invalid_request");
      if (normalized.code !== "p2p_write_hazard") {
        await this.#closeInternal(normalized, gatewayP2pCloseReasonForError(normalized)).catch(
          () => {},
        );
      }
      throw normalized;
    }
  }

  async #activateProtocol(
    auth: GatewayP2pAuthoritySnapshot,
    session: GatewayP2pNoiseSession,
  ): Promise<void> {
    this.#assertOpen();
    this.#assertAuthorityContinuity(auth);
    await this.#context.reserveActive(this);
    this.#assertOpen();
    try {
      this.#protocol.connect(auth.auth);
      this.#authState = "authenticated";
      this.#phase = "authenticated";
      this.#lease.update(auth.lease);
      this.#cancelTicketTimer?.();
      this.#cancelTicketTimer = null;
      this.#emitState();
      await this.#callbacks.onNoiseAuthenticated?.({
        p2pSessionId: this.#ticket.p2pSessionId,
        p2pBindingDigest: this.#signaling.requireFinalMaterial().p2pBindingDigest,
      });
      await this.#authorize("final", this.#signaling.requireFinalMaterial());
      if (!session) {
        throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise session missing");
      }
      this.#assertOpen();
    } catch (error) {
      const normalized = normalizeGatewayP2pError(error, "p2p_noise_protocol_error");
      await this.#closeInternal(normalized, gatewayP2pCloseReasonForError(normalized)).catch(
        () => {},
      );
      throw normalized;
    }
  }

  #handleLocalCandidate(candidateLine: string, mid: string): void {
    if (!this.isOpen()) return;
    if (mid !== this.#offerMid) {
      throw new GatewayP2pError(
        "p2p_candidate_rejected",
        "Candidate mid does not match the Offer",
      );
    }
    const candidate = parseCandidateLine(candidateLine);
    assertCandidateAllowed(candidate, this.#ticket);
    const limit = Math.min(
      this.#ticket.limits.maxCandidatesPerEnd,
      this.#ticket.candidatePolicy.maxCandidatesPerEnd,
    );
    if (this.#signaling.localCandidateCount >= limit) {
      this.#candidateState = "failed";
      throw new GatewayP2pError("p2p_limit_exceeded", "Local candidate limit was exceeded");
    }
    this.#signaling.addLocalCandidate(candidate);
    this.#candidateState = "gathering";
    this.#emitState();
  }

  #handleGatheringState(state: string): void {
    if (state === "gathering") {
      this.#candidateState = "gathering";
      this.#emitState();
    } else if (state === "complete") {
      this.#candidateState = "complete";
      this.#scheduleGatheringComplete();
      this.#emitState();
    }
  }

  #scheduleGatheringComplete(): void {
    if (this.#gatheringCompleteSignaled) return;
    this.#gatheringCompleteSignaled = true;
    this.#cancelGatherTimer?.();
    this.#cancelGatherTimer = scheduleGatewayP2pTimeout(this.#context.timers, 1, () => {
      this.#cancelGatherTimer = null;
      if (this.isOpen()) this.#signaling.markGatheringComplete();
    });
  }

  #applyPeerState(update: import("./attemptPeer.js").GatewayP2pPeerStateUpdate): void {
    if (update.phase) this.#phase = update.phase;
    if (update.iceState) this.#iceState = update.iceState;
    if (update.authState) this.#authState = update.authState;
    if (update.dataChannelState) this.#dataChannelState = update.dataChannelState;
    if (update.channelOpened === true) {
      this.#candidateState = "complete";
      this.#scheduleGatheringComplete();
    }
    this.#emitState();
  }

  #assertTicketActive(): void {
    const now = this.#context.now();
    if (now < this.#ticket.issuedAt || now >= this.#ticket.expiresAt) {
      throw new GatewayP2pError("p2p_ticket_expired", "P2P ticket is not active");
    }
  }

  async #authorize(
    stage: import("./types.js").GatewayP2pAuthorizationInput["stage"],
    material?: SignalingPhaseBindingMaterial | P2pBindingMaterial,
  ): Promise<GatewayP2pAuthoritySnapshot> {
    this.#assertOpen();
    let snapshot: GatewayP2pAuthoritySnapshot | null;
    try {
      snapshot = await this.#context.authorize({
        ticket: this.#ticket,
        candidateTicketDigest: this.#scope.candidateTicketDigest,
        sessionScopeDigest: this.#scope.sessionScopeDigest,
        stage,
        ...(material === undefined ? {} : { material }),
        routeId: this.#projection.routeId,
        connectionId: this.#projection.connectionId,
      });
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_authorization_changed",
        "P2P authorization could not be refreshed",
        { cause: error },
      );
    }
    this.#assertOpen();
    if (!snapshot) {
      throw new GatewayP2pError(
        "p2p_identity_revoked",
        "P2P device or route authorization is no longer active",
      );
    }
    this.#assertAuthorityContinuity(snapshot);
    if (this.#authState === "authenticated") this.#lease.update(snapshot.lease);
    return snapshot;
  }

  #assertAuthorityContinuity(snapshot: GatewayP2pAuthoritySnapshot): void {
    const now = this.#context.now();
    assertGatewayP2pAuthorityMatches(snapshot, this.#ticket, this.#projection, now);
    assertGatewayP2pAuthorityContinuity(snapshot, this.#initialAuthority, now);
  }

  #serializeControl<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.#controlChain.then(operation);
    this.#controlChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  #emitState(): void {
    try {
      this.#callbacks.onStateChange?.(this.getSnapshot());
    } catch {
      /* observer failures are isolated */
    }
  }

  async #failClosed<T>(
    fallback: import("./errors.js").GatewayP2pErrorCode,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const normalized = gatewayP2pCleanError(error, fallback);
      await this.#closeInternal(normalized, gatewayP2pCloseReasonForError(normalized)).catch(
        () => {},
      );
      throw normalized;
    }
  }

  #assertOpen(): void {
    if (!this.isOpen()) {
      throw new GatewayP2pError("p2p_closed", "P2P attempt is closed");
    }
  }

  async #closeInternal(
    error: GatewayP2pError,
    reason: CloseReason,
    authorizationRevoked = false,
  ): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = (async () => {
      this.#closing = true;
      this.#closed = true;
      if (this.#phase !== "failed") this.#phase = "closing";
      if (this.#authState === "handshaking" || authorizationRevoked) {
        this.#authState = "failed";
      }
      this.#cancelTicketTimer?.();
      this.#cancelTicketTimer = null;
      this.#cancelGatherTimer?.();
      this.#cancelGatherTimer = null;
      this.#lease.stop();
      this.#signaling.close();
      this.#emitState();
      const peer = this.#peer;
      this.#peer = null;
      this.#dataChannelState = "closed";
      await finalizeGatewayP2pAttempt({
        p2pSessionId: this.#ticket.p2pSessionId,
        deviceId: this.#ticket.deviceId,
        error,
        reason,
        authorizationRevoked,
        peer,
        protocol: this.#protocol,
        callbacks: this.#callbacks,
        emitState: () => this.#emitState(),
        setCleanupState: (state) => {
          this.#cleanupState = state;
          this.#phase = state === "failed" ? "failed" : "closed";
        },
        onCleanupFailed: (cleanupError) =>
          this.#context.onCleanupFailed(this, cleanupError),
        release: () => this.#context.release(this),
      });
    })();
    return this.#closePromise;
  }
}

