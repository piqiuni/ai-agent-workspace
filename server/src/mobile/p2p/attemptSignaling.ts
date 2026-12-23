import type {
  AnswerSignalingEnvelope,
  CandidateDescriptor,
  CandidateTicket,
  P2pBindingMaterial,
  SignalingEnvelope,
  SignalingPhaseBindingMaterial,
} from "@sovrel/p2p-transport";

import { createNoiseBinding, randomNonceHex } from "./binding.js";
import { GatewayP2pError, normalizeGatewayP2pError } from "./errors.js";
import {
  EMPTY_SIGNALING_USAGE,
  accountGatewayP2pSignaling,
  assertSignalingSender,
  createGatewayCandidateBatchEnvelope,
  createGatewayEndOfCandidatesEnvelope,
  verifyGatewayP2pSignaling,
  type GatewayP2pSignalingUsage,
} from "./signaling.js";
import type {
  GatewayP2pNoiseBinding,
} from "./types.js";

export interface GatewayP2pAttemptSignalingOptions {
  readonly ticket: CandidateTicket;
  readonly now: () => number;
  readonly randomBytes: (size: number) => Uint8Array;
  readonly onEnvelope?: (envelope: SignalingEnvelope) => Promise<void> | void;
  readonly onFlushError: (error: GatewayP2pError) => void;
  readonly fence?: () => boolean;
  readonly reserveOutbound?: (envelope: SignalingEnvelope) => void;
}

export class GatewayP2pAttemptSignaling {
  readonly #ticket: CandidateTicket;
  readonly #now: () => number;
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #onEnvelope: GatewayP2pAttemptSignalingOptions["onEnvelope"];
  readonly #onFlushError: GatewayP2pAttemptSignalingOptions["onFlushError"];
  readonly #fence: (() => boolean) | undefined;
  readonly #reserveOutbound: ((envelope: SignalingEnvelope) => void) | undefined;
  #phaseMaterial: SignalingPhaseBindingMaterial | null = null;
  #finalMaterial: P2pBindingMaterial | null = null;
  #noiseBinding: GatewayP2pNoiseBinding | null = null;
  #answerEnvelope: AnswerSignalingEnvelope | null = null;
  #usage: GatewayP2pSignalingUsage = EMPTY_SIGNALING_USAGE;
  #nextGatewaySeq = 1;
  readonly #outbound: SignalingEnvelope[] = [];
  readonly #localCandidates: CandidateDescriptor[] = [];
  #gatheringComplete = false;
  #localEmittedCount = 0;
  #localEndEmitted = false;
  #flushChain: Promise<void> = Promise.resolve();
  #closed = false;

  constructor(options: GatewayP2pAttemptSignalingOptions) {
    this.#ticket = options.ticket;
    this.#now = options.now;
    this.#randomBytes = options.randomBytes;
    this.#onEnvelope = options.onEnvelope;
    this.#onFlushError = options.onFlushError;
    this.#fence = options.fence;
    this.#reserveOutbound = options.reserveOutbound;
  }

  get phaseMaterial(): SignalingPhaseBindingMaterial | null {
    return this.#phaseMaterial;
  }

  get finalMaterial(): P2pBindingMaterial | null {
    return this.#finalMaterial;
  }

  currentMaterial(): SignalingPhaseBindingMaterial | P2pBindingMaterial {
    const material = this.#finalMaterial ?? this.#phaseMaterial;
    if (!material) {
      throw new GatewayP2pError(
        "p2p_offer_invalid",
        "An authenticated Offer must be accepted before candidates",
      );
    }
    return material;
  }

  get noiseBinding(): GatewayP2pNoiseBinding | null {
    return this.#noiseBinding;
  }

  get answerEnvelope(): AnswerSignalingEnvelope | null {
    return this.#answerEnvelope;
  }

  get localCandidateCount(): number {
    return this.#localCandidates.length;
  }

  get usage(): GatewayP2pSignalingUsage {
    return this.#usage;
  }

  get gatheringComplete(): boolean {
    return this.#gatheringComplete;
  }

  setPhaseMaterial(material: SignalingPhaseBindingMaterial): void {
    this.#phaseMaterial = material;
  }

  setFinalMaterial(
    material: P2pBindingMaterial,
    answerEnvelope: AnswerSignalingEnvelope,
  ): void {
    this.#finalMaterial = material;
    this.#noiseBinding = createNoiseBinding(this.#ticket, material);
    this.#answerEnvelope = answerEnvelope;
    this.#nextGatewaySeq = 2;
  }

  account(
    envelope: SignalingEnvelope,
    embeddedMobileCandidates = 0,
  ): GatewayP2pSignalingUsage {
    const usage = accountGatewayP2pSignaling(
      this.#ticket,
      envelope,
      this.#usage,
      embeddedMobileCandidates,
    );
    this.#usage = usage;
    return usage;
  }

  nextSequence(): number {
    if (this.#nextGatewaySeq >= Number.MAX_SAFE_INTEGER) {
      throw new GatewayP2pError("p2p_limit_exceeded", "Signaling sequence was exhausted");
    }
    const sequence = this.#nextGatewaySeq;
    this.#nextGatewaySeq += 1;
    return sequence;
  }

  addLocalCandidate(candidate: CandidateDescriptor): void {
    if (this.#closed || !this.#isOpen() || this.#localEndEmitted) {
      throw new GatewayP2pError(
        "p2p_closed",
        "Candidate cannot be added after gathering ended or session closed",
      );
    }
    this.#localCandidates.push(candidate);
    if (this.#finalMaterial) this.queueFlush();
  }

  markGatheringComplete(): void {
    this.#gatheringComplete = true;
    if (this.#finalMaterial) this.queueFlush();
  }

  queueFlush(): void {
    const hasCandidates = this.#localEmittedCount < this.#localCandidates.length;
    const needsEnd = this.#gatheringComplete && !this.#localEndEmitted;
    if (
      this.#closed ||
      !this.#isOpen() ||
      !this.#finalMaterial ||
      (!hasCandidates && !needsEnd)
    ) {
      return;
    }
    this.#flushChain = this.#flushChain
      .then(() => this.flush())
      .catch((error) => {
        this.#onFlushError(normalizeGatewayP2pError(error, "p2p_webrtc_failed"));
      });
  }

  async flush(): Promise<void> {
    if (this.#closed || !this.#isOpen()) return;
    const finalMaterial = this.#finalMaterial;
    if (!finalMaterial) return;
    this.assertTicketActive();
    if (this.#localEmittedCount < this.#localCandidates.length) {
      const candidates = this.#localCandidates.slice(this.#localEmittedCount);
      const envelope = createGatewayCandidateBatchEnvelope({
        ticket: this.#ticket,
        material: finalMaterial,
        seq: this.nextSequence(),
        nonce: randomNonceHex(this.#randomBytes),
        sentAt: this.#now(),
        expiresAt: this.#ticket.expiresAt,
        candidates: candidates.map((candidate, offset) => ({
          candidateIndex: this.#localEmittedCount + offset,
          candidate,
        })),
      });
      await this.#emit(envelope, finalMaterial);
      if (!this.#isOpen()) return;
      this.#localEmittedCount = this.#localCandidates.length;
    }
    if (this.#gatheringComplete && !this.#localEndEmitted) {
      const envelope = createGatewayEndOfCandidatesEnvelope({
        ticket: this.#ticket,
        material: finalMaterial,
        seq: this.nextSequence(),
        nonce: randomNonceHex(this.#randomBytes),
        sentAt: this.#now(),
        expiresAt: this.#ticket.expiresAt,
        candidateCount: this.#localCandidates.length,
      });
      await this.#emit(envelope, finalMaterial);
      if (!this.#isOpen()) return;
      this.#localEndEmitted = true;
    }
  }

  drain(): readonly SignalingEnvelope[] {
    return Object.freeze([...this.#outbound]);
  }

  close(): void {
    this.#closed = true;
  }

  assertTicketActive(): void {
    const now = this.#now();
    if (now < this.#ticket.issuedAt || now >= this.#ticket.expiresAt) {
      throw new GatewayP2pError("p2p_ticket_expired", "P2P ticket is not active");
    }
  }

  requireFinalMaterial(): P2pBindingMaterial {
    if (!this.#finalMaterial) {
      throw new GatewayP2pError("p2p_offer_invalid", "P2P final binding is not ready");
    }
    return this.#finalMaterial;
  }

  async #emit(
    envelope: SignalingEnvelope,
    finalMaterial: P2pBindingMaterial,
  ): Promise<void> {
    if (this.#closed || !this.#isOpen()) {
      throw new GatewayP2pError("p2p_closed", "P2P signaling session is closed");
    }
    assertSignalingSender(envelope, "gateway");
    verifyGatewayP2pSignaling(
      envelope,
      finalMaterial,
      this.#ticket,
      this.#now(),
    );
    this.#reserveOutbound?.(envelope);
    this.account(envelope);
    this.#outbound.push(envelope);
    if (!this.#onEnvelope) return;
    try {
      await this.#onEnvelope(envelope);
    } catch (error) {
      throw new GatewayP2pError(
        "p2p_webrtc_failed",
        "Local Gateway signaling delivery failed",
        { cause: error },
      );
    }
  }

  #isOpen(): boolean {
    return this.#fence?.() ?? true;
  }
}

