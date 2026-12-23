import {
  MAX_CANDIDATES_PER_END,
  MAX_SIGNALING_ENVELOPES,
  MAX_SIGNALING_ENVELOPE_BYTES,
  MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES,
  P2pContractError,
  assertNextSignalingSequence,
  assertSignalingQuota,
  canonicalSignalingEnvelopeBytes,
  classifySignalingReplay,
  parseSignalingEnvelope,
  verifySignalingEnvelope,
  type CandidateTicket,
  type ConfirmVerificationExpectation,
  type P2pBindingMaterial,
  type P2pRole,
  type Sha256Function,
  type SignalingEnvelope,
  type SignalingPhaseBindingMaterial,
} from '@sovrel/p2p-transport';
import type { P2pDiagnosticCode } from './p2pPathTypes';

export const RELAY_P2P_SIGNALING_VERSION = 1 as const;
export const RELAY_P2P_SIGNALING_HEADER_BYTES = 12;
export const RELAY_P2P_SIGNALING_MAGIC = Object.freeze([0x53, 0x52, 0x50, 0x31] as const);
export const RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES = MAX_SIGNALING_ENVELOPE_BYTES;
export const RELAY_P2P_SIGNALING_MAX_FRAME_BYTES =
  RELAY_P2P_SIGNALING_HEADER_BYTES + RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES;

export const RelayP2pSignalingFrameType = Object.freeze({
  Envelope: 1,
  Reject: 2,
} as const);

export const RelayP2pSignalingRejectCode = Object.freeze({
  InvalidFrame: 1,
  RoleMismatch: 2,
  FrameTooLarge: 3,
  QuotaExceeded: 4,
  CounterpartOffline: 5,
  ServiceUnavailable: 6,
} as const);

export type RelayP2pSignalingRejectCodeValue =
  (typeof RelayP2pSignalingRejectCode)[keyof typeof RelayP2pSignalingRejectCode];

export type RelayP2pSignalingInvalidReason =
  | 'truncated_header'
  | 'version_invalid'
  | 'type_invalid'
  | 'flags_invalid'
  | 'payload_too_large'
  | 'length_invalid'
  | 'role_invalid'
  | 'trailing_bytes';

export type RelayP2pSignalingDecodeResult =
  | Readonly<{ kind: 'data' }>
  | Readonly<{ kind: 'invalid'; reason: RelayP2pSignalingInvalidReason }>
  | Readonly<{ kind: 'envelope'; role: P2pRole; payload: Uint8Array }>
  | Readonly<{ kind: 'reject'; role: P2pRole; code: RelayP2pSignalingRejectCodeValue }>;

function roleToByte(role: P2pRole): number {
  if (role === 'gateway') return 1;
  if (role === 'mobile') return 2;
  throw new RangeError('relay_p2p_signaling_role_invalid');
}

function byteToRole(value: number): P2pRole | null {
  if (value === 1) return 'gateway';
  if (value === 2) return 'mobile';
  return null;
}

export function isRelayP2pSignalingRejectCode(
  value: unknown,
): value is RelayP2pSignalingRejectCodeValue {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= RelayP2pSignalingRejectCode.InvalidFrame &&
    value <= RelayP2pSignalingRejectCode.ServiceUnavailable
  );
}

export function looksLikeRelayP2pSignalingFrame(frame: Uint8Array): boolean {
  return (
    frame.byteLength >= RELAY_P2P_SIGNALING_MAGIC.length &&
    frame[0] === RELAY_P2P_SIGNALING_MAGIC[0] &&
    frame[1] === RELAY_P2P_SIGNALING_MAGIC[1] &&
    frame[2] === RELAY_P2P_SIGNALING_MAGIC[2] &&
    frame[3] === RELAY_P2P_SIGNALING_MAGIC[3]
  );
}

/**
 * Hermes/RN-safe byte-exact encoder for the 12-byte SRP1 framing matching
 * relay/src/p2p/channelFrame.ts and server/src/mobile/p2p/relaySignalingFrame.ts.
 */
export function encodeRelayP2pSignalingEnvelope(
  role: P2pRole,
  ciphertext: Uint8Array,
): Uint8Array {
  if (
    !(ciphertext instanceof Uint8Array) ||
    ciphertext.byteLength < 1 ||
    ciphertext.byteLength > RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES
  ) {
    throw new RangeError('relay_p2p_signaling_payload_invalid');
  }
  const frame = new Uint8Array(RELAY_P2P_SIGNALING_HEADER_BYTES + ciphertext.byteLength);
  frame[0] = RELAY_P2P_SIGNALING_MAGIC[0];
  frame[1] = RELAY_P2P_SIGNALING_MAGIC[1];
  frame[2] = RELAY_P2P_SIGNALING_MAGIC[2];
  frame[3] = RELAY_P2P_SIGNALING_MAGIC[3];
  frame[4] = RELAY_P2P_SIGNALING_VERSION;
  frame[5] = RelayP2pSignalingFrameType.Envelope;
  frame[6] = roleToByte(role);
  frame[7] = 0;
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(
    8,
    ciphertext.byteLength,
    false,
  );
  frame.set(ciphertext, RELAY_P2P_SIGNALING_HEADER_BYTES);
  return frame;
}

export function encodeRelayP2pSignalingReject(
  role: P2pRole,
  code: RelayP2pSignalingRejectCodeValue,
): Uint8Array {
  if (!isRelayP2pSignalingRejectCode(code)) {
    throw new RangeError('relay_p2p_signaling_reject_invalid');
  }
  const frame = new Uint8Array(RELAY_P2P_SIGNALING_HEADER_BYTES + 1);
  frame[0] = RELAY_P2P_SIGNALING_MAGIC[0];
  frame[1] = RELAY_P2P_SIGNALING_MAGIC[1];
  frame[2] = RELAY_P2P_SIGNALING_MAGIC[2];
  frame[3] = RELAY_P2P_SIGNALING_MAGIC[3];
  frame[4] = RELAY_P2P_SIGNALING_VERSION;
  frame[5] = RelayP2pSignalingFrameType.Reject;
  frame[6] = roleToByte(role);
  frame[7] = 0;
  new DataView(frame.buffer, frame.byteOffset, frame.byteLength).setUint32(8, 1, false);
  frame[RELAY_P2P_SIGNALING_HEADER_BYTES] = code;
  return frame;
}

export function decodeRelayP2pSignalingFrame(
  frame: Uint8Array,
): RelayP2pSignalingDecodeResult {
  if (!(frame instanceof Uint8Array)) {
    return Object.freeze({ kind: 'invalid', reason: 'type_invalid' });
  }
  if (!looksLikeRelayP2pSignalingFrame(frame)) {
    return Object.freeze({ kind: 'data' });
  }
  if (frame.byteLength < RELAY_P2P_SIGNALING_HEADER_BYTES) {
    return Object.freeze({ kind: 'invalid', reason: 'truncated_header' });
  }
  if (frame[4] !== RELAY_P2P_SIGNALING_VERSION) {
    return Object.freeze({ kind: 'invalid', reason: 'version_invalid' });
  }
  const frameType = frame[5];
  if (
    frameType !== RelayP2pSignalingFrameType.Envelope &&
    frameType !== RelayP2pSignalingFrameType.Reject
  ) {
    return Object.freeze({ kind: 'invalid', reason: 'type_invalid' });
  }
  if (frame[7] !== 0) {
    return Object.freeze({ kind: 'invalid', reason: 'flags_invalid' });
  }
  const roleByte = frame[6];
  const role = roleByte === undefined ? null : byteToRole(roleByte);
  if (role === null) {
    return Object.freeze({ kind: 'invalid', reason: 'role_invalid' });
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const payloadLength = view.getUint32(8, false);
  const expectedLength = RELAY_P2P_SIGNALING_HEADER_BYTES + payloadLength;
  if (frame.byteLength < expectedLength) {
    return Object.freeze({ kind: 'invalid', reason: 'length_invalid' });
  }
  if (frame.byteLength > expectedLength) {
    return Object.freeze({ kind: 'invalid', reason: 'trailing_bytes' });
  }
  if (frameType === RelayP2pSignalingFrameType.Envelope) {
    if (payloadLength > RELAY_P2P_SIGNALING_MAX_PAYLOAD_BYTES) {
      return Object.freeze({ kind: 'invalid', reason: 'payload_too_large' });
    }
    if (payloadLength === 0) {
      return Object.freeze({ kind: 'invalid', reason: 'length_invalid' });
    }
    return Object.freeze({
      kind: 'envelope',
      role,
      payload: frame.slice(RELAY_P2P_SIGNALING_HEADER_BYTES),
    });
  }
  if (payloadLength !== 1) {
    return Object.freeze({ kind: 'invalid', reason: 'length_invalid' });
  }
  const code = frame[RELAY_P2P_SIGNALING_HEADER_BYTES];
  if (!isRelayP2pSignalingRejectCode(code)) {
    return Object.freeze({ kind: 'invalid', reason: 'type_invalid' });
  }
  return Object.freeze({ kind: 'reject', role, code });
}

export interface SignalingVerificationContext {
  readonly ticket: CandidateTicket;
  readonly material: P2pBindingMaterial | SignalingPhaseBindingMaterial;
  readonly sha256: Sha256Function;
  readonly nowMs: number;
  readonly confirmOptions?: ConfirmVerificationExpectation;
}

export type SignalingTrackResult =
  | Readonly<{
      ok: true;
      status: 'fresh' | 'idempotent';
      envelope: SignalingEnvelope;
      envelopeCount: number;
      totalCiphertextBytes: number;
    }>
  | Readonly<{
      ok: false;
      code: P2pDiagnosticCode;
      rejectCode?: RelayP2pSignalingRejectCodeValue;
    }>;

function mapContractErrorCode(error: unknown): P2pDiagnosticCode {
  if (!(error instanceof P2pContractError)) return 'signaling_invalid';
  switch (error.code) {
    case 'quota_exceeded':
      return 'signaling_quota';
    case 'replay_conflict':
    case 'nonce_reuse':
    case 'sequence_out_of_order':
      return 'signaling_replay';
    case 'role_mismatch':
      return 'signaling_role_mismatch';
    case 'ticket_expired':
    case 'expired':
      return 'ticket_expired';
    default:
      return 'signaling_invalid';
  }
}

/**
 * Tracks one mobile P2P signaling session over SRP1 frames. Outbound envelopes
 * are strictly `mobile`, inbound envelopes are strictly `gateway`, nonces are
 * unique across both roles, `p2pSessionId` is pinned on first acceptance, and
 * idempotent duplicates never consume quota.
 *
 * Production signaling callers (#469) MUST pass `verification` so every
 * envelope is verified against the active ticket, binding material, and clock.
 */
export class P2pRelaySignalingSessionTracker {
  readonly #accepted: Record<P2pRole, Map<number, SignalingEnvelope>> = {
    mobile: new Map(),
    gateway: new Map(),
  };
  readonly #lastSeq: Record<P2pRole, number | undefined> = {
    mobile: undefined,
    gateway: undefined,
  };
  readonly #seenNonces = new Set<string>();
  readonly #candidateCounts: Record<P2pRole, number> = {
    mobile: 0,
    gateway: 0,
  };
  #sessionId: string | null = null;
  #envelopeCount = 0;
  #totalCiphertextBytes = 0;

  get stats(): Readonly<{
    envelopeCount: number;
    totalCiphertextBytes: number;
    mobileSeq: number | null;
    gatewaySeq: number | null;
    mobileCandidates: number;
    gatewayCandidates: number;
  }> {
    return Object.freeze({
      envelopeCount: this.#envelopeCount,
      totalCiphertextBytes: this.#totalCiphertextBytes,
      mobileSeq: this.#lastSeq.mobile ?? null,
      gatewaySeq: this.#lastSeq.gateway ?? null,
      mobileCandidates: this.#candidateCounts.mobile,
      gatewayCandidates: this.#candidateCounts.gateway,
    });
  }

  recordOutbound(
    rawEnvelope: unknown,
    options?: Readonly<{
      ciphertextByteLength?: number;
      verification?: SignalingVerificationContext;
    }>,
  ): SignalingTrackResult {
    return this.#record('mobile', rawEnvelope, options);
  }

  recordInbound(
    rawEnvelope: unknown,
    options?: Readonly<{
      ciphertextByteLength?: number;
      verification?: SignalingVerificationContext;
    }>,
  ): SignalingTrackResult {
    return this.#record('gateway', rawEnvelope, options);
  }

  recordInboundFrame(
    frame: Uint8Array,
    decodePayload: (ciphertext: Uint8Array) => unknown,
    verification?: SignalingVerificationContext,
  ):
    | Readonly<{ kind: 'data' }>
    | Readonly<{ kind: 'reject'; role: P2pRole; code: RelayP2pSignalingRejectCodeValue }>
    | Readonly<{ kind: 'tracked'; result: SignalingTrackResult }> {
    const decoded = decodeRelayP2pSignalingFrame(frame);
    if (decoded.kind === 'data') return decoded;
    if (decoded.kind === 'invalid') {
      return Object.freeze({
        kind: 'tracked',
        result: Object.freeze({ ok: false, code: 'signaling_invalid' }),
      });
    }
    if (decoded.kind === 'reject') {
      return Object.freeze({ kind: 'reject', role: decoded.role, code: decoded.code });
    }
    if (decoded.role !== 'gateway') {
      return Object.freeze({
        kind: 'tracked',
        result: Object.freeze({ ok: false, code: 'signaling_role_mismatch' }),
      });
    }
    let envelopeInput: unknown;
    try {
      envelopeInput = decodePayload(decoded.payload);
    } catch {
      return Object.freeze({
        kind: 'tracked',
        result: Object.freeze({ ok: false, code: 'signaling_invalid' }),
      });
    }
    return Object.freeze({
      kind: 'tracked',
      result: this.recordInbound(envelopeInput, {
        ciphertextByteLength: decoded.payload.byteLength,
        ...(verification === undefined ? {} : { verification }),
      }),
    });
  }

  reset(): void {
    this.#accepted.mobile.clear();
    this.#accepted.gateway.clear();
    this.#lastSeq.mobile = undefined;
    this.#lastSeq.gateway = undefined;
    this.#seenNonces.clear();
    this.#candidateCounts.mobile = 0;
    this.#candidateCounts.gateway = 0;
    this.#sessionId = null;
    this.#envelopeCount = 0;
    this.#totalCiphertextBytes = 0;
  }

  #record(
    expectedRole: P2pRole,
    rawEnvelope: unknown,
    options?: Readonly<{
      ciphertextByteLength?: number;
      verification?: SignalingVerificationContext;
    }>,
  ): SignalingTrackResult {
    let parsed: SignalingEnvelope;
    try {
      parsed = parseSignalingEnvelope(rawEnvelope);
    } catch (error) {
      return Object.freeze({ ok: false, code: mapContractErrorCode(error) });
    }
    if (parsed.senderRole !== expectedRole) {
      return Object.freeze({ ok: false, code: 'signaling_role_mismatch' });
    }
    if (this.#sessionId !== null && parsed.p2pSessionId !== this.#sessionId) {
      return Object.freeze({ ok: false, code: 'signaling_invalid' });
    }

    const byteLength =
      options?.ciphertextByteLength ?? canonicalSignalingEnvelopeBytes(parsed).byteLength;
    const verification = options?.verification;
    const maxEnvelopeBytes =
      verification?.ticket.limits.maxEnvelopeBytes ?? MAX_SIGNALING_ENVELOPE_BYTES;
    const maxEnvelopes =
      verification?.ticket.limits.maxSignalingEnvelopes ?? MAX_SIGNALING_ENVELOPES;
    const maxTotalBytes =
      verification?.ticket.limits.maxTotalCiphertextBytes ??
      MAX_SIGNALING_TOTAL_CIPHERTEXT_BYTES;

    if (
      typeof byteLength !== 'number' ||
      !Number.isSafeInteger(byteLength) ||
      byteLength < 1 ||
      byteLength > maxEnvelopeBytes
    ) {
      return Object.freeze({ ok: false, code: 'signaling_quota' });
    }

    const existing = this.#accepted[expectedRole].get(parsed.seq);
    if (existing !== undefined) {
      try {
        const classification = classifySignalingReplay(existing, parsed);
        if (classification === 'idempotent') {
          if (verification !== undefined) {
            verifySignalingEnvelope(
              parsed,
              verification.material,
              verification.ticket,
              verification.sha256,
              verification.nowMs,
              verification.confirmOptions,
            );
          }
          return Object.freeze({
            ok: true,
            status: 'idempotent',
            envelope: existing,
            envelopeCount: this.#envelopeCount,
            totalCiphertextBytes: this.#totalCiphertextBytes,
          });
        }
      } catch (error) {
        return Object.freeze({ ok: false, code: mapContractErrorCode(error) });
      }
    }

    if (this.#seenNonces.has(parsed.nonce)) {
      return Object.freeze({ ok: false, code: 'signaling_replay' });
    }

    try {
      assertNextSignalingSequence(this.#lastSeq[expectedRole], parsed);
      const nextCount = this.#envelopeCount + 1;
      const nextTotalBytes = this.#totalCiphertextBytes + byteLength;
      const addedCandidates =
        parsed.type === 'candidate-batch' ? parsed.candidates.length : 0;
      const nextCandidateCounts = {
        mobile:
          this.#candidateCounts.mobile + (expectedRole === 'mobile' ? addedCandidates : 0),
        gateway:
          this.#candidateCounts.gateway + (expectedRole === 'gateway' ? addedCandidates : 0),
      };
      if (verification !== undefined) {
        verifySignalingEnvelope(
          parsed,
          verification.material,
          verification.ticket,
          verification.sha256,
          verification.nowMs,
          verification.confirmOptions,
        );
        assertSignalingQuota(
          verification.ticket,
          nextCount,
          nextTotalBytes,
          nextCandidateCounts,
        );
      } else {
        if (nextCount > maxEnvelopes || nextTotalBytes > maxTotalBytes) {
          return Object.freeze({ ok: false, code: 'signaling_quota' });
        }
        if (
          nextCandidateCounts.mobile > MAX_CANDIDATES_PER_END ||
          nextCandidateCounts.gateway > MAX_CANDIDATES_PER_END
        ) {
          return Object.freeze({ ok: false, code: 'signaling_quota' });
        }
      }

      this.#accepted[expectedRole].set(parsed.seq, parsed);
      this.#lastSeq[expectedRole] = parsed.seq;
      this.#seenNonces.add(parsed.nonce);
      this.#sessionId = parsed.p2pSessionId;
      this.#envelopeCount = nextCount;
      this.#totalCiphertextBytes = nextTotalBytes;
      this.#candidateCounts.mobile = nextCandidateCounts.mobile;
      this.#candidateCounts.gateway = nextCandidateCounts.gateway;

      return Object.freeze({
        ok: true,
        status: 'fresh',
        envelope: parsed,
        envelopeCount: this.#envelopeCount,
        totalCiphertextBytes: this.#totalCiphertextBytes,
      });
    } catch (error) {
      return Object.freeze({ ok: false, code: mapContractErrorCode(error) });
    }
  }
}
