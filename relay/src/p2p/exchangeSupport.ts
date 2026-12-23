import { isValidRelayRouteId } from "../protocol.js";
import type { P2PSignalingAuditCode } from "./audit.js";
import type {
  P2PSignalingAuthorizationBinding,
  P2PSignalingPrincipal,
} from "./authorization.js";
import type { P2PRole } from "./constants.js";
import {
  DEFAULT_P2P_SIGNALING_EXCHANGE_LIMITS,
  type ConfirmP2PSignalingReceiptInput,
  type P2PSignalingExchangeLimits,
  type P2PSignalingSessionState,
  type StoredSignalingSession,
  type SubmitP2PSignalingEnvelopeOptions,
} from "./exchangeTypes.js";
import { deriveCommitTokenDigest } from "./digestEncoding.js";
import {
  P2PSignalingError,
  deriveFinalBindingDigest,
  deriveSignalingBindingDigest,
  isP2PRole,
  isRecord,
  isSha256Hex,
  signalingDigestsEqual,
  type P2PSignalingEnvelope,
  type P2PSignalingSessionBinding,
} from "./envelope.js";

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX_NONCE = /^[a-f0-9]{64}$/;
export const ACTIVE_ATTEMPT_STATES = new Set<P2PSignalingSessionState>([
  "ticket_issued",
  "offer_submitted",
  "answer_submitted",
]);
export const TERMINAL_STATES = new Set<P2PSignalingSessionState>([
  "expired",
  "revoked",
  "stale",
  "superseded",
]);

export interface StageUpdate {
  readonly nextState: P2PSignalingSessionState;
  readonly setOffer: boolean;
  readonly setAnswer: boolean;
  readonly setConfirmEnvelope: boolean;
  readonly close: boolean;
  readonly offerDigest: string | null;
  readonly signalingBindingDigest: string | null;
  readonly p2pBindingDigest: string | null;
}

export function opposite(role: P2PRole): P2PRole {
  return role === "gateway" ? "mobile" : "gateway";
}

export function resolveLimits(
  input: Partial<P2PSignalingExchangeLimits>,
): P2PSignalingExchangeLimits {
  const merged = { ...DEFAULT_P2P_SIGNALING_EXCHANGE_LIMITS, ...input };
  for (const key of Object.keys(merged) as Array<keyof P2PSignalingExchangeLimits>) {
    const value = merged[key];
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`p2p signaling exchange ${key} must be a positive integer`);
    }
    if (value > DEFAULT_P2P_SIGNALING_EXCHANGE_LIMITS[key]) {
      throw new RangeError(`p2p signaling exchange ${key} exceeds its safety ceiling`);
    }
  }
  if (merged.retryBaseMs > merged.retryMaxMs) {
    throw new RangeError("p2p signaling retryBaseMs must not exceed retryMaxMs");
  }
  return Object.freeze(merged);
}

export function validPrincipal(principal: P2PSignalingPrincipal): boolean {
  return (
    isRecord(principal) &&
    typeof principal.connectionId === "string" &&
    principal.connectionId.length >= 1 &&
    principal.connectionId.length <= 128 &&
    typeof principal.routeId === "string" &&
    isValidRelayRouteId(principal.routeId) &&
    isP2PRole(principal.role)
  );
}

export function bindingMatchesAuthorization(
  binding: P2PSignalingSessionBinding,
  authorization: P2PSignalingAuthorizationBinding,
): boolean {
  return (
    binding.routeId === authorization.routeId &&
    binding.gatewayId === authorization.gatewayId &&
    binding.deviceId === authorization.deviceId &&
    binding.gatewayKeyEpoch === authorization.gatewayKeyEpoch &&
    binding.deviceKeyEpoch === authorization.deviceKeyEpoch &&
    binding.grantRevision === authorization.grantRevision &&
    binding.routeGeneration === authorization.routeGeneration
  );
}

export function sessionMatchesAuthorization(
  session: StoredSignalingSession,
  authorization: P2PSignalingAuthorizationBinding,
): boolean {
  return (
    session.accountId === authorization.accountId &&
    bindingMatchesAuthorization(session.binding, authorization)
  );
}

export function bindingsEqual(
  a: P2PSignalingSessionBinding,
  b: P2PSignalingSessionBinding,
): boolean {
  return (
    a.version === b.version &&
    a.routeId === b.routeId &&
    a.p2pSessionId === b.p2pSessionId &&
    a.gatewayId === b.gatewayId &&
    a.deviceId === b.deviceId &&
    a.gatewayKeyEpoch === b.gatewayKeyEpoch &&
    a.deviceKeyEpoch === b.deviceKeyEpoch &&
    a.grantRevision === b.grantRevision &&
    a.routeGeneration === b.routeGeneration &&
    a.capabilitySetDigest === b.capabilitySetDigest &&
    a.p2pPolicyRevision === b.p2pPolicyRevision &&
    a.killGeneration === b.killGeneration &&
    a.bootstrapDigest === b.bootstrapDigest &&
    a.candidateTicketDigest === b.candidateTicketDigest &&
    a.connectionNonce === b.connectionNonce &&
    a.sessionScopeDigest === b.sessionScopeDigest &&
    a.issuedAt === b.issuedAt &&
    a.expiresAt === b.expiresAt
  );
}

export function mapAuthorizationError(reason: string): P2PSignalingError {
  if (reason === "revoked") return new P2PSignalingError("revoked", "signaling participant is revoked");
  if (reason === "stale_binding") {
    return new P2PSignalingError("stale_binding", "signaling binding is stale");
  }
  if (reason === "not_found") {
    return new P2PSignalingError("not_found", "signaling session was not found");
  }
  if (reason === "invalid_request") {
    return new P2PSignalingError("invalid_request", "signaling participant is invalid");
  }
  return new P2PSignalingError("unavailable", "signaling authorization is unavailable");
}

export function auditCode(error: P2PSignalingError): P2PSignalingAuditCode {
  switch (error.code) {
    case "invalid_request":
    case "invalid_envelope":
      return "invalid_envelope";
    case "invalid_digest":
      return "invalid_digest";
    case "digest_mismatch":
      return "digest_mismatch";
    case "role_swap":
      return "role_swap";
    case "replay":
      return "replay";
    case "tamper":
      return "tamper";
    case "out_of_order":
      return "out_of_order";
    case "duplicate_confirmation":
      return "duplicate_confirmation";
    case "confirmation_out_of_order":
      return "confirmation_out_of_order";
    case "ticket_expired":
    case "session_expired":
      return "expired";
    case "revoked":
      return "revoked";
    case "stale_binding":
      return "stale_binding";
    case "unsupported_profile":
      return "unsupported_profile";
    case "rate_limited":
      return "rate_limited";
    case "payload_too_large":
      return "frame_too_large";
    case "retry_limit":
      return "retry_limit";
    case "retry_cooldown":
      return "retry_cooldown";
    case "unavailable":
      return "unavailable";
    case "not_found":
    case "forbidden":
    case "session_closed":
      return "not_found";
    case "limit_exceeded":
      return "limit_exceeded";
    default:
      return "invalid_envelope";
  }
}

export function validateConfirmInput(input: unknown): ConfirmP2PSignalingReceiptInput {
  if (!isRecord(input)) {
    throw new P2PSignalingError("invalid_request", "confirmation must be an object");
  }
  const allowed = new Set(["p2pSessionId", "senderRole", "seq", "nonce", "envelopeDigest"]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new P2PSignalingError("invalid_request", `confirmation.${key} is not allowed`);
    }
  }
  for (const key of allowed) {
    if (!Object.hasOwn(input, key)) {
      throw new P2PSignalingError("invalid_request", `confirmation.${key} is required`);
    }
  }
  if (
    typeof input.p2pSessionId !== "string" ||
    !UUID_V4.test(input.p2pSessionId)
  ) {
    throw new P2PSignalingError("invalid_request", "confirmation.p2pSessionId is invalid");
  }
  if (!isP2PRole(input.senderRole)) {
    throw new P2PSignalingError("invalid_request", "confirmation.senderRole is invalid");
  }
  if (
    typeof input.seq !== "number" ||
    !Number.isSafeInteger(input.seq) ||
    input.seq < 1 ||
    input.seq > 32
  ) {
    throw new P2PSignalingError("invalid_request", "confirmation.seq is invalid");
  }
  if (typeof input.nonce !== "string" || !HEX_NONCE.test(input.nonce)) {
    throw new P2PSignalingError("invalid_request", "confirmation.nonce is invalid");
  }
  if (!isSha256Hex(input.envelopeDigest)) {
    throw new P2PSignalingError("invalid_digest", "confirmation.envelopeDigest is invalid");
  }
  return Object.freeze({
    p2pSessionId: input.p2pSessionId,
    senderRole: input.senderRole,
    seq: input.seq,
    nonce: input.nonce,
    envelopeDigest: input.envelopeDigest,
  });
}

export function validateCommitTokenProof(
  session: StoredSignalingSession,
  envelope: P2PSignalingEnvelope,
  options: SubmitP2PSignalingEnvelopeOptions,
): void {
  if (envelope.type !== "confirm") return;
  if (
    options.expectedCommitTokenDigest === undefined &&
    options.writeFenceGeneration === undefined
  ) {
    throw new P2PSignalingError(
      "invalid_stage",
      "confirm requires an expected commit token or write fence generation",
    );
  }
  let expected: string | undefined;
  if (options.expectedCommitTokenDigest !== undefined) {
    if (!isSha256Hex(options.expectedCommitTokenDigest)) {
      throw new P2PSignalingError("invalid_digest", "expected commit token digest is invalid");
    }
    expected = options.expectedCommitTokenDigest;
  }
  if (options.writeFenceGeneration !== undefined) {
    const writeFenceGeneration = options.writeFenceGeneration;
    if (!Number.isSafeInteger(writeFenceGeneration) || writeFenceGeneration < 0) {
      throw new P2PSignalingError("invalid_request", "writeFenceGeneration is invalid");
    }
    const derived = deriveCommitTokenDigest({
      p2pSessionId: session.binding.p2pSessionId,
      connectionEpoch: envelope.connectionEpoch,
      routeGeneration: session.binding.routeGeneration,
      p2pBindingDigest: envelope.p2pBindingDigest,
      writeFenceGeneration,
    });
    if (expected !== undefined && !signalingDigestsEqual(expected, derived)) {
      throw new P2PSignalingError("digest_mismatch", "expected commit token proof conflicts");
    }
    expected = derived;
  }
  if (
    expected === undefined ||
    !signalingDigestsEqual(expected, envelope.commitTokenDigest)
  ) {
    throw new P2PSignalingError("digest_mismatch", "commit token proof is invalid");
  }
}

export function prepareStageUpdate(
  session: StoredSignalingSession,
  envelope: P2PSignalingEnvelope,
): StageUpdate {
  const record = envelope as unknown as Readonly<Record<string, unknown>>;
  const has = (key: string): boolean => record[key] !== undefined;
  const required = (key: string): void => {
    if (!has(key)) {
      throw new P2PSignalingError("invalid_stage", `envelope.${key} is required at this stage`);
    }
  };
  const forbidden = (key: string): void => {
    if (has(key)) {
      throw new P2PSignalingError("invalid_stage", `envelope.${key} is not allowed at this stage`);
    }
  };
  const requireSignalingBinding = (): string => {
    required("signalingBindingDigest");
    if (
      session.signalingBindingDigest === null ||
      !signalingDigestsEqual(
        envelope.signalingBindingDigest!,
        session.signalingBindingDigest,
      )
    ) {
      throw new P2PSignalingError("digest_mismatch", "signaling binding digest does not match");
    }
    return envelope.signalingBindingDigest!;
  };
  const base = {
    setOffer: false,
    setAnswer: false,
    setConfirmEnvelope: false,
    close: false,
    offerDigest: null,
    signalingBindingDigest: null,
    p2pBindingDigest: null,
  } as const;

  if (envelope.type === "offer") {
    if (envelope.senderRole !== "mobile") {
      throw new P2PSignalingError("role_swap", "only mobile may submit an offer");
    }
    if (session.state !== "ticket_issued" || session.offerDigest !== null) {
      throw new P2PSignalingError("invalid_stage", "offer was already submitted");
    }
    required("offerDigest");
    required("signalingBindingDigest");
    forbidden("p2pBindingDigest");
    const computed = deriveSignalingBindingDigest(
      session.binding.sessionScopeDigest,
      envelope.offerDigest!,
    );
    if (!signalingDigestsEqual(envelope.signalingBindingDigest!, computed)) {
      throw new P2PSignalingError("digest_mismatch", "signaling binding digest is invalid");
    }
    return {
      ...base,
      nextState: "offer_submitted",
      setOffer: true,
      offerDigest: envelope.offerDigest!,
      signalingBindingDigest: computed,
    };
  }

  if (envelope.type === "answer") {
    if (envelope.senderRole !== "gateway") {
      throw new P2PSignalingError("role_swap", "only gateway may submit an answer");
    }
    if (session.offerDigest === null || session.hasAnswer) {
      throw new P2PSignalingError("invalid_stage", "answer is out of stage");
    }
    required("signalingBindingDigest");
    required("answerDigest");
    required("transportProfileDigest");
    required("p2pBindingDigest");
    const signalingBinding = requireSignalingBinding();
    const finalDigest = deriveFinalBindingDigest(
      session.binding.sessionScopeDigest,
      session.offerDigest,
      envelope.answerDigest!,
      envelope.transportProfileDigest!,
    );
    if (!signalingDigestsEqual(envelope.p2pBindingDigest!, finalDigest)) {
      throw new P2PSignalingError("digest_mismatch", "final binding digest is invalid");
    }
    return {
      ...base,
      nextState: "answer_submitted",
      setAnswer: true,
      signalingBindingDigest: signalingBinding,
      p2pBindingDigest: finalDigest,
    };
  }

  if (envelope.type === "confirm") {
    if (
      !session.hasAnswer ||
      session.p2pBindingDigest === null ||
      session.confirmEnvelopes[envelope.senderRole]
    ) {
      throw new P2PSignalingError("invalid_stage", "confirmation is out of stage");
    }
    const signalingBinding = requireSignalingBinding();
    required("p2pBindingDigest");
    if (!signalingDigestsEqual(envelope.p2pBindingDigest!, session.p2pBindingDigest)) {
      throw new P2PSignalingError("digest_mismatch", "final binding digest does not match");
    }
    return {
      ...base,
      nextState: "confirmed",
      setConfirmEnvelope: true,
      signalingBindingDigest: signalingBinding,
      p2pBindingDigest: session.p2pBindingDigest,
    };
  }

  if (session.signalingBindingDigest === null) {
    throw new P2PSignalingError("invalid_stage", "signaling binding is not established");
  }
  const signalingBinding = requireSignalingBinding();
  if (
    envelope.type === "end-of-candidates" &&
    envelope.candidateCount !== session.candidates[envelope.senderRole]
  ) {
    throw new P2PSignalingError(
      "invalid_stage",
      "end-of-candidates count does not match submitted candidates",
    );
  }
  if (session.p2pBindingDigest === null) {
    forbidden("p2pBindingDigest");
    return {
      ...base,
      nextState: session.state,
      close: envelope.type === "close",
      signalingBindingDigest: signalingBinding,
    };
  }
  required("p2pBindingDigest");
  if (!signalingDigestsEqual(envelope.p2pBindingDigest!, session.p2pBindingDigest)) {
    throw new P2PSignalingError("digest_mismatch", "final binding digest does not match");
  }
  return {
    ...base,
    nextState: envelope.type === "close" ? "closed" : session.state,
    close: envelope.type === "close",
    signalingBindingDigest: signalingBinding,
    p2pBindingDigest: session.p2pBindingDigest,
  };
}
