import {
  P2pContractError,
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
  gatewayP2pErrorFromContract,
  normalizeGatewayP2pError,
} from "./errors.js";
import { resolveGatewayP2pRtcConfig } from "./ice.js";
import { GatewayP2pPeerLifecycle } from "./attemptPeer.js";
import { GatewayP2pProtocolBridge } from "./attemptProtocol.js";
import { GatewayP2pAttemptSignaling } from "./attemptSignaling.js";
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
  GatewayP2pAttemptHandle,
  GatewayP2pAttemptSnapshot,
  GatewayP2pAuthState,
  GatewayP2pAuthoritySnapshot,
  GatewayP2pCandidateState,
  GatewayP2pCleanupState,
  GatewayP2pConfirmResult,
  GatewayP2pDataChannelState,
  GatewayP2pIceState,
  GatewayP2pNoiseEngine,
  GatewayP2pNoiseSession,
  GatewayP2pProtocolConnection,
  GatewayP2pProtocolConnectionFactoryInput,
  GatewayP2pRequestSafety,
  GatewayP2pRuntime,
  GatewayP2pSignalProjection,
  GatewayP2pStunServer,
  GatewayP2pTimers,
  GatewayP2pWriteGate,
  GatewayP2pWriteSnapshot,
} from "./types.js";

export interface GatewayP2pAttemptContext {
  readonly runtime: GatewayP2pRuntime;
  readonly noiseEngine: GatewayP2pNoiseEngine;
  readonly now: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly timers: GatewayP2pTimers;
  readonly stunServers?: readonly GatewayP2pStunServer[];
  readonly writeGate?: GatewayP2pWriteGate;
  readonly gatewayX25519PrivateKey: () => Uint8Array;
  readonly authorize: (
    input: import("./types.js").GatewayP2pAuthorizationInput,
  ) => Promise<GatewayP2pAuthoritySnapshot | null>;
  readonly createProtocolConnection: (
    input: GatewayP2pProtocolConnectionFactoryInput,
  ) => GatewayP2pProtocolConnection;
  readonly classifyRequest?: (
    auth: import("../protocol/types.js").MobileAuthContext,
    method: string,
  ) => GatewayP2pRequestSafety | null;
  readonly reserveActive: (attempt: GatewayP2pAttempt) => Promise<void> | void;
  readonly release: (attempt: GatewayP2pAttempt) => void;
  readonly onCleanupFailed: (attempt: GatewayP2pAttempt, error: GatewayP2pError) => void;
}

export interface GatewayP2pAttemptInitialize {
  readonly ticket: CandidateTicket;
  readonly projection: GatewayP2pSignalProjection;
  readonly scope: {
    readonly candidateTicketDigest: Sha256Hex;
    readonly sessionScope: import("@sovrel/p2p-transport").SessionScope;
    readonly sessionScopeDigest: Sha256Hex;
  };
  readonly initialAuthority: GatewayP2pAuthoritySnapshot;
  readonly callbacks?: GatewayP2pAttemptCallbacks;
}

export class GatewayP2pAttempt implements GatewayP2pAttemptHandle {
  readonly p2pSessionId: string;
  readonly #context: GatewayP2pAttemptContext;
  readonly #ticket: CandidateTicket;
  readonly #projection: GatewayP2pSignalProjection;
  readonly #scope: GatewayP2pAttemptInitialize["scope"];
  readonly #initialAuthority: GatewayP2pAuthoritySnapshot;
  readonly #callbacks: GatewayP2pAttemptCallbacks;
  readonly #signaling: GatewayP2pAttemptSignaling;
  readonly #protocol: GatewayP2pProtocolBridge;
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
  #authority: GatewayP2pAuthoritySnapshot;
  #offerMid = "0";
  #peer: GatewayP2pPeerLifecycle | null = null;
  #remoteCandidateIndexes = new Set<number>();
  #remoteEnded = false;
  #cancelTicketTimer: (() => void) | null = null;
  #cancelSessionTimer: (() => void) | null = null;
  #cancelGatherTimer: (() => void) | null = null;
  #gatheringCompleteSignaled = false;

  constructor(
    context: GatewayP2pAttemptContext,
    input: GatewayP2pAttemptInitialize,
  ) {
    this.#context = context;
    this.#ticket = input.ticket;
    this.#projection = input.projection;
    this.#scope = input.scope;
    this.#initialAuthority = input.initialAuthority;
    this.#authority = input.initialAuthority;
    this.#callbacks = input.callbacks ?? {};
    this.p2pSessionId = input.ticket.p2pSessionId;
    assertGatewayP2pAuthorityMatches(
      input.initialAuthority,
      input.ticket,
      input.projection,
      this.#context.now(),
    );
    this.#signaling = new GatewayP2pAttemptSignaling({
      ticket: input.ticket,
      now: this.#context.now,
      randomBytes: this.#context.randomBytes,
      ...(this.#callbacks.onSignalingEnvelope === undefined
        ? {}
        : { onEnvelope: this.#callbacks.onSignalingEnvelope }),
      onFlushError: (error) => {
        void this.#closeInternal(error, "failed").catch(() => {});
      },
    });
    this.#protocol = new GatewayP2pProtocolBridge({
      deviceId: this.#ticket.deviceId,
      p2pSessionId: this.#ticket.p2pSessionId,
      createProtocolConnection: this.#context.createProtocolConnection,
      ...(this.#context.writeGate === undefined
        ? {}
        : { writeGate: this.#context.writeGate }),
      ...(this.#context.classifyRequest === undefined
        ? {}
        : { classifyRequest: this.#context.classifyRequest }),
      authorize: () =>
        this.#authorize("final", this.#signaling.requireFinalMaterial()),
      sendLogical: async (kind, payload) => {
        const peer = this.#peer;
        if (!peer) {
          throw new GatewayP2pError(
            "p2p_noise_protocol_error",
            "P2P Noise session is not ready",
          );
        }
        await peer.sendLogical(kind, payload);
      },
      isConfirmed: () => this.#confirmed,
      ...(this.#callbacks.onOpaqueLogicalMessage === undefined
        ? {}
        : { onOpaqueLogicalMessage: this.#callbacks.onOpaqueLogicalMessage }),
    });
    const ticketDelay = Math.max(1, input.ticket.expiresAt - this.#context.now());
    this.#cancelTicketTimer = scheduleGatewayP2pTimeout(
      this.#context.timers,
      ticketDelay,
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

  sessionExpiresAt(): number | null {
    if (this.#authState !== "authenticated") return null;
    return this.#authority.leaseExpiresAt ?? null;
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
      remoteCandidateCount: this.#remoteCandidateIndexes.size,
      sessionScopeDigest: this.#scope.sessionScopeDigest,
      ...(phaseMaterial === null
        ? {}
        : { signalingBindingDigest: phaseMaterial.signalingBindingDigest }),
      ...(finalMaterial === null
        ? {}
        : { p2pBindingDigest: finalMaterial.p2pBindingDigest }),
      confirmed: this.#confirmed,
    });
  }

  getBindingMaterial(): P2pBindingMaterial {
    return this.#signaling.requireFinalMaterial();
  }

  async acceptOffer(input: unknown): Promise<AnswerSignalingEnvelope> {
    return this.#failClosed("p2p_offer_invalid", async () => {
      this.#assertOpen();
      if (this.#phase !== "ticketed" || this.#signaling.phaseMaterial) {
        throw new GatewayP2pError("p2p_offer_invalid", "An Offer was already accepted");
      }
      const envelope = requireSignalingType(parseGatewayP2pSignaling(input), "offer");
      assertSignalingSender(envelope, "mobile");
      const offer = envelope.webrtcDescription;
      const phaseMaterial = createPhaseBindingMaterial(this.#ticket, offer);
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(envelope, phaseMaterial, this.#ticket, this.#context.now());
      assertCandidatePolicyMatchesTicket(offer.candidatePolicy, this.#ticket);
      const parsedOffer = parseGatewayP2pSdp(offer.sdp, "offer");
      assertDescriptionMatchesSdp(offer, parsedOffer);
      for (const candidate of parsedOffer.candidates) {
        assertCandidateAllowed(candidate, this.#ticket);
      }
      this.#signaling.account(envelope);
      await this.#authorize("pre-answer", phaseMaterial);
      this.#assertTicketActive();
      const rtcConfig = resolveGatewayP2pRtcConfig(
        this.#ticket,
        this.#context.stunServers,
      );
      this.#signaling.setPhaseMaterial(phaseMaterial);
      this.#offerMid = parsedOffer.mid;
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
          void this.#closeInternal(error, "protocol_error").catch(() => {});
        },
        onGatheringState: (state) => this.#handleGatheringState(state),
        onAuthenticated: async (auth, session) => {
          await this.#activateProtocol(auth, session);
        },
        onMessage: async (message) => {
          await this.#protocol.deliverLogicalMessage(message);
        },
        onFailure: (error) => {
          void this.#closeInternal(error, reasonForFailure(error)).catch(() => {});
        },
        onStateChange: (update) => this.#applyPeerState(update),
      });
      this.#peer = peer;
      this.#emitState();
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
      this.#signaling.account(answerEnvelope);
      await this.#authorize("final", finalMaterial);
      this.#assertOpen();
      this.#signaling.setFinalMaterial(finalMaterial, answerEnvelope);
      this.#phase = "checking";
      this.#emitState();
      this.#signaling.queueFlush();
      return answerEnvelope;
    });
  }

  async acceptCandidateBatch(input: unknown): Promise<void> {
    return this.#failClosed("p2p_candidate_rejected", async () => {
      this.#assertOpen();
      const material = this.#signaling.currentMaterial();
      const envelope = requireSignalingType(
        parseGatewayP2pSignaling(input),
        "candidate-batch",
      );
      assertSignalingSender(envelope, "mobile");
      if (this.#remoteEnded) {
        throw new GatewayP2pError(
          "p2p_candidate_rejected",
          "Candidates arrived after end-of-candidates",
        );
      }
      this.#assertTicketActive();
      verifyGatewayP2pSignaling(envelope, material, this.#ticket, this.#context.now());
      for (const candidate of envelope.candidates) {
        if (this.#remoteCandidateIndexes.has(candidate.candidateIndex)) {
          throw new GatewayP2pError(
            "p2p_candidate_rejected",
            "Candidate index was already used",
          );
        }
        assertCandidateAllowed(candidate.candidate, this.#ticket);
      }
      const peer = this.#peer;
      if (!peer) throw new GatewayP2pError("p2p_offer_invalid", "PeerConnection is not ready");
      for (const candidate of envelope.candidates) {
        peer.addRemoteCandidate(toCandidateLine(candidate.candidate), this.#offerMid);
        this.#remoteCandidateIndexes.add(candidate.candidateIndex);
      }
      this.#signaling.account(envelope);
      await this.#authorize(material.stage === "final" ? "final" : "pre-answer", material);
      this.#assertOpen();
      this.#emitState();
    });
  }

  async acceptEndOfCandidates(input: unknown): Promise<void> {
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
      if (envelope.candidateCount !== this.#remoteCandidateIndexes.size) {
        throw new GatewayP2pError(
          "p2p_candidate_rejected",
          "End-of-candidates count does not match received candidates",
        );
      }
      this.#signaling.account(envelope);
      this.#remoteEnded = true;
      await this.#authorize(material.stage === "final" ? "final" : "pre-answer", material);
      this.#assertOpen();
      this.#emitState();
    });
  }

  async acceptClose(input: unknown): Promise<void> {
    try {
      this.#assertOpen();
      const material = this.#signaling.currentMaterial();
      const envelope = requireSignalingType(parseGatewayP2pSignaling(input), "close");
      assertSignalingSender(envelope, "mobile");
      verifyGatewayP2pSignaling(envelope, material, this.#ticket, this.#context.now());
      this.#signaling.account(envelope);
      await this.#closeInternal(
        new GatewayP2pError(errorCodeForCloseReason(envelope.reason), "Peer closed P2P"),
        envelope.reason,
      );
    } catch (error) {
      const normalized = normalizeGatewayP2pError(error, "p2p_invalid_request");
      await this.#closeInternal(normalized, "protocol_error").catch(() => {});
      throw normalized;
    }
  }

  async acceptConfirm(
    input: unknown,
    options: {
      readonly writeFenceGeneration?: number;
      readonly expectedCommitTokenDigest?: Sha256Hex;
    } = {},
  ): Promise<GatewayP2pConfirmResult> {
    try {
      this.#assertOpen();
      const finalMaterial = this.#signaling.requireFinalMaterial();
      const envelope = requireSignalingType(
        parseGatewayP2pSignaling(input),
        "confirm",
      );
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
      if (this.#authState !== "authenticated" || !this.#peer?.authenticated) {
        throw new GatewayP2pError(
          "p2p_noise_protocol_error",
          "P2P Noise must be authenticated before confirm",
        );
      }
      const writeSafety = await this.#protocol.inspectWriteSafety();
      assertNoGatewayP2pWriteHazard(writeSafety);
      this.#signaling.account(envelope);
      this.#confirmed = true;
      this.#phase = "confirmed";
      this.#emitState();
      return Object.freeze({
        p2pSessionId: this.#ticket.p2pSessionId,
        connectionEpoch: envelope.connectionEpoch,
        p2pBindingDigest: finalMaterial.p2pBindingDigest,
        ...(options.writeFenceGeneration === undefined
          ? {}
          : { writeFenceGeneration: options.writeFenceGeneration }),
      });
    } catch (error) {
      const normalized = normalizeGatewayP2pError(error, "p2p_invalid_request");
      if (normalized.code !== "p2p_write_hazard") {
        await this.#closeInternal(normalized, "protocol_error").catch(() => {});
      }
      throw normalized;
    }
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
      this.#authority = auth;
      this.#authState = "authenticated";
      this.#phase = "authenticated";
      this.#cancelTicketTimer?.();
      this.#cancelTicketTimer = null;
      if (auth.leaseExpiresAt !== undefined) {
        this.#cancelSessionTimer?.();
        this.#cancelSessionTimer = scheduleGatewayP2pTimeout(
          this.#context.timers,
          Math.max(1, auth.leaseExpiresAt - this.#context.now()),
          () => {
            void this.#closeInternal(
              new GatewayP2pError("p2p_authorization_changed", "P2P lease expired"),
              "timeout",
            ).catch(() => {});
          },
        );
      }
      this.#emitState();
      await this.#callbacks.onNoiseAuthenticated?.({
        p2pSessionId: this.#ticket.p2pSessionId,
        p2pBindingDigest: this.#signaling.requireFinalMaterial().p2pBindingDigest,
      });
      await this.#authorize("final", this.#signaling.requireFinalMaterial());
      if (!session) throw new GatewayP2pError("p2p_noise_protocol_error", "P2P Noise session missing");
      this.#assertOpen();
    } catch (error) {
      const normalized = normalizeGatewayP2pError(error, "p2p_noise_protocol_error");
      await this.#closeInternal(normalized, "protocol_error").catch(() => {});
      throw normalized;
    }
  }

  #handleLocalCandidate(candidateLine: string, mid: string): void {
    if (this.#closed || this.#closing) return;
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
      if (!this.#closed && !this.#closing) this.#signaling.markGatheringComplete();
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
    if (
      now < this.#ticket.issuedAt ||
      now >= this.#ticket.expiresAt ||
      this.#ticket.expiresAt - this.#ticket.issuedAt !== 15_000
    ) {
      throw new GatewayP2pError("p2p_ticket_expired", "P2P ticket is not active");
    }
  }

  async #authorize(
    stage: import("./types.js").GatewayP2pAuthorizationInput["stage"],
    material?: SignalingPhaseBindingMaterial | P2pBindingMaterial,
  ): Promise<GatewayP2pAuthoritySnapshot> {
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
    if (!snapshot) {
      throw new GatewayP2pError(
        "p2p_identity_revoked",
        "P2P device or route authorization is no longer active",
      );
    }
    this.#assertAuthorityContinuity(snapshot);
    this.#authority = snapshot;
    return snapshot;
  }

  #assertAuthorityContinuity(snapshot: GatewayP2pAuthoritySnapshot): void {
    const now = this.#context.now();
    assertGatewayP2pAuthorityMatches(snapshot, this.#ticket, this.#projection, now);
    assertGatewayP2pAuthorityContinuity(snapshot, this.#initialAuthority, now);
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
      const normalized = cleanContractError(error, fallback);
      await this.#closeInternal(normalized, reasonForFailure(normalized)).catch(() => {});
      throw normalized;
    }
  }

  #assertOpen(): void {
    if (this.#closed || this.#closing) {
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
      this.#cancelSessionTimer?.();
      this.#cancelSessionTimer = null;
      this.#cancelGatherTimer?.();
      this.#cancelGatherTimer = null;
      this.#signaling.close();
      this.#emitState();
      const cleanupErrors: unknown[] = [];
      const peer = this.#peer;
      this.#peer = null;
      if (peer) {
        try {
          cleanupErrors.push(...(await peer.close(error)));
        } catch (cause) {
          cleanupErrors.push(cause);
        }
      }
      try {
        await this.#protocol.close(authorizationRevoked, reason);
      } catch (cause) {
        cleanupErrors.push(cause);
      }
      this.#dataChannelState = "closed";
      const cleanupError =
        cleanupErrors.length === 0
          ? null
          : new GatewayP2pError("p2p_cleanup_failed", "P2P native cleanup failed", {
              cause: cleanupErrors[0],
            });
      if (cleanupError) {
        this.#cleanupState = "failed";
        this.#phase = "failed";
        this.#context.onCleanupFailed(this, cleanupError);
      } else {
        this.#cleanupState = "complete";
        this.#phase = "closed";
      }
      this.#emitState();
      this.#context.release(this);
      if (error.code !== "p2p_closed" && error.code !== "p2p_cancelled") {
        try {
          this.#callbacks.onError?.(error);
        } catch {
          /* observer failures are isolated */
        }
      }
      try {
        this.#callbacks.onClosed?.({
          p2pSessionId: this.#ticket.p2pSessionId,
          deviceId: this.#ticket.deviceId,
          reason,
          code: error.code,
          cleanup: this.#cleanupState,
        });
      } catch {
        /* observer failures are isolated */
      }
      if (cleanupError) throw cleanupError;
    })();
    return this.#closePromise;
  }
}

function reasonForFailure(error: GatewayP2pError): CloseReason {
  switch (error.code) {
    case "p2p_identity_revoked":
      return "revoked";
    case "p2p_authorization_changed":
    case "p2p_policy_disallowed":
      return "policy_changed";
    case "p2p_timeout":
      return "timeout";
    case "p2p_binding_mismatch":
      return "replay";
    case "p2p_cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

function cleanContractError(
  error: unknown,
  fallback: import("./errors.js").GatewayP2pErrorCode,
): GatewayP2pError {
  if (error instanceof GatewayP2pError) return error;
  if (error instanceof P2pContractError) {
    return gatewayP2pErrorFromContract(error, fallback);
  }
  return normalizeGatewayP2pError(error, fallback);
}

